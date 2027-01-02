"""网页里新建分析会用到的本机接口：浏览目录、列出模型、按选定的日志 / 源码登记新会话。

只给本人（持有访问令牌）用：浏览目录等价于让浏览器看到运行 serve 的这台机器上的文件名，
和在终端里 `ls` 是同一个权限边界，所以不对分享链接开放。
"""

from __future__ import annotations

import fnmatch
import os
import sqlite3
import string
import sys
import threading
import time
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from fastapi import HTTPException
from pydantic import BaseModel, Field

from ..task_mode import TaskMode

MAX_ENTRIES = 2000
_MODELS_TTL = 300.0
_models_cache: dict[tuple[str, str | None], tuple[float, list[str]]] = {}
_models_lock = threading.Lock()


class CreateSessionRequest(BaseModel):
    mode: TaskMode = TaskMode.DIAGNOSE
    project_id: str | None = None
    base: str | None = None
    head: str | None = None
    merge_base: bool = False
    expected_base_sha: str | None = None
    expected_head_sha: str | None = None
    logs: list[str] = Field(default_factory=list)
    code: list[str] = Field(default_factory=list)
    mcp: list[str] = Field(default_factory=list)
    log_skills: list[str] = Field(default_factory=list)
    model: str | None = None
    since: str | None = None
    until: str | None = None
    timezone: str | None = None
    baseline: str | None = None
    encoding: str | None = None


def _entry(path: Path) -> dict[str, Any] | None:
    try:
        is_dir = path.is_dir()
        stat = path.stat()
    except OSError:
        return None
    return {
        "name": path.name or str(path),
        "path": str(path),
        "kind": "dir" if is_dir else "file",
        "size": None if is_dir else stat.st_size,
        "mtime": int(stat.st_mtime),
    }


def list_directory(
    raw: str | None,
    show_hidden: bool = False,
    query: str = "",
    dirs_only: bool = False,
    sort: str = "name",
) -> dict[str, Any]:
    """列出目录。筛选词、「只要目录」和排序都在截断到 MAX_ENTRIES 之前生效，
    大目录里的条目也能被搜到，按时间排时最新的文件也不会被截掉。

    sort="mtime" 时按修改时间从新到旧；目录始终排在文件前面。
    """
    target = Path(raw).expanduser() if raw else Path.home()
    try:
        target = target.resolve()
    except OSError as exc:
        raise HTTPException(400, f"路径无效：{raw}") from exc
    if target.is_file():
        target = target.parent
    if not target.is_dir():
        raise HTTPException(404, f"目录不存在：{target}")
    try:
        children = list(target.iterdir())
    except PermissionError as exc:
        raise HTTPException(403, f"没有权限读取：{target}") from exc
    except OSError as exc:
        raise HTTPException(400, f"读取目录失败：{exc}") from exc
    if not show_hidden:
        children = [c for c in children if not c.name.startswith(".")]
    needle = query.strip().lower()
    if needle:
        children = [c for c in children if needle in c.name.lower()]
    entries = [e for e in (_entry(c) for c in children) if e]
    if dirs_only:
        entries = [e for e in entries if e["kind"] == "dir"]
    # 先按名字排一遍作为次序，再按时间稳定排序：同一时间的条目仍按名字排
    entries.sort(key=lambda e: e["name"].lower())
    if sort == "mtime":
        entries.sort(key=lambda e: -e["mtime"])
    entries.sort(key=lambda e: e["kind"] != "dir")
    parent = target.parent if target.parent != target else None
    return {
        "path": str(target),
        "parent": str(parent) if parent else None,
        "sep": os.sep,
        "query": needle,
        "entries": entries[:MAX_ENTRIES],
        "total": len(entries),
        "truncated": len(entries) > MAX_ENTRIES,
    }


GLOB_VISIT_BUDGET = 50_000
GLOB_TIME_BUDGET = 3.0


def _has_glob(value: str) -> bool:
    return any(ch in value for ch in "*?[")


