"""证据跳转：按 `来源:行号` 读出原文和上下文，供报告/证据左右对照。

来源解析复用 evidence.SourceResolver：只认会话登记过的日志文件和源码目录里的文件，
浏览器传来的任意路径（`../../etc/passwd`、目录外的绝对路径）一律解析不到。
读出的内容按请求方的脱敏策略处理，分享链接始终脱敏。
"""

from __future__ import annotations

from bisect import bisect_right
from collections.abc import Sequence
from contextlib import closing
from pathlib import Path
from typing import Any

from ..evidence import SourceResolver, parse_mcp_source
from ..logfile import clip_line, open_log, read_text_file
from ..redact import mask_private_key_line, private_key_ranges, redact_code_lines, redact_log

MAX_CONTEXT = 200
MAX_SPAN = 400
DISPLAY_CHARS = 2000
_MAX_CODE_BYTES = 5 * 1024 * 1024


class SourceError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status


class ViewSourceResolver(SourceResolver):
    """Resolve shared source handles through the same registered-source boundary."""

    def __init__(self, log_paths: Sequence[str], code_dirs: Sequence[str]) -> None:
        super().__init__(log_paths, code_dirs)
        self.logs = {f"log/{i}": path for i, path in enumerate(log_paths)}
        self.code = {str(i): path for i, path in enumerate(code_dirs)}

    def resolve(self, source: str):
        if source in self.logs:
            source = self.logs[source]
        elif source.startswith("code/"):
            parts = source.split("/", 2)
            if len(parts) == 3 and parts[1] in self.code:
                source = str(Path(self.code[parts[1]]) / parts[2])
        return super().resolve(source)


def read_context(
    log_paths: Sequence[str],
    code_dirs: Sequence[str],
    source: str,
    line_start: int,
    line_end: int | None = None,
    *,
    before: int = 20,
    after: int = 20,
    redact: bool = True,
    encoding: str | None = None,
    comparison: dict | None = None,
) -> dict[str, Any]:
    if line_start < 1:
        raise SourceError(400, "行号必须从 1 开始")
    line_end = max(line_start, line_end or line_start)
    if line_end - line_start + 1 > MAX_SPAN:
        line_end = line_start + MAX_SPAN - 1
    before, after = (max(0, min(int(n), MAX_CONTEXT)) for n in (before, after))
    if parse_mcp_source(source) is not None:
        raise SourceError(422, f"外部 MCP 来源无本地文件，请直接查看证据摘录或执行记录：{source}")
    if comparison is not None:
        if len(code_dirs) != 1:
            raise SourceError(409, "原仓库不可用")
        target = ("code", Path(source))
    else:
        target = ViewSourceResolver(log_paths, code_dirs).resolve(source)
    if target is None:
        raise SourceError(404, f"来源不属于本会话的日志或源码：{source}")
    kind, path = target
    lo, hi = max(1, line_start - before), line_end + after
    try:
        if comparison is not None:
            from ..gittools import revision_lines

            side = "base" if source.startswith("@base/") else "head"
            rel_path = source.split("/", 1)[1] if source.startswith(("@head/", "@base/")) else source.removeprefix("code/0/")
            try:
                sha, data = revision_lines(code_dirs[0], comparison[f"{side}_sha"], rel_path, redact=redact)
            except ValueError as exc:
                raise SourceError(404, "该版本找不到可查看的源码，请核对版本和相对路径。") from exc
            path = Path(f"{sha[:8]}/{rel_path}")
            lines, total, more = _slice_code(data, lo, hi)
        elif kind == "log":
            lines, total, more = _log_lines(path, lo, hi, redact, encoding)
        else:
            lines, total, more = _code_lines(path, lo, hi, redact)
    except FileNotFoundError as exc:
        raise SourceError(404, f"文件已不存在：{path.name}") from exc
    except (OSError, EOFError) as exc:
        raise SourceError(422, f"读取失败：{type(exc).__name__}: {exc}") from exc
    return {
        "kind": kind,
        **({"revision": sha[:8]} if comparison is not None else {}),
        "source": source,
        "name": path.name,
        "path": str(path),
        "line_start": line_start,
        "line_end": line_end,
        "first": min(lines) if lines else lo,
        "last": max(lines) if lines else lo - 1,
        "total_lines": total,
        "has_more": more,
        "lines": [{"n": n, "text": text} for n, text in sorted(lines.items())],
    }


def _redact_block(raw: dict[int, str], enabled: bool) -> dict[int, str]:
    if not raw or not enabled:
        return raw
    numbers = sorted(raw)
    joined = redact_log("\n".join(raw[n] for n in numbers), enabled=True).split("\n")
    if len(joined) == len(numbers):
        return dict(zip(numbers, joined, strict=True))
    return {n: redact_log(raw[n], enabled=True) for n in numbers}


def _log_lines(path: Path, lo: int, hi: int, redact: bool, encoding: str | None):
    log = open_log(path, encoding, ignore_global=True)
    ranges: list[tuple[int, int]] = []
    if redact:
        # One streaming scan per file version, storing only PEM intervals. The
        # LogFile cache invalidates on changes and its sparse line index is reused.
        # Byte-oriented files without "PRIVATE KEY-----" skip decoding and regexes.
        with log.scan_lock:
            key = "web-private-key-ranges"
            if key not in log.scan_cache:
                if log.contains_ascii_bytes(b"PRIVATE KEY-----"):
                    with closing(log.iter_lines(1)) as it:
                        log.scan_cache[key] = private_key_ranges(it)
                else:
                    log.scan_cache[key] = []
            ranges = log.scan_cache[key]
    lines: dict[int, str] = {}
    more = False
    with closing(log.iter_lines(lo)) as it:
        for lineno, text in it:
            if lineno > hi:
                more = True
                break
            if redact:
                index = bisect_right(ranges, lineno, key=lambda span: span[0]) - 1
                if index >= 0 and lineno <= ranges[index][1]:
                    text = mask_private_key_line(text)
            lines[lineno] = text
    lines = {n: clip_line(text, DISPLAY_CHARS) for n, text in _redact_block(lines, redact).items()}
    return lines, log.total_lines, more


def _code_lines(path: Path, lo: int, hi: int, redact: bool):
    if path.stat().st_size > _MAX_CODE_BYTES:
        raise OSError("文件过大，不在网页中展示")
    # 与 read_code_file 一致：整份文件脱敏后再取区间，私钥块跨越展示边界时也能遮住
    all_lines = redact_code_lines(read_text_file(path).splitlines(), enabled=redact)
    return _slice_code(all_lines, lo, hi)


def _slice_code(all_lines: list[str], lo: int, hi: int):
    lines = {n: clip_line(all_lines[n - 1], DISPLAY_CHARS) for n in range(lo, min(hi, len(all_lines)) + 1)}
    return lines, len(all_lines), hi < len(all_lines)
