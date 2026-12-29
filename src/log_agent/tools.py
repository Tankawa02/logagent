"""自定义工具：让 agent 能安全地读取日志文件、检索源码（全部只读、纯 Python、跨平台）。

每个工具返回 `ToolOutput`：它本身是 str（发给模型的正文，失败以 `[错误]`、无结果以 `[提示]`
开头，方便模型理解），同时带 `status` 与 `meta` 结构化字段。注册给 agent 时经
`as_langchain_tools()` 包装，`meta` 作为 ToolMessage.artifact 传给展示层，不进入模型上下文。
"""

from __future__ import annotations

import fnmatch
import functools
import os
import re
import shutil
import subprocess
import time
from collections import Counter, deque
from collections.abc import Callable
from pathlib import Path
from typing import Any

from .aggregate import aggregate_logs
from .decode import decode_value
from .gittools import GIT_TOOLS
from .logfile import HIT_LINE_CHARS, MAX_LINE_CHARS, clip_line, open_log, read_text_file
from .logformat import UNPARSED, is_stack_line, level_and_body, line_record, maybe_wrapped, unwrap
from .pathhint import dir_summary, glob_hint, missing_dir, path_hint
from .redact import is_enabled as redact_enabled
from .redact import redact_code, redact_code_lines, redact_log
from .scope import code_denied, current_scope, log_denied
from .stacktrace import ChainCollector, stack_from_record, starts_block
from .timefilter import (
    TimeWindow,
    WindowTracker,
    default_timezone,
    default_window,
    find_timestamp,
    parse_window,
    utc_stamp,
)

# ToolOutput 定义在 tooloutput.py，这里重新导出，保持 `tools.ToolOutput` 等用法不变
from .tooloutput import Status, ToolOutput, _err, _hint, _ok  # noqa: F401

# 搜索时跳过的目录
SKIP_DIRS = {
    ".git", "node_modules", ".venv", "venv", "__pycache__",
    "dist", "build", ".next", ".idea", ".mypy_cache", ".pytest_cache",
}

# 只检索这些代码 / 文本扩展名（白名单），其它一律跳过。
# 比黑名单更可靠：真实仓库里的二进制类型五花八门，列举永远不全。
CODE_EXTENSIONS = {
    ".py", ".pyi", ".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs",
    ".java", ".kt", ".kts", ".scala", ".groovy",
    ".go", ".rs", ".rb", ".php", ".pl", ".pm",
    ".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hxx",
    ".cs", ".swift", ".m", ".mm", ".dart", ".lua", ".r",
    ".sql", ".sh", ".bash", ".zsh", ".ps1", ".bat", ".cmd",
    ".json", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf",
    ".xml", ".html", ".htm", ".css", ".scss", ".sass", ".less",
    ".md", ".txt", ".env", ".properties", ".gradle",
    ".vue", ".svelte", ".astro",
    ".tf", ".tfvars", ".dockerfile",
}

CODE_FILENAMES = {
    "dockerfile", "makefile", "rakefile", "gemfile", "procfile",
    ".gitignore", ".dockerignore", ".env",
}

MAX_SEARCH_FILE_SIZE = 5 * 1024 * 1024  # 5 MB
MAX_CHUNK_LINES = 1000
MAX_CODE_LINES = 400
MAX_CONTEXT_LINES = 10
# 返回条数上限：模型偶尔会传几千，单次结果膨胀到 MB 级，转存后还要多轮分段读取，白白消耗步数
MAX_SEARCH_RESULTS = 200
MAX_GREP_RESULTS = 300
MAX_LIST_FILES = 1000

# Windows 保留设备名：os.walk 可能列出同名文件/junction，传给 relpath/abspath 会被解析成
# \\.\nul 之类的设备路径并抛 ValueError，直接跳过。
_WINDOWS_RESERVED = {
    "con", "prn", "aux", "nul",
    *(f"com{i}" for i in range(1, 10)),
    *(f"lpt{i}" for i in range(1, 10)),
}


def _is_code_file(name: str) -> bool:
    lower = name.lower()
    if lower in CODE_FILENAMES:
        return True
    return Path(name).suffix.lower() in CODE_EXTENSIONS


def _safe_relpath(root: str, name: str, base: Path) -> str | None:
    """纯词法计算相对路径，不触碰文件系统，也不会把 Windows 保留名解析成设备路径。"""
    if os.name == "nt" and name.split(".")[0].lower() in _WINDOWS_RESERVED:
        return None
    try:
        return str((Path(root) / name).relative_to(base))
    except ValueError:
        return None


def _compile(pattern: str, regex: bool, ignore_case: bool) -> tuple[re.Pattern[str], str]:
    """编译搜索模式。正则无效时自动退化为普通文本搜索，而不是直接报错让模型重试。"""
    flags = re.IGNORECASE if ignore_case else 0
    if not regex:
        return re.compile(re.escape(pattern), flags), ""
    try:
        return re.compile(pattern, flags), ""
    except re.error:
        return re.compile(re.escape(pattern), flags), "（正则无效，已按普通文本搜索）"


def _open_log_or_error(path: str):
    denied = log_denied(path)
    if denied:
        return None, _err(denied)
    try:
        return open_log(path), None
    except FileNotFoundError:
        return None, _err(f"日志文件不存在: {path}")
    except OSError as exc:
        return None, _err(f"无法打开日志: {exc}")


def _resolve_window(since: str, until: str) -> tuple[TimeWindow, ToolOutput | None]:
    """显式传了边界就用显式的，否则沿用 CLI 设置的默认窗口。"""
    if since or until:
        try:
            return parse_window(since, until), None
        except ValueError as exc:
            return TimeWindow(), _err(str(exc))
    return default_window(), None


NO_TIMESTAMP_NOTE = "（日志中没有识别到时间戳，已忽略时间窗口，按全文处理）"


def _human_size(size: int) -> str:
    value = float(size)
    for unit in ("B", "KB", "MB", "GB"):
        if value < 1024 or unit == "GB":
            return f"{value:.0f} {unit}" if unit == "B" else f"{value:.1f} {unit}"
        value /= 1024
    return f"{size} B"


# ---------------------------------------------------------------------------
# 日志工具
# ---------------------------------------------------------------------------