def expand_pattern(pattern: str) -> dict[str, Any]:
    """把路径栏里输入的路径或通配符展开成文件。

    和命令行的 resolve_log_inputs 不同，这里只做有上限的文件系统匹配：
    - 不接受 `-`（那是命令行的「读标准输入」，网页请求不能去读服务进程的 stdin）；
    - 已存在的路径按字面打开，名字里带 `[` 的目录 / 文件也能正常进入；
    - 不支持 `**`，并限制扫描条目数、耗时和匹配数，超了直接报错而不是悄悄截断。
    """
    raw = pattern.strip()
    if not raw:
        raise HTTPException(400, "请输入路径或通配符，如 /var/log/app/*.log")
    if raw == "-":
        raise HTTPException(400, "网页里不能从标准输入读取日志，请输入文件路径或通配符")
    expanded = Path(raw).expanduser()
    if expanded.exists():
        resolved = expanded.resolve()
        if resolved.is_dir():
            return {"files": [], "dir": str(resolved), "truncated": False}
        return {"files": [str(resolved)], "dir": str(resolved.parent), "truncated": False}
    if not _has_glob(raw):
        raise HTTPException(404, f"路径不存在：{raw}")
    if "**" in raw:
        raise HTTPException(400, "网页里不支持 ** 递归匹配，请写出具体的目录层级，如 /var/log/*/app-*.log")

    parts = expanded.parts
    literal: list[str] = []
    for part in parts:
        if _has_glob(part):
            break
        literal.append(part)
    base = Path(*literal) if literal else Path.cwd()
    rest = parts[len(literal):]
    too_broad = HTTPException(400, f"匹配范围太大，请把通配符写得更具体：{raw}")
    deadline = time.monotonic() + GLOB_TIME_BUDGET
    visited = 0
    candidates = [base]
    for index, part in enumerate(rest):
        last = index == len(rest) - 1
        matched: list[Path] = []
        for directory in candidates:
            if not _has_glob(part):
                child = directory / part
                if child.is_file() if last else child.is_dir():
                    matched.append(child)
                continue
            try:
                entries = os.scandir(directory)
            except OSError:
                continue
            with entries:
                for entry in entries:
                    visited += 1
                    if visited > GLOB_VISIT_BUDGET or time.monotonic() > deadline:
                        raise too_broad
                    # 和 glob 一致：通配符不匹配隐藏文件，除非这一段本身以 . 开头
                    if entry.name.startswith(".") and not part.startswith("."):
                        continue
                    if not fnmatch.fnmatch(entry.name, part):
                        continue
                    try:
                        ok = entry.is_file() if last else entry.is_dir()
                    except OSError:
                        continue
                    if ok:
                        matched.append(Path(entry.path))
        if last and len(matched) > MAX_ENTRIES:
            raise HTTPException(400, f"匹配到的文件超过 {MAX_ENTRIES} 个，请把通配符写得更具体：{raw}")
        candidates = matched
        if not candidates:
            break
    files = sorted({str(p.resolve()) for p in candidates}) if rest and candidates else []
    if not files:
        raise HTTPException(404, f"没有匹配的文件：{raw}")
    return {"files": files, "dir": str(base.resolve()), "truncated": False}


def places(conn: sqlite3.Connection | None) -> list[dict[str, str]]:
    """浏览器左侧的快捷位置：主目录、启动目录、最近用过的日志 / 源码目录、Windows 盘符。"""
    result: list[dict[str, str]] = []
    seen: set[str] = set()

    def add(label: str, path: Path | str, kind: str) -> None:
        key = str(path)
        if key in seen or not Path(key).is_dir():
            return
        seen.add(key)
        result.append({"label": label, "path": key, "kind": kind})

    add("主目录", Path.home(), "home")
    add("启动目录", Path.cwd(), "cwd")
    if conn is not None:
        from ..sessions import SessionStore

        for info in SessionStore(conn).list()[:20]:
            for log in info.logs:
                add(Path(log).parent.name or str(Path(log).parent), Path(log).parent, "recent-log")
            for code in info.code:
                add(Path(code).name or code, code, "recent-code")
            if len(result) >= 12:
                break
    if sys.platform == "win32":
        for letter in string.ascii_uppercase:
            add(f"{letter}:", f"{letter}:\\", "drive")
    else:
        add("/", Path("/"), "root")
    return result


def _cached_provider_models(provider: str, endpoint: str | None, fetcher) -> list[str]:
    """按提供商单独缓存非空列表：任一渠道临时失败不会把空结果锁死 5 分钟，也不影响另一渠道。"""
    key = (provider, endpoint)
    now = time.monotonic()
    with _models_lock:
        cached = _models_cache.get(key)
    if cached and now - cached[0] < _MODELS_TTL:
        return list(cached[1])
    try:
        items = list(fetcher())
    except Exception:  # noqa: BLE001 — 拿不到列表时前端退回手动输入
        items = []
    if items:
        with _models_lock:
            _models_cache[key] = (now, items)
    return items


