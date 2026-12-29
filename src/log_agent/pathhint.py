"""路径写错时的纠正线索：给出真实存在的相近路径，让模型下一步就能用对。

模型常按包名、类名推测路径（把 `account-verification-service-impl` 写成 `account-verification-service`）。
只回一句"文件不存在"时它得再搜一轮；路径过滤写错还会被误读成"源码里没有""最近没有改动"。

只给候选，不自动改读：不同模块下的同名文件可能是不同的类，替模型选会让它引用错误的代码。
"""

from __future__ import annotations

import re
from collections.abc import Iterable, Sequence
from difflib import SequenceMatcher, get_close_matches
from pathlib import Path

from .scope import code_denied

MAX_CANDIDATES = 5
MAX_SIBLINGS = 10
MAX_DIR_SUMMARY = 40

_WILDCARD = re.compile(r"[*?\[]")
_ADVICE = "\n请用 list_code_files（path_glob 过滤）或 grep_code 确认真实路径，不要按包名、类名推测。"


def _parts(path: str) -> list[str]:
    return [p for p in path.replace("\\", "/").split("/") if p not in ("", ".")]


def _similarity(a: str, b: str) -> float:
    return SequenceMatcher(None, a.casefold(), b.casefold()).ratio()


def _shared_tail(a: Sequence[str], b: Sequence[str]) -> int:
    count = 0
    for left, right in zip(reversed(a), reversed(b), strict=False):
        if left.casefold() != right.casefold():
            break
        count += 1
    return count


def _similar_files(wanted: list[str], files: Iterable[str]) -> tuple[list[str], bool]:
    """返回 (候选文件，最接近的在前, 是否与要找的文件同名)。"""
    by_name: dict[str, list[str]] = {}
    for file in files:
        by_name.setdefault(_parts(file)[-1].casefold(), []).append(file)
    name = wanted[-1].casefold()
    same_name = name in by_name
    if same_name:
        names = [name]
    else:
        stem = name.partition(".")[0]
        names = [n for n in by_name if stem and n.partition(".")[0] == stem]
        names = names or get_close_matches(name, by_name, n=MAX_CANDIDATES, cutoff=0.8)

    wanted_dirs = wanted[:-1]
    wanted_dir = "/".join(wanted_dirs)

    def rank(file: str) -> tuple[int, float, str]:
        dirs = _parts(file)[:-1]
        return -_shared_tail(dirs, wanted_dirs), -_similarity("/".join(dirs), wanted_dir), file

    return [file for n in names for file in sorted(by_name[n], key=rank)], same_name


def _broken_level(wanted: list[str], files: Iterable[str]) -> str:
    """指出路径从哪一层开始不存在，并列出那一层实际有什么；每一层都存在时返回空串。"""
    level = [_parts(file) for file in files]
    for depth, part in enumerate(wanted):
        if _WILDCARD.search(part):
            return ""
        inside = [parts for parts in level if len(parts) > depth and parts[depth] == part]
        if inside:
            level = inside
            continue
        children = {parts[depth] + ("/" if len(parts) > depth + 1 else "") for parts in level if len(parts) > depth}
        if not children:
            return ""
        where = "/".join(wanted[:depth]) + "/" if depth else "根目录"
        return f"\n{where} 下没有 {part}，实际有：{_listing(children, part)}"
    return ""


def _listing(names: Iterable[str], wanted: str) -> str:
    ordered = sorted(names, key=lambda n: (-_similarity(n.rstrip("/"), wanted), n))
    more = f" 等 {len(ordered)} 项" if len(ordered) > MAX_SIBLINGS else ""
    return "、".join(ordered[:MAX_SIBLINGS]) + more


def path_hint(path: str, files: Sequence[str]) -> str:
    """为不存在的文件路径 / 没匹配到文件的 path_glob 给出线索（以换行开头，接在错误说明后面）。"""
    wanted = _parts(path)
    if not wanted or not files:
        return _ADVICE
    if not _WILDCARD.search(wanted[-1]):
        found, same_name = _similar_files(wanted, files)
        if found:
            title = "存在同名文件" if same_name else "没有同名文件，名称相近的有"
            shown = "".join(f"\n  {file}" for file in found[:MAX_CANDIDATES])
            more = f"\n  ... 共 {len(found)} 个，以上是最接近的" if len(found) > MAX_CANDIDATES else ""
            return f"\n{title}：{shown}{more}\n请先确认是哪一个，再用完整路径重试。"
    return _broken_level(wanted, files) + _ADVICE


def glob_hint(path_glob: str, files: Sequence[str]) -> str:
    """path_glob 一个文件都没匹配到时的线索；写成目录时直接给出正确写法。"""
    wanted = _parts(path_glob)
    if wanted and any(parts[:-1][: len(wanted)] == wanted for parts in map(_parts, files)):
        directory = "/".join(wanted)
        return f"\n{directory} 是目录，path_glob 请写成 `{directory}/*`（包含各级子目录）。"
    return path_hint(path_glob, files)


def dir_summary(files: Sequence[str]) -> str:
    """文件清单被截断时的目录分布，让没显示出来的模块也能被看见。"""
    split = [_parts(file) for file in files]
    depth = 0
    while all(len(parts) > depth + 1 for parts in split) and len({parts[depth] for parts in split}) == 1:
        depth += 1
    counts: dict[str, int] = {}
    loose = 0
    for parts in split:
        if len(parts) > depth + 1:
            directory = "/".join(parts[: depth + 1]) + "/"
            counts[directory] = counts.get(directory, 0) + 1
        else:
            loose += 1
    if not counts:
        return ""
    shown = [f"{directory} {count}" for directory, count in sorted(counts.items())[:MAX_DIR_SUMMARY]]
    if len(counts) > MAX_DIR_SUMMARY:
        shown.append(f"… 共 {len(counts)} 个目录")
    if loose:
        shown.append(f"不在子目录里的文件 {loose}")
    return "\n全部文件的目录分布（含未列出的）：" + "，".join(shown)


def missing_dir(code_dir: str) -> tuple[str, str]:
    """code_dir 不是目录时的 (说明, 线索)。只列出访问范围之内的目录。"""
    base = Path(code_dir).expanduser()
    if base.is_file():
        return f"code_dir 需要是目录，收到的是文件: {code_dir}", ""
    message = f"源码目录不存在: {code_dir}"
    child = base
    while child.parent != child and not child.parent.is_dir():
        child = child.parent
    parent = child.parent
    if parent == child or code_denied(str(parent)):
        return message, ""
    try:
        names = [entry.name + "/" for entry in parent.iterdir() if entry.is_dir() and not entry.name.startswith(".")]
    except OSError:
        return message, ""
    if not names:
        return message, ""
    return message, f"\n{parent} 下没有 {child.name}，实际有：{_listing(names, child.name)}"