_LEVEL_ORDER = ("FATAL", "ERROR", "WARN", "INFO", "DEBUG", "TRACE")
_EXC_RE = re.compile(r"\b((?:[a-z_][\w$]*\.)*[A-Z][\w$]*(?:Exception|Error))\b")
_NORMALIZE = [
    (re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"), "<uuid>"),
    (re.compile(r"\b0x[0-9a-fA-F]+\b|\b[0-9a-fA-F]{12,}\b"), "<hex>"),
    (re.compile(r"\d+"), "#"),
]


_SEMANTIC_CODE = re.compile(
    r"\b(?:status(?:_?code)?|http_status|(?:error_?|err_?)?code)\s*[=:]\s*[\w.-]+"
    r"|\bHTTP(?:/\d(?:\.\d)?)?\s+[1-5]\d{2}\b",
    re.IGNORECASE,
)


def _error_signature(line: str, level_end: int = 0) -> str:
    """把一条错误日志归一化成"签名"：去掉时间戳、数字、id，同类错误才能聚到一起。"""
    body = line[level_end:].lstrip(" ]:|-\t")

    def normalize(text: str) -> str:
        for pattern, repl in _NORMALIZE:
            text = pattern.sub(repl, text)
        return text

    parts = []
    end = 0
    for match in _SEMANTIC_CODE.finditer(body):
        parts.extend((normalize(body[end:match.start()]), match.group()))
        end = match.end()
    parts.append(normalize(body[end:]))
    return "".join(parts)[:160].strip()


class _OverviewStats:
    def __init__(self) -> None:
        self.levels: Counter[str] = Counter()
        self.signatures: Counter[str] = Counter()
        self.first_seen: dict[str, int] = {}
        self.exceptions: Counter[str] = Counter()
        self.exc_first: dict[str, int] = {}
        self.first_ts = ""
        self.last_ts = ""
        self.total = 0
        self.window_first = 0
        self.window_last = 0
        self.window_lines = 0
        self.saw_timestamp = False
        self.timestamp_lines = 0
        self.level_lines = 0
        self.samples: list[tuple[int, str]] = []
        self.chains = ChainCollector()


def _scan_overview(log, window: TimeWindow) -> _OverviewStats:
    """扫描全文统计概览。时间范围总是按全文统计，级别/错误/异常只统计窗口内的行。"""
    stats = _OverviewStats()
    tracker = WindowTracker(window)
    chains = stats.chains
    block_has_ts = False
    for lineno, line in log.iter_lines(1):
        stats.total = lineno
        # 每行只做一次 JSON 解析 / 容器拆包，级别、时间、窗口和异常链都复用
        record = line_record(line)
        wrapped = unwrap(line, record) if record is not None or maybe_wrapped(line) else None
        parsed = level_and_body(line, record=record)
        # 没有时间戳的行（堆栈续行、JSON 里没带时间）不计入起止时间
        found = find_timestamp(line, record=record)
        if found:
            stats.saw_timestamp = True
            stats.timestamp_lines += 1
            if not stats.first_ts:
                stats.first_ts = found[0]
            stats.last_ts = found[0]
        if parsed:
            stats.level_lines += 1
        in_window = tracker.accept(line, found) if window else True
        # 普通 JSON 行既不是容器包装、也不是 ERROR，又没有打开的异常链时不用进 _collect_chain
        if chains.open or not found or (parsed and parsed[0] in ("FATAL", "ERROR")) or wrapped:
            _collect_chain(chains, lineno, line, parsed, found, in_window, block_has_ts, record, wrapped)
            if chains.open:
                block_has_ts = block_has_ts if chains.extended else bool(found)
        if not in_window:
            continue
        stats.window_lines += 1
        stats.window_first = stats.window_first or lineno
        stats.window_last = lineno
        if len(stats.samples) < 3:
            stats.samples.append((lineno, clip_line(line, 300)))
        if parsed:
            level, body = parsed
            stats.levels[level] += 1
            if level in ("FATAL", "ERROR"):
                sig = _error_signature(body[:4000])
                if sig:
                    stats.signatures[sig] += 1
                    stats.first_seen.setdefault(sig, lineno)
        for exc in set(_EXC_RE.findall(line[:4000])):
            stats.exceptions[exc] += 1
            stats.exc_first.setdefault(exc, lineno)
    chains.flush()
    return stats


def _collect_chain(chains: ChainCollector, lineno: int, line: str, parsed, found, in_window: bool,
                   block_has_ts: bool, record=UNPARSED, wrapped=UNPARSED) -> None:
    """按行收集异常链：异常头 + 紧跟着的堆栈续行交给 ChainCollector。

    已知的堆栈续行（帧、Caused by、Python traceback 内部）优先按续行处理，
    即使里面出现像时钟的文本（`Caused by: ... after 00:00:30`）或级别词也不切断。
    record / wrapped 是调用方已经算好的 JSON 解析和容器拆包结果。
    """
    if record is UNPARSED:
        record = line_record(line)
    if wrapped is UNPARSED:
        wrapped = unwrap(line, record) if record is not None or maybe_wrapped(line) else None
    text = wrapped[0] if wrapped else line
    if chains.open and (chains.continues_traceback(text) or is_stack_line(text)):
        if chains.extend(text):
            return
    if wrapped:
        found = find_timestamp(text, 1)
    if chains.open and not found and (block_has_ts or not parsed):
        if chains.extend(text):
            return
    chains.flush()
    if not in_window:
        return
    if parsed and parsed[0] in ("FATAL", "ERROR"):
        inner = record if not wrapped else line_record(text)
        stack = stack_from_record(inner) if inner else None
        if stack:
            chains.add_lines(lineno, [parsed[1], *stack])
        else:
            # 链路里保留原始行：解析器需要看到行尾的异常头 / Traceback 头
            chains.begin(lineno, text)
    elif not parsed and starts_block(text):
        chains.begin(lineno, text)


def _chain_lines(clusters) -> list[str]:
    out = []
    for i, cluster in enumerate(clusters, start=1):
        chain = cluster.example
        out.append(f"  {i}. x{cluster.count}  首次 L{cluster.first_line}  "
                   f"{redact_log(clip_line(cluster.describe_root(), 200))}")
        frame = chain.app_frame
        if frame:
            out.append(f"       位置：{redact_log(frame.describe())}")
        if chain.wrappers:
            out.append(f"       外层：{' ← '.join(chain.wrappers)}")
        more = "…" if cluster.count > len(cluster.lines) else ""
        out.append(f"       出现在：{'、'.join(f'L{n}' for n in cluster.lines)}{more}")
    return out


def _chain_meta(cluster) -> dict[str, Any]:
    chain = cluster.example
    frame = chain.app_frame
    return {
        "root": chain.root.type,
        "message": redact_log(clip_line(chain.root.message, 200)),
        "frame": redact_log(frame.describe()) if frame else "",
        "wrappers": chain.wrappers,
        "language": chain.language,
        "count": cluster.count,
        "first_line": cluster.first_line,
    }


def log_overview(path: str, since: str = "", until: str = "") -> ToolOutput:
    """快速了解整份日志：行数、大小、编码、时间范围、各级别数量、高频错误、异常链与异常类型。

    异常链按“根因异常 + 首个业务栈帧”聚类：同一个根因被不同外层异常包装时会合并成一类，
    并给出业务代码位置（可直接用 read_code_file 查看）和出现的行号（可用 read_log_chunk 查看完整堆栈）。

    建议作为排查的第一步调用，先掌握全局再决定搜索什么。大文件会扫描一遍全文，
    同时建立行索引，之后的 read_log_chunk 跳读会更快。

    Args:
        path: 日志文件路径。
        since: 可选，只统计该时间及之后的日志，如 `2026-06-09 14:00`、`14:00`。
        until: 可选，只统计到该时间为止（按给出的精度包含整段，`14:05` 包含 14:05:59）。
    """
    log, error = _open_log_or_error(path)
    if error:
        return error
    window, error = _resolve_window(since, until)
    if error:
        return error

    # 输出里的错误样例经过脱敏，所以脱敏开关也是缓存键的一部分
    key = ("overview", window, default_timezone(), redact_enabled())
    with log.scan_lock:
        cached = log.scan_cache.get(key)
        if cached is not None:
            return ToolOutput(str(cached), cached.status, **{**cached.meta, "cached": True})
        result = _build_overview(log, path, window)
        if result.status != "error":
            log.scan_cache[key] = result
        return result


def _stats_locked(log, window: TimeWindow) -> _OverviewStats:
    """按窗口缓存扫描统计，log_overview 与 compare_windows 共用（调用方须持有 log.scan_lock）。

    统计本身不含脱敏，脱敏在渲染时做，所以缓存键不需要带脱敏开关。
    """
    key = ("stats", window, default_timezone())
    stats = log.scan_cache.get(key)
    if stats is None:
        stats = _scan_overview(log, window)
        log.scan_cache[key] = stats
    return stats


def _build_overview(log, path: str, window: TimeWindow) -> ToolOutput:
    note = ""
    try:
        stats = _stats_locked(log, window)
        if window and not stats.saw_timestamp:
            window, note = TimeWindow(), NO_TIMESTAMP_NOTE
            stats = _stats_locked(log, window)
    except OSError as exc:
        return _err(f"读取失败: {exc}")

    if stats.total == 0:
        return _hint(f"日志为空: {path}", "empty")
    time_range = f"{stats.first_ts} → {stats.last_ts}" if stats.first_ts else ""
    if window and stats.window_lines == 0:
        return _hint(
            f"时间窗口 {window.describe()} 内没有日志（日志时间范围：{time_range}，共 {stats.total:,} 行）。",
            "empty_window",
            total_lines=stats.total,
        )

    levels = stats.levels
    meta = [f"大小 {_human_size(log.size)}", f"共 {stats.total:,} 行", f"编码 {log.encoding}"]
    if log.gz:
        meta.append("gzip 压缩")
    out = [f"--- 日志概览 {log.path.name} ---", " · ".join(meta)]
    if note:
        out.append(note)
    if time_range:
        out.append(f"时间范围：{time_range}")
    if window:
        out.append(
            f"时间窗口：{window.describe()}，对应 L{stats.window_first}-L{stats.window_last}，"
            f"共 {stats.window_lines:,} 行（以下统计只含窗口内）"
        )
    signatures, first_seen = stats.signatures, stats.first_seen
    exceptions, exc_first = stats.exceptions, stats.exc_first
    if levels:
        ordered = [f"{name} {levels[name]:,}" for name in _LEVEL_ORDER if levels[name]]
        out.append("级别分布：" + " · ".join(ordered))
    else:
        out.append("级别分布：未识别到标准日志级别")

    if signatures:
        out.append("")
        out.append("高频错误（数字 / id 已归一化，按次数排序）：")
        for i, (sig, count) in enumerate(signatures.most_common(10), start=1):
            out.append(f"  {i}. x{count}  首次 L{first_seen[sig]}  {redact_log(clip_line(sig, 200))}")
    clusters = stats.chains.top(8)
    if clusters:
        out.append("")
        out.append(f"异常链（按根因异常 + 首个业务栈帧聚类，共 {len(stats.chains.clusters)} 类；"
                   "同一根因被不同外层包装时会合并）：")
        out.extend(_chain_lines(clusters))
    if exceptions:
        out.append("")
        out.append("异常类型：")
        for exc, count in exceptions.most_common(10):
            out.append(f"  {exc}  x{count}  首次 L{exc_first[exc]}")
    return _ok(
        "\n".join(out),
        total_lines=stats.total,
        errors=levels["FATAL"] + levels["ERROR"],
        warnings=levels["WARN"],
        window=window.describe() if window else None,
        window_lines=stats.window_lines if window else None,
        chains=len(stats.chains.clusters),
        top_chains=[_chain_meta(c) for c in clusters[:5]],
        top_errors=[
            {"signature": redact_log(clip_line(sig, 200)), "count": count, "first_line": first_seen[sig]}
            for sig, count in signatures.most_common(5)
        ],
    )


def compare_windows(
    path: str, baseline_since: str, baseline_until: str, since: str = "", until: str = ""
) -> ToolOutput:
    """对比同一份日志里两个时间段的错误分布：基线（正常时段） vs 目标（出问题的时段）。

    一次返回两段的级别分布（次数和占比）、目标时段新出现的错误、明显增多的错误、减少或消失的错误。
    回答"为什么突然变多""和平时比有什么不同""发布前后有什么变化"时优先用它，
    比分别调两次 log_overview 再自己比对更准（已按每行出现率归一化，两段长度 / 流量不同也能比）。

    Args:
        path: 日志文件路径。
        baseline_since: 基线时段起点，如 `13:00` 或 `2026-06-09 13:00`。
        baseline_until: 基线时段终点。
        since: 目标时段起点；不传时沿用本次运行的时间窗口，没有窗口就是全文。
        until: 目标时段终点。
    """
    from .compare import render_comparison

    log, error = _open_log_or_error(path)
    if error:
        return error
    try:
        base_window = parse_window(baseline_since, baseline_until)
    except ValueError as exc:
        return _err(f"基线时段有误：{exc}")
    if not base_window.since or not base_window.until:
        return _err("基线时段需要同时给出 baseline_since 和 baseline_until")
    target_window, error = _resolve_window(since, until)
    if error:
        return error
    try:
        # 目标时段通常就是本轮的时间窗口，log_overview 已经扫过一遍；基线反复对比时也只扫一次
        with log.scan_lock:
            base = _stats_locked(log, base_window)
            target = _stats_locked(log, target_window)
    except OSError as exc:
        return _err(f"读取失败: {exc}")
    if not base.saw_timestamp:
        return _hint(f"日志里没有识别到时间戳，无法按时间段对比: {path}", "no_timestamp")
    if base.window_lines == 0:
        return _hint(
            f"基线时段 {base_window.describe()} 内没有日志（日志时间范围：{base.first_ts} → {base.last_ts}）。",
            "empty_window",
        )
    if target.window_lines == 0:
        return _hint(f"目标时段 {target_window.describe()} 内没有日志。", "empty_window")

    target_desc = target_window.describe() if target_window else "全文"
    text = render_comparison(
        log.path.name, base_window.describe(), target_desc, base, target,
        lambda sig: redact_log(clip_line(sig, 200)),
    )
    base_errors = base.levels["FATAL"] + base.levels["ERROR"]
    target_errors = target.levels["FATAL"] + target.levels["ERROR"]
    new_count = sum(1 for sig in target.signatures if sig not in base.signatures)
    return _ok(text, base_errors=base_errors, target_errors=target_errors, new_signatures=new_count)


def read_log_chunk(path: str, start_line: int = 1, num_lines: int = 200) -> ToolOutput:
    """读取日志文件的指定行区间（带行号）。

    日志通常很大，不要试图一次读完。单行超过 1000 字会被截断。

    Args:
        path: 日志文件路径。
        start_line: 起始行号（从 1 开始）。
        num_lines: 读取的行数，默认 200，最多 1000。
    """
    log, error = _open_log_or_error(path)
    if error:
        return error
    start_line = max(1, int(start_line))
    num_lines = max(1, min(int(num_lines), MAX_CHUNK_LINES))
    end_line = start_line + num_lines - 1

    lines: list[str] = []
    try:
        for lineno, text in log.iter_lines(start_line):
            if lineno > end_line:
                break
            lines.append(f"{lineno}: {clip_line(text)}")
    except OSError as exc:
        return _err(f"读取失败: {exc}")

    if not lines:
        total = f"（文件共 {log.total_lines:,} 行）" if log.total_lines is not None else ""
        return _hint(f"第 {start_line} 行之后没有内容{total}。", "eof", total_lines=log.total_lines)
    last = start_line + len(lines) - 1
    total = f"，共 {log.total_lines:,} 行" if log.total_lines is not None else ""
    header = f"--- {path} 第 {start_line}-{last} 行{total} ---"
    return _ok(header + "\n" + redact_log("\n".join(lines)), start=start_line, end=last, total_lines=log.total_lines)


class _SearchResult:
    def __init__(self) -> None:
        self.lines: list[str] = []
        self.hits = 0
        self.truncated = False
        self.saw_timestamp = False


_REGEX_META = frozenset(r"\.^$*+?{}[]|()")


def _literal_needle_bytes(log, pattern: str, literal: bool, ignore_case: bool) -> bytes | None:
    """区分大小写的纯字面量搜索在字节流编码上可先做字节级预筛，跳过绝大多数不命中行的解码。"""
    if not pattern or ignore_case or not log.byte_oriented or "\n" in pattern or "\r" in pattern:
        return None
    if not literal and any(ch in _REGEX_META for ch in pattern):
        return None
    encoding = "utf-8" if log.encoding == "utf-8-sig" else log.encoding
    try:
        return pattern.encode(encoding)
    except (UnicodeEncodeError, LookupError):
        return None


def _scan_search(
    log,
    compiled: re.Pattern[str],
    context: int,
    start_line: int,
    end_line: int,
    max_results: int,
    window: TimeWindow,
    needle_bytes: bytes | None = None,
) -> _SearchResult:
    result = _SearchResult()
    out = result.lines
    tracker = WindowTracker(window)
    before: deque[tuple[int, str]] = deque(maxlen=context or 1)
    after_left = 0
    last_printed = 0
    lines_iter = (
        log.iter_lines_matching(start_line, needle_bytes)
        if (needle_bytes is not None and not window and not context)
        else log.iter_lines(start_line)
    )
    for lineno, text in lines_iter:
        if end_line and lineno > end_line:
            break
        if window and not tracker.accept(text):
            # 窗口外的行既不算命中也不作为上下文
            before.clear()
            after_left = 0
            if tracker.done:
                break
            continue
        match = compiled.search(text)
        if match:
            if result.hits >= max_results:
                result.truncated = True
                break
            result.hits += 1
            if context:
                first = before[0][0] if before else lineno
                if out and first > last_printed + 1:
                    out.append("--")
                out.extend(f"{no}- {clip_line(t)}" for no, t in before)
                before.clear()
            out.append(f"{lineno}: {clip_line(text, HIT_LINE_CHARS, focus=match.start())}")
            last_printed = lineno
            after_left = context
        elif after_left:
            out.append(f"{lineno}- {clip_line(text)}")
            last_printed = lineno
            after_left -= 1
        elif context:
            before.append((lineno, text))
    result.saw_timestamp = tracker.saw_timestamp
    return result


def list_log_files(paths: list[str] | None = None) -> ToolOutput:
    """列出当前排查会话已登记的全部日志文件概览（路径、大小、编码与是否压缩）。

    当一次上传了压缩包或登记了多份服务日志时，先调本工具掌握全量文件清单，再挑选重点文件做
    `log_overview` / `search_logs` / `aggregate_logs`，不必逐个盲查。

    Args:
        paths: 可选；留空时自动列出当前会话登记的全部日志文件。
    """
    if paths:
        target_paths = [str(p).strip() for p in ([paths] if isinstance(paths, str) else paths) if str(p).strip()]
    else:
        scope = current_scope()
        if scope is None or not scope.logs:
            return _hint("当前会话未登记日志文件。", "empty", count=0, total_bytes=0)
        target_paths = [str(p) for p in sorted(scope.logs)]

    if not target_paths:
        return _hint("当前会话未登记日志文件。", "empty", count=0, total_bytes=0)

    lines: list[str] = []
    total_bytes = 0
    readable = 0
    for idx, raw in enumerate(target_paths, start=1):
        denied = log_denied(raw)
        if denied:
            lines.append(f"  {idx:>2}. {raw}  [拒绝访问]")
            continue
        try:
            log = open_log(raw)
            total_bytes += log.size
            readable += 1
            tags = [_human_size(log.size), log.encoding]
            if log.gz:
                tags.append("gzip")
            if log.total_lines is not None:
                tags.append(f"{log.total_lines:,} 行")
            lines.append(f"  {idx:>2}. {log.path.name}  ({' · '.join(tags)})  —  {raw}")
        except FileNotFoundError:
            lines.append(f"  {idx:>2}. {raw}  [文件不存在]")
        except OSError as exc:
            lines.append(f"  {idx:>2}. {raw}  [无法读取: {exc}]")

    header = f"--- 共 {len(target_paths)} 份已登记日志（可读 {readable} 份，合计 {_human_size(total_bytes)}）---"
    return _ok(header + "\n" + "\n".join(lines), count=len(target_paths), readable=readable, total_bytes=total_bytes)


def search_logs(
    path: str = "",
    pattern: str = "",
    regex: bool = True,
    ignore_case: bool = False,
    context: int = 0,
    start_line: int = 1,
    end_line: int = 0,
    since: str = "",
    until: str = "",
    max_results: int = 50,
    paths: list[str] | None = None,
) -> ToolOutput:
    """在一份或多份日志中搜索关键字/正则，返回命中行（`行号: 内容` 或 `文件名:行号: 内容`）及可选上下文。

    用于快速定位 ERROR、Exception、Traceback、特定关键词等。多份日志场景下可直接传 `paths`（或同时留空 `path` 与 `paths` 搜索当前会话全部日志），一次确认报错分布在哪些文件里。

    Args:
        path: 单份日志文件路径；传 `paths` 搜索多份时可留空。
        pattern: 搜索模式。默认按正则解释，如 `ERROR|Exception`。
        regex: 为 False 时按普通文本搜索。搜索含 `[ ] ( ) . * ?` 的原文（如 `[ERROR]`、
            `foo(bar)`）时务必传 False，否则会被当成正则元字符。
        ignore_case: 是否忽略大小写。
        context: 每个命中额外返回前后各几行上下文（0-10），省去再调 read_log_chunk。
        start_line: 只搜索从该行开始的内容。
        end_line: 只搜索到该行为止，0 表示到文件末尾。
        since: 可选，只搜索该时间及之后的日志，如 `2026-06-09 14:00`、`14:00`。
            没有时间戳的行（如堆栈）沿用上一条日志的时间。
        until: 可选，只搜索到该时间为止（按给出的精度包含整段）。
        max_results: 最多返回的命中数，默认 50，上限 200。
        paths: 可选，多份日志路径列表；与 `path` 同时为空时自动搜索当前会话登记的全部日志。
    """
    if not str(pattern):
        return _err("pattern 不能为空。")

    target_paths: list[str] = []
    if path and str(path).strip():
        target_paths.append(str(path).strip())
    if paths:
        if isinstance(paths, str):
            target_paths.append(paths.strip())
        else:
            target_paths.extend(str(p).strip() for p in paths if str(p).strip())
    if not target_paths:
        scope = current_scope()
        if scope is not None and scope.logs:
            target_paths = [str(p) for p in sorted(scope.logs)]
        else:
            return _err("请提供日志文件 path 或 paths。")
    target_paths = list(dict.fromkeys(target_paths))

    window, error = _resolve_window(since, until)
    if error:
        return error
    compiled, note = _compile(pattern, regex, ignore_case)
    literal = not regex or bool(note)
    context = max(0, min(int(context), MAX_CONTEXT_LINES))
    max_results = max(1, min(int(max_results), MAX_SEARCH_RESULTS))
    start_line = max(1, int(start_line))
    end_line = int(end_line or 0)

    # 单文件分支保持原有输出与元数据格式完全不变
    if len(target_paths) == 1:
        single_path = target_paths[0]
        log, error = _open_log_or_error(single_path)
        if error:
            return error
        needle_bytes = _literal_needle_bytes(log, pattern, literal, ignore_case)
        try:
            found = _scan_search(log, compiled, context, start_line, end_line, max_results, window, needle_bytes)
            if window and not found.saw_timestamp:
                window, note = TimeWindow(), note + NO_TIMESTAMP_NOTE
                found = _scan_search(log, compiled, context, start_line, end_line, max_results, window, needle_bytes)
        except OSError as exc:
            return _err(f"搜索失败: {exc}")

        window_note = f"（时间窗口 {window.describe()}）" if window else ""
        if not found.hits:
            return _hint(f"未匹配到 '{pattern}'{window_note}{note}。", "no_match", hits=0)
        body = redact_log("\n".join(found.lines))
        tail = (
            f"\n... 命中超过 {max_results} 条，仅显示前 {max_results} 条（可缩小行范围、时间窗口或换更精确的模式）。"
            if found.truncated
            else ""
        )
        header = f"{window_note}{note}"
        return _ok(
            (f"{header}\n" if header else "") + body + tail,
            hits=found.hits,
            truncated=found.truncated,
            window=window.describe() if window else None,
        )

    # 多文件分支
    logs = []
    opened: list[str] = []
    skipped: list[str] = []
    for p in target_paths:
        log, err = _open_log_or_error(p)
        if err:
            skipped.append(f"{p}（{str(err).removeprefix('[错误]').strip()}）")
            continue
        logs.append(log)
        opened.append(p)
    if not logs:
        return _err("所有日志都无法打开：" + "；".join(skipped))
    if skipped:
        note += "（已跳过无法打开的日志：" + "；".join(skipped) + "）"

    labels = _trace_labels(opened)
    out_lines: list[str] = []
    per_file: list[int] = []
    total_hits = 0
    truncated = False
    remaining = max_results

    try:
        for log, label in zip(logs, labels, strict=True):
            if remaining <= 0:
                # 仍需感知后面文件是否还有命中以准确标记 truncated
                needle_bytes = _literal_needle_bytes(log, pattern, literal, ignore_case)
                probe = _scan_search(log, compiled, 0, start_line, end_line, 1, window, needle_bytes)
                if probe.hits:
                    truncated = True
                per_file.append(0)
                continue
            needle_bytes = _literal_needle_bytes(log, pattern, literal, ignore_case)
            active_window = window
            found = _scan_search(log, compiled, context, start_line, end_line, remaining, active_window, needle_bytes)
            if active_window and not found.saw_timestamp:
                active_window = TimeWindow()
                note += f"（{label} 中没有识别到时间戳，已忽略时间窗口）"
                found = _scan_search(log, compiled, context, start_line, end_line, remaining, active_window, needle_bytes)
            per_file.append(found.hits)
            total_hits += found.hits
            remaining -= found.hits
            truncated = truncated or found.truncated
            if found.lines:
                if out_lines:
                    out_lines.append("")
                for raw_line in found.lines:
                    out_lines.append(raw_line if raw_line == "--" else f"{label}:{raw_line}")
    except OSError as exc:
        return _err(f"搜索失败: {exc}")

    window_note = f"（时间窗口 {window.describe()}）" if window else ""
    if total_hits == 0:
        return _hint(
            f"{len(opened)} 份日志中都未匹配到 '{pattern}'{window_note}{note}。",
            "no_match",
            hits=0,
            files=0,
            total_files=len(opened),
        )

    matched_files = sum(1 for c in per_file if c > 0)
    summary_parts = [f"{label} {count} 条" for label, count in zip(labels, per_file, strict=True) if count > 0]
    header_lines = [
        f"跨 {len(opened)} 份日志搜索 '{pattern}'：{matched_files} 份命中，共 {total_hits}{'+' if truncated else ''} 条{window_note}{note}",
        "各日志命中：" + "，".join(summary_parts),
    ]
    tail = (
        f"\n... 命中超过 {max_results} 条，仅显示前 {max_results} 条（可指定单个 path、缩小时间窗口或调大 max_results）。"
        if truncated
        else ""
    )
    return _ok(
        "\n".join(header_lines) + "\n" + redact_log("\n".join(out_lines)) + tail,
        hits=total_hits,
        files=matched_files,
        total_files=len(opened),
        skipped_files=len(skipped),
        truncated=truncated,
        window=window.describe() if window else None,
    )


# 命中行之后紧跟的无时间戳行（Java 堆栈、多行 SQL）视为同一条日志，一并带出
_TRACE_CONTINUATION = 30
MAX_TRACE_LINES = 500


class _TraceEntry:
    __slots__ = ("stamp", "file_index", "lineno", "lines")

    def __init__(self, stamp: Any, file_index: int, lineno: int, line: str) -> None:
        self.stamp = stamp
        self.file_index = file_index
        self.lineno = lineno
        self.lines = [line]


def _scan_trace(
    log, file_index: int, label: str, compiled: re.Pattern[str], window: TimeWindow, limit: int
) -> tuple[list[_TraceEntry], bool, bool]:
    """返回 (命中条目, 是否截断, 是否见到过时间戳)。"""
    tracker = WindowTracker(window)
    entries: list[_TraceEntry] = []
    stamp: Any = None
    saw_timestamp = False
    follow = 0
    for lineno, text in log.iter_lines(1):
        if window and not tracker.accept(text):
            follow = 0
            if tracker.done:
                break
            continue
        found = find_timestamp(text)
        if found:
            stamp = found[1]
            saw_timestamp = True
        match = compiled.search(text)
        if match:
            if len(entries) >= limit:
                return entries, True, saw_timestamp or tracker.saw_timestamp
            entries.append(
                _TraceEntry(stamp, file_index, lineno, f"{label}:{lineno}  {clip_line(text, HIT_LINE_CHARS, focus=match.start())}")
            )
            # 整份日志都没有时间戳时不做"续行"判断，否则每个命中都会拖出后面 30 行
            follow = _TRACE_CONTINUATION if found else 0
        elif follow and not found:
            entries[-1].lines.append(f"{label}:{lineno}- {clip_line(text)}")
            follow -= 1
        else:
            follow = 0
    return entries, False, saw_timestamp or tracker.saw_timestamp


def _trace_sort_key(entries: list[_TraceEntry]) -> Callable[[_TraceEntry], tuple]:
    from datetime import datetime

    # 有的日志只有时刻（syslog 的 `Jun 9 14:02:03` 之类），和带日期的混在一起时统一按一天中的时刻排
    time_only = any(e.stamp is not None and not isinstance(e.stamp, datetime) for e in entries)

    def key(entry: _TraceEntry) -> tuple:
        stamp = entry.stamp
        if stamp is None:
            return (0, 0, entry.file_index, entry.lineno)
        if isinstance(stamp, datetime):
            value = utc_stamp(stamp).astimezone(default_timezone()).time() if time_only else utc_stamp(stamp)
        else:
            value = stamp
        return (1, value, entry.file_index, entry.lineno)

    return key


def _trace_labels(paths: list[str]) -> list[str]:
    names = [Path(p).name or p for p in paths]
    # 不同目录下的同名日志（如两台机器的 app.log）用完整路径区分，否则引用行号会串
    return [p if names.count(n) > 1 else n for p, n in zip(paths, names, strict=True)]


def trace_request(
    paths: list[str],
    key: str,
    regex: bool = False,
    ignore_case: bool = False,
    since: str = "",
    until: str = "",
    max_lines: int = 200,
) -> ToolOutput:
    """跨一份或多份日志追踪同一个请求：找出所有包含该标识的行，按时间合并排序，得到完整链路。

    适合"这个请求为什么降级 / 失败 / 走了某个分支"这类问题：传入 traceId、requestId、订单号、
    手机号等标识，一次拿到请求进来 → 各次尝试 → 最终结果的时间线，不必多次 search_logs 自己拼。
    命中行后面紧跟的堆栈等无时间戳行会一并带出（`文件:行号-`）。

    Args:
        paths: 日志文件路径列表；只有一份日志时也传列表。
        key: 请求标识。默认按普通文本匹配；要同时追多个标识（如 traceId 和它派生的子请求 id）
            时传 `regex=True` 并写成 `id1|id2`。
        regex: 为 True 时把 key 当正则。
        ignore_case: 是否忽略大小写。
        since: 可选，只看该时间及之后的日志。
        until: 可选，只看到该时间为止。
        max_lines: 最多返回的命中行数（按时间先后截取，不含带出的堆栈行）。
    """
    if isinstance(paths, str):
        paths = [paths]
    paths = [str(p) for p in paths if str(p).strip()]
    if not paths:
        return _err("至少需要传入一份日志路径。")
    if not str(key).strip():
        return _err("key 不能为空。")
    window, error = _resolve_window(since, until)
    if error:
        return error
    compiled, note = _compile(key, regex, ignore_case)
    max_lines = max(1, min(int(max_lines), MAX_TRACE_LINES))

    # 一份打不开（路径写错、被轮转删掉、不在登记范围）不拖累其它日志：跳过并在结果里说明
    logs = []
    opened: list[str] = []
    skipped: list[str] = []
    for path in paths:
        log, error = _open_log_or_error(path)
        if error:
            skipped.append(f"{path}（{str(error).removeprefix('[错误]').strip()}）")
            continue
        logs.append(log)
        opened.append(path)
    if not logs:
        return _err("所有日志都无法打开：" + "；".join(skipped))
    if skipped:
        note += "（已跳过无法打开的日志：" + "；".join(skipped) + "）"
    paths = opened

    labels = _trace_labels(paths)
    entries: list[_TraceEntry] = []
    per_file: list[int] = []
    truncated = False
    any_timestamp = False
    try:
        for index, (log, label) in enumerate(zip(logs, labels, strict=True)):
            found, cut, saw = _scan_trace(log, index, label, compiled, window, max_lines)
            if window and not saw:
                # 这份日志没有时间戳：时间窗口对它无意义，按全文追踪
                found, cut, saw = _scan_trace(log, index, label, compiled, TimeWindow(), max_lines)
                note += f"（{label} 中没有识别到时间戳，已忽略时间窗口）"
            entries.extend(found)
            per_file.append(len(found))
            truncated = truncated or cut
            any_timestamp = any_timestamp or saw
    except OSError as exc:
        return _err(f"追踪失败: {exc}")

    window_note = f"（时间窗口 {window.describe()}）" if window else ""
    if not entries:
        return _hint(f"{len(paths)} 份日志中都没有 '{key}'{window_note}{note}。", "no_match", hits=0, files=0)

    entries.sort(key=_trace_sort_key(entries))
    if len(entries) > max_lines:
        entries = entries[:max_lines]
        truncated = True

    matched_files = sum(1 for count in per_file if count)
    header = [f"追踪 '{key}'：{len(paths)} 份日志中 {matched_files} 份命中，共 {sum(per_file)} 行{window_note}{note}"]
    if len(paths) > 1:
        header.append("各日志命中：" + "，".join(f"{label} {count} 行" for label, count in zip(labels, per_file, strict=True)))
    if not any_timestamp:
        header.append("（日志中没有识别到时间戳，以下按文件顺序排列）")
    header.append("--- 按时间排序 ---")
    body = "\n".join(line for entry in entries for line in entry.lines)
    tail = (
        f"\n... 命中较多，仅显示最早的 {len(entries)} 行（可缩小时间窗口，或换更精确的标识）。" if truncated else ""
    )
    return _ok(
        "\n".join(header) + "\n" + redact_log(body) + tail,
        hits=len(entries),
        files=matched_files,
        total_files=len(paths),
        skipped_files=len(skipped),
        truncated=truncated,
        window=window.describe() if window else None,
    )


# ---------------------------------------------------------------------------
# 源码工具
# ---------------------------------------------------------------------------

_FILE_LIST_TTL = 60.0
_file_list_cache: dict[str, tuple[float, list[str]]] = {}


def _code_files(base: Path) -> list[str]:
    """列出 base 下全部代码文件的相对路径（已排序），60 秒内复用结果。"""
    key = str(base.resolve())
    cached = _file_list_cache.get(key)
    now = time.monotonic()
    if cached and now - cached[0] < _FILE_LIST_TTL:
        return cached[1]
    results: list[str] = []
    for root, dirs, files in os.walk(base):
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
        for name in files:
            if not _is_code_file(name):
                continue
            rel = _safe_relpath(root, name, base)
            if rel is not None:
                results.append(rel)
    results.sort()
    _file_list_cache[key] = (now, results)
    return results


def list_code_files(code_dir: str, path_glob: str = "", max_files: int = 300) -> ToolOutput:
    """列出源码目录下的代码文件（自动跳过 node_modules、.git 等无关目录）。

    Args:
        code_dir: 源码目录路径。
        path_glob: 可选的路径过滤，如 `*.java`、`src/order/*`；已知类名时用 `*OrderService*` 直接找到它的路径。
        max_files: 最多列出的文件数量，默认 300，上限 1000。
    """
    denied = code_denied(code_dir)
    if denied:
        return _err(denied)
    base = Path(code_dir).expanduser()
    if not base.is_dir():
        return _err(*missing_dir(code_dir))
    max_files = max(1, min(int(max_files), MAX_LIST_FILES))
    every = _code_files(base)
    files = [f for f in every if _glob_match(f, path_glob)] if path_glob else every
    if not files:
        if every:
            return _hint(f"path_glob '{path_glob}' 没有匹配到任何文件。", "no_path", glob_hint(path_glob, every))
        return _hint(f"{code_dir} 下没有代码文件。", "empty")
    shown = files[:max_files]
    tail = (
        f"\n... 共 {len(files)} 个文件，已达上限 {max_files}，可用 path_glob 缩小范围。{dir_summary(files)}"
        if len(files) > max_files
        else ""
    )
    return _ok("\n".join(shown) + tail, shown=len(shown), total=len(files))


_ANY_DIRS = re.compile(r"(?:^|(?<=/))(?:\*\*/)+")
_MAX_ANY_DIRS = 5
_CURRENT_DIR = re.compile(r"(?:^|(?<=/))(?:\./+)+")


@functools.lru_cache(maxsize=64)
def _glob_variants(pattern: str) -> tuple[str, ...]:
    """把 path_glob 展开成 fnmatch 能正确处理的几种写法，与 git 的路径规则一致。

    fnmatch 的 `**/` 至少要占一层目录；补上零层的写法，让 `src/**/*.java` 也包含 `src/A.java`。
    待匹配的路径都不带 `./`，所以 `./src/*` 要先去掉 `./`，否则一个文件都匹配不到。
    """
    normalized = _CURRENT_DIR.sub("", pattern.replace("\\", "/"))
    head, *rest = _ANY_DIRS.split(normalized, maxsplit=_MAX_ANY_DIRS)
    variants = [head]
    for piece in rest:
        variants = [prefix + dirs + piece for prefix in variants for dirs in ("", "*/")]
    return tuple(variants)


def _glob_match(rel: str, pattern: str) -> bool:
    normalized = rel.replace("\\", "/")
    name = normalized.rsplit("/", 1)[-1]
    return any(fnmatch.fnmatch(normalized, p) or fnmatch.fnmatch(name, p) for p in _glob_variants(pattern))


def read_code_file(code_dir: str, rel_path: str, start_line: int = 1, end_line: int = 0) -> ToolOutput:
    """读取源码文件的指定行区间，每行带行号（报告里引用 `文件:行号` 时以此为准）。

    不指定 end_line 时最多返回 400 行；大文件请结合 grep_code 的行号按区间读取。

    Args:
        code_dir: 源码根目录。
        rel_path: 相对于根目录的文件路径，取自 list_code_files / grep_code 的结果，不要按包名或模块名推测。
        start_line: 起始行号（从 1 开始）。
        end_line: 结束行号（含），0 表示从 start_line 起读 400 行。
    """
    denied = code_denied(code_dir)
    if denied:
        return _err(denied)
    base = Path(code_dir).expanduser().resolve()
    if not base.is_dir():
        return _err(*missing_dir(code_dir))
    target = (base / rel_path).resolve()
    if not target.is_relative_to(base):
        return _err(f"非法路径（越界）: {rel_path}")
    if target.is_dir():
        return _err(f"这是目录，不是文件: {rel_path or '.'}", "\n用 list_code_files 查看其中的文件。")
    if not target.is_file():
        return _err(f"文件不存在: {rel_path}", path_hint(rel_path, _code_files(base)))
    try:
        size = target.stat().st_size
    except OSError as exc:
        return _err(f"无法访问文件: {exc}")
    if size > MAX_SEARCH_FILE_SIZE:
        return _err(
            f"文件过大（{_human_size(size)}，上限 {_human_size(MAX_SEARCH_FILE_SIZE)}），"
            f"已拒绝读取。请用 grep_code 定位行号后再按区间读取。"
        )
    try:
        all_lines = read_text_file(target).splitlines()
    except OSError as exc:
        return _err(f"读取失败: {exc}")

    total = len(all_lines)
    if total == 0:
        return _hint(f"文件为空: {rel_path}", "empty")
    start = max(1, int(start_line))
    if start > total:
        return _hint(f"第 {start} 行超出文件范围（共 {total} 行）。", "eof", total_lines=total)
    end = int(end_line or 0)
    end = min(total, end if end >= start else start + MAX_CODE_LINES - 1)
    end = min(end, start + MAX_CODE_LINES * 2 - 1)

    # 整份文件脱敏后再取区间：只读私钥块中间几行时也能遮住（见 redact_code_lines）
    shown = redact_code_lines(all_lines)
    width = len(str(end))
    body = "\n".join(
        f"{no:>{width}} | {clip_line(shown[no - 1], MAX_LINE_CHARS)}" for no in range(start, end + 1)
    )
    header = f"--- {rel_path} 第 {start}-{end} 行，共 {total} 行 ---"
    tail = f"\n... 还有 {total - end} 行未显示，用 start_line={end + 1} 继续读取。" if end < total else ""
    return _ok(header + "\n" + body + tail, start=start, end=end, total_lines=total)


def _grep_with_rg(base: Path, compiled_src: str, literal: bool, ignore_case: bool, path_glob: str, max_results: int) -> list[str] | None:
    """用 ripgrep 加速检索；rg 不可用、正则语法不兼容或出错时返回 None，交给纯 Python 实现。"""
    rg = shutil.which("rg")
    if not rg or os.environ.get("LOG_AGENT_NO_RG"):
        return None
    args = [
        rg, "--no-heading", "--line-number", "--color", "never", "--no-messages",
        "--hidden", "--no-ignore",
        "--sort", "path", "--max-filesize", "5M", "--max-columns", str(MAX_LINE_CHARS + 50),
        "--max-columns-preview",
    ]
    if literal:
        args.append("--fixed-strings")
    if ignore_case:
        args.append("--ignore-case")
    for ext in sorted(CODE_EXTENSIONS):
        args += ["--iglob", f"*{ext}"]
    for name in sorted(CODE_FILENAMES):
        args += ["--iglob", name]
    for skip in sorted(SKIP_DIRS):
        args += ["--glob", f"!{skip}/"]
    # path_glob 不交给 rg：rg 的多个正向 glob 是并集，会绕过上面的扩展名白名单，改为下面逐行过滤
    # 必须显式给出搜索路径：stdin 不是终端时 rg 会改为搜索 stdin
    args += ["-e", compiled_src, "--", "."]

    try:
        proc = subprocess.Popen(
            args, cwd=base, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, encoding="utf-8", errors="replace",
        )
    except OSError:
        return None

    matches: list[str] = []
    assert proc.stdout is not None
    try:
        for raw in proc.stdout:
            m = re.match(r"^(.*?):(\d+):(.*)$", raw.rstrip("\r\n"))
            if not m:
                continue
            rel, lineno, text = m.groups()
            rel = rel.removeprefix("./").removeprefix(".\\")
            if path_glob and not _glob_match(rel, path_glob):
                continue
            matches.append(f"{rel}:{lineno}: {clip_line(text)}")
            if len(matches) > max_results:
                break
    finally:
        if proc.poll() is None:
            proc.kill()
        proc.wait()
    # 退出码 2 = rg 报错（通常是正则语法与 Python 不兼容），回退
    if proc.returncode == 2 and not matches:
        return None
    return matches


def grep_code(
    code_dir: str,
    pattern: str,
    regex: bool = True,
    ignore_case: bool = False,
    path_glob: str = "",
    max_results: int = 80,
) -> ToolOutput:
    """在源码目录中递归搜索关键字/正则，返回 `文件:行号: 内容`。

    用于把日志里的报错信息（函数名、错误字符串、异常类名）关联回源码位置。

    Args:
        code_dir: 源码根目录。
        pattern: 搜索模式，默认按正则解释。
        regex: 为 False 时按普通文本搜索（搜索含括号、点号的原文时建议 False）。
        ignore_case: 是否忽略大小写。
        path_glob: 可选的路径过滤，如 `*.java`、`src/order/*`。
        max_results: 最多返回的命中条数，默认 80，上限 300。
    """
    denied = code_denied(code_dir)
    if denied:
        return _err(denied)
    base = Path(code_dir).expanduser()
    if not base.is_dir():
        return _err(*missing_dir(code_dir))
    max_results = max(1, min(int(max_results), MAX_GREP_RESULTS))
    compiled, note = _compile(pattern, regex, ignore_case)
    literal = not regex or bool(note)

    matches = _grep_with_rg(base, pattern, literal, ignore_case, path_glob, max_results)
    if matches is None:
        matches = []
        for rel in _code_files(base):
            if path_glob and not _glob_match(rel, path_glob):
                continue
            fpath = base / rel
            try:
                if fpath.stat().st_size > MAX_SEARCH_FILE_SIZE:
                    continue
                content = read_text_file(fpath)
            except OSError:
                continue
            for i, line in enumerate(content.splitlines(), start=1):
                if compiled.search(line):
                    matches.append(f"{rel}:{i}: {clip_line(line)}")
                    if len(matches) > max_results:
                        break
            if len(matches) > max_results:
                break

    if not matches:
        if path_glob:
            every = _code_files(base)
            if every and not any(_glob_match(f, path_glob) for f in every):
                return _hint(
                    f"path_glob '{path_glob}' 没有匹配到任何文件，等于没有搜索，不能说明源码里没有 '{pattern}'。",
                    "no_path", glob_hint(path_glob, every), hits=0,
                )
        return _hint(f"源码中未匹配到 '{pattern}'{note}。", "no_match", hits=0)
    shown = matches[:max_results]
    truncated = len(matches) > max_results
    tail = f"\n... 命中超过 {max_results} 条，仅显示前 {max_results} 条（可用 path_glob 缩小范围）。" if truncated else ""
    files = {line.split(":", 1)[0] for line in shown}
    return _ok(
        (f"{note}\n" if note else "") + redact_code("\n".join(shown), preserve_lines=True) + tail,
        hits=len(shown),
        files=len(files),
        truncated=truncated,
    )


ALL_TOOLS: list[Callable[..., ToolOutput]] = [
    list_log_files,
    log_overview,
    compare_windows,
    aggregate_logs,
    read_log_chunk,
    search_logs,
    trace_request,
    decode_value,
    list_code_files,
    read_code_file,
    grep_code,
    *GIT_TOOLS,
]


def _with_artifact(func: Callable[..., ToolOutput]):
    """包装成 LangChain 工具：正文给模型，结构化 meta 作为 artifact 只给展示层。"""
    from langchain_core.tools import tool

    @functools.wraps(func)
    def runner(*args: Any, **kwargs: Any) -> tuple[str, dict[str, Any]]:
        result = func(*args, **kwargs)
        if isinstance(result, ToolOutput):
            return str(result), result.artifact
        return str(result), {"status": "ok"}

    return tool(runner, response_format="content_and_artifact")


def as_langchain_tools() -> list[Any]:
    return [_with_artifact(func) for func in ALL_TOOLS]