def list_models(base_url: str | None, default: str, *, google_base_url: str | None = None) -> dict[str, Any]:
    from concurrent.futures import ThreadPoolExecutor

    from ..probe import list_google_models
    from ..probe import list_models as probe_models
    from ..providers import (
        GOOGLE_PROVIDER,
        google_api_key_from_env,
        google_base_url_from_env,
        openai_api_key_from_env,
    )

    eff_google_url = google_base_url if google_base_url is not None else google_base_url_from_env()
    has_openai = bool(openai_api_key_from_env())
    has_google = bool(google_api_key_from_env())

    fetch_openai = has_openai or not has_google
    fetch_google = has_google

    def run_openai() -> list[str]:
        return _cached_provider_models(
            "openai",
            base_url,
            lambda: [m if ":" in m else f"openai:{m}" for m in probe_models(base_url, timeout=8.0)],
        )

    def run_google() -> list[str]:
        return _cached_provider_models(
            GOOGLE_PROVIDER,
            eff_google_url,
            lambda: [m if ":" in m else f"{GOOGLE_PROVIDER}:{m}" for m in list_google_models(eff_google_url, timeout=8.0)],
        )

    openai_models: list[str] = []
    google_models: list[str] = []
    if fetch_openai and fetch_google:
        with ThreadPoolExecutor(max_workers=2) as pool:
            f_openai = pool.submit(run_openai)
            f_google = pool.submit(run_google)
            openai_models = f_openai.result()
            google_models = f_google.result()
    elif fetch_openai:
        openai_models = run_openai()
    elif fetch_google:
        google_models = run_google()

    models = list(dict.fromkeys([*openai_models, *google_models]))
    return {"default": default, "models": models}


def list_models_preview(
    *,
    default: str,
    base_url: str | None = None,
    api_key: str | None = None,
    google_base_url: str | None = None,
    google_api_key: str | None = None,
) -> dict[str, Any]:
    """用页面上（可能尚未保存）的 URL / Key 实时拉取 OpenAI 与 Google 可用模型列表，不改环境变量、不写缓存。"""
    from concurrent.futures import ThreadPoolExecutor

    from ..probe import list_google_models
    from ..probe import list_models as probe_models
    from ..providers import (
        GOOGLE_PROVIDER,
        google_api_key_from_env,
        google_base_url_from_env,
        openai_api_key_from_env,
    )

    eff_openai_key = (api_key or "").strip() or openai_api_key_from_env()
    eff_google_key = (google_api_key or "").strip() or google_api_key_from_env()
    eff_google_url = google_base_url if google_base_url is not None else google_base_url_from_env()

    def run_openai() -> list[str]:
        if not eff_openai_key:
            return []
        try:
            items = probe_models(base_url, api_key=eff_openai_key, timeout=8.0)
            return [m if ":" in m else f"openai:{m}" for m in items]
        except Exception:  # noqa: BLE001
            return []

    def run_google() -> list[str]:
        if not eff_google_key:
            return []
        try:
            items = list_google_models(eff_google_url, api_key=eff_google_key, timeout=8.0)
            return [m if ":" in m else f"{GOOGLE_PROVIDER}:{m}" for m in items]
        except Exception:  # noqa: BLE001
            return []

    with ThreadPoolExecutor(max_workers=2) as pool:
        f_openai = pool.submit(run_openai)
        f_google = pool.submit(run_google)
        openai_models = f_openai.result()
        google_models = f_google.result()

    models = list(dict.fromkeys([*openai_models, *google_models]))
    return {
        "default": default,
        "models": models,
        "counts": {"openai": len(openai_models), "google_genai": len(google_models)},
    }


def validate_request(
    body: CreateSessionRequest, *, cwd: Path | None = None, skill_sources: Sequence[Any] = (), project_only: bool = False,
) -> tuple[list[str], list[str], dict[str, Any]]:
    """校验并展开路径 / MCP / 日志查询 skill / 时间设置；返回 (日志绝对路径, 源码绝对路径, 会话设置)。"""
    from ..compare import parse_range
    from ..config import ConfigError, load_config
    from ..inputs import LogInputError, resolve_log_inputs
    from ..log_skills import NOT_RUNNABLE, discover, select
    from ..mcp_config import load_mcp_settings, parse_mcp_flag, select_servers
    from ..timefilter import parse_bound, parse_timezone

    raw_logs = [p.strip() for p in body.logs if p and p.strip()]
    code_only = body.mode != TaskMode.DIAGNOSE
    refs = (body.base, body.head, body.expected_base_sha, body.expected_head_sha)
    if body.mode != TaskMode.IMPACT and (body.merge_base or any(v is not None for v in refs)):
        raise HTTPException(400, "只有变更分析可以指定对比版本")
    if code_only and any((raw_logs, body.mcp, body.log_skills, body.since, body.until, body.baseline, body.encoding)):
        raise HTTPException(400, f"{body.mode.label}不支持日志来源、时间范围或基线，请使用问题排查模式")
    mcp_names = parse_mcp_flag(body.mcp)
    if mcp_names:
        try:
            mcp_settings = load_mcp_settings(load_config(cwd).shared.get("mcp"))
            mcp_names = [s.name for s in select_servers(mcp_settings, mcp_names)]
        except ConfigError as exc:
            raise HTTPException(400, str(exc)) from exc

    log_skills = []
    if body.log_skills:
        try:
            log_skills = select(discover(skill_sources), body.log_skills)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc

    if not project_only and not code_only and not raw_logs and not mcp_names and not any(skill.runnable for skill in log_skills):
        raise HTTPException(400, NOT_RUNNABLE if log_skills else "请至少选择一种日志来源：日志文件、MCP 服务或日志查询 skill")
    if "-" in raw_logs:
        raise HTTPException(400, "网页里不能从标准输入读取日志，请选择日志文件")
    logs: list[str] = []
    if raw_logs:
        try:
            logs = resolve_log_inputs(raw_logs)
        except LogInputError as exc:
            raise HTTPException(400, str(exc)) from exc
        for path in logs:
            if not Path(path).is_file():
                raise HTTPException(400, f"不是文件：{path}")

    code: list[str] = []
    for raw in body.code:
        if not raw or not raw.strip():
            continue
        path = Path(raw.strip()).expanduser().resolve()
        if not path.is_dir():
            raise HTTPException(400, f"源码目录不存在：{path}")
        if str(path) not in code:
            code.append(str(path))
    if code_only and not code:
        raise HTTPException(400, f"{body.mode.label}需要至少一个源码目录")

    def clean(value: str | None) -> str | None:
        return value.strip() or None if isinstance(value, str) else None

    since, until = clean(body.since), clean(body.until)
    timezone = clean(body.timezone) or os.environ.get("LOG_AGENT_TIMEZONE") or "UTC"
    baseline, encoding = clean(body.baseline), clean(body.encoding)
    try:
        parse_timezone(timezone)
        if since:
            parse_bound(since, upper=False)
        if until:
            parse_bound(until, upper=True)
        if baseline:
            parse_range(baseline)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    if encoding:
        import codecs

        try:
            codecs.lookup(encoding)
        except LookupError as exc:
            raise HTTPException(400, f"不认识的编码名：{encoding}") from exc

    settings: dict[str, Any] = {
        "since": since, "until": until, "timezone": timezone, "baseline": baseline,
        "encoding": encoding, "budget": None, "max_steps": 120, "base_url": None,
        "no_redact": False, "origin": "chat",
    }
    if code_only:
        settings["mode"] = body.mode.value
    if body.mode == TaskMode.IMPACT:
        from ..impact import compare

        if len(code) != 1:
            raise HTTPException(400, "变更分析每次请选择一个 Git 仓库")
        try:
            comparison = compare(code[0], body.base if body.base is not None else "HEAD~1",
                                 body.head if body.head is not None else "HEAD", body.merge_base)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        if ((body.expected_base_sha and body.expected_base_sha != comparison["base_sha"])
                or (body.expected_head_sha and body.expected_head_sha != comparison["head_sha"])):
            raise HTTPException(409, "版本在预览后发生变化，请刷新对比范围后重试。")
        settings["comparison"] = comparison
    if mcp_names:
        settings["mcp"] = mcp_names
    if log_skills:
        settings["log_skills"] = [skill.name for skill in log_skills]
    return logs, code, settings
