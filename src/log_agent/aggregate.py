"""日志结构化聚合与统计工具（只读、纯 Python、走 AccessScope 与脱敏）。

补足 `log_overview` / `search_logs` 无法精确回答的统计类问题：
- `top_values`：按 JSON 字段、logfmt 键或正则捕获组统计高频取值 Top-N、占比及首见行号；
- `numeric_stats`：统计数值字段（支持 ms / s / us / % 单位自动归一）的 count / min / avg / p50 / p95 / p99 / max，
  可选 `group_by` 分组对比各接口 / 租户 / 渠道的分位数；
- `time_series`：按时间桶统计匹配日志趋势与尖峰时段。
"""

from __future__ import annotations

import math
import random
import re
from collections import Counter
from dataclasses import dataclass, field
from datetime import datetime, time, timedelta
from pathlib import Path
from typing import Any

from .logfile import clip_line, open_log
from .logformat import level_and_body, line_record, lookup, normalize_level
from .redact import redact_log
from .scope import current_scope, log_denied
from .timefilter import (
    TimeWindow,
    WindowTracker,
    default_timezone,
    default_window,
    epoch_delta,
    find_timestamp,
    local_datetime,
    parse_window,
)
from .tooloutput import ToolOutput, _err, _hint, _ok

_MODES = ("top_values", "numeric_stats", "time_series")
_MAX_TOP_N = 100
_MAX_SERIES_BUCKETS = 60
_MAX_SAMPLES_PER_BUCKET = 200_000
_NUM_RE = re.compile(r"^\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)\s*(ms|s|us|µs|μs|ns|%)?\s*$", re.IGNORECASE)
_TIME_UNITS_TO_MS = {"ns": 1e-6, "us": 1e-3, "µs": 1e-3, "μs": 1e-3, "ms": 1.0, "s": 1000.0}
_LEVEL_SPLIT = re.compile(r"[\s,|]+")
_NO_TS_NOTE = "（日志中没有识别到时间戳，已忽略时间窗口，按全文统计）"


def _field_regex(name: str) -> re.Pattern[str]:
    escaped = re.escape(name)
    return re.compile(
        rf"(?<![\w.-]){escaped}\s*[=:]\s*(?:\"([^\"]*)\"|'([^']*)'|([^\s,;\]}})]+))"
    )


def _extract_field(line: str, record: dict[str, Any] | None, field_name: str, fallback_re: re.Pattern[str] | None) -> Any:
    if record is not None:
        val = lookup(record, field_name)
        if val is not None:
            return val
        if "." not in field_name:
            # 容错：有些日志把字段包在 payload / extra / fields 一层里，优先精确键，这里只做直接 lookup
            pass
    if fallback_re is not None:
        match = fallback_re.search(line)
        if match:
            for grp in match.groups():
                if grp is not None:
                    return grp
    return None


def _extract_regex_value(line: str, compiled: re.Pattern[str]) -> str | None:
    match = compiled.search(line)
    if not match:
        return None
    if match.lastindex:
        for grp in match.groups():
            if grp is not None:
                return grp
    return match.group(0)


def _to_text(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        if isinstance(value, float) and not math.isfinite(value):
            return None
        return str(value)
    if isinstance(value, str):
        text = value.strip()
        return text if text else None
    return str(value)


def _parse_number(value: Any) -> tuple[float, str] | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        f = float(value)
        return (f, "") if math.isfinite(f) else None
    text = str(value).strip()
    if not text:
        return None
    match = _NUM_RE.match(text)
    if not match:
        return None
    f = float(match.group(1))
    if not math.isfinite(f):
        return None
    unit = (match.group(2) or "").lower()
    if unit == "μs":
        unit = "µs"
    return f, unit


def _percentile(sorted_vals: list[float], p: float) -> float:
    if not sorted_vals:
        return 0.0
    if len(sorted_vals) == 1:
        return sorted_vals[0]
    pos = (p / 100.0) * (len(sorted_vals) - 1)
    lo = int(math.floor(pos))
    hi = min(len(sorted_vals) - 1, lo + 1)
    frac = pos - lo
    return sorted_vals[lo] + (sorted_vals[hi] - sorted_vals[lo]) * frac


def _fmt_num(value: float, unit: str = "") -> str:
    if abs(value) >= 1000 or value == int(value):
        text = f"{value:,.2f}".rstrip("0").rstrip(".") if abs(value) >= 1000 else f"{int(value)}"
    else:
        text = f"{value:.2f}".rstrip("0").rstrip(".")
    return f"{text}{unit}" if unit else text


@dataclass
class _NumericAgg:
    count: int = 0
    total: float = 0.0
    min_val: float = math.inf
    max_val: float = -math.inf
    min_ref: str = ""
    max_ref: str = ""
    units: Counter[str] = field(default_factory=Counter)
    # 存 (value, unit) 以支持混合时间单位统一换算；样本极多时蓄水池抽样控制内存
    samples: list[tuple[float, str]] = field(default_factory=list)

    def add(self, val: float, unit: str, ref: str, rng: random.Random) -> None:
        self.count += 1
        self.units[unit] += 1
        if len(self.samples) < _MAX_SAMPLES_PER_BUCKET:
            self.samples.append((val, unit))
        else:
            idx = rng.randrange(self.count)
            if idx < _MAX_SAMPLES_PER_BUCKET:
                self.samples[idx] = (val, unit)
        # 追踪原始 min/max 对应行号（若后续发现混合单位会在 finalize 重新基于样本估算）
        if val < self.min_val:
            self.min_val = val
            self.min_ref = ref
        if val > self.max_val:
            self.max_val = val
            self.max_ref = ref
        self.total += val

    def summarize(self) -> dict[str, Any]:
        non_empty_units = {u for u in self.units if u}
        normalize_to_ms = len(non_empty_units) > 1 and non_empty_units <= set(_TIME_UNITS_TO_MS)
        if normalize_to_ms:
            vals = sorted(v * _TIME_UNITS_TO_MS.get(u, 1.0) for v, u in self.samples)
            unit = "ms"
            avg = sum(vals) / len(vals)
            min_v, max_v = vals[0], vals[-1]
        else:
            vals = sorted(v for v, _ in self.samples)
            unit = next(iter(non_empty_units)) if len(non_empty_units) == 1 and not self.units[""] else ""
            avg = self.total / self.count if self.count else 0.0
            min_v, max_v = self.min_val, self.max_val
        return {
            "count": self.count,
            "unit": unit,
            "normalized": normalize_to_ms,
            "sampled": self.count > len(self.samples),
            "min": min_v,
            "avg": avg,
            "p50": _percentile(vals, 50),
            "p95": _percentile(vals, 95),
            "p99": _percentile(vals, 99),
            "max": max_v,
            "min_ref": self.min_ref,
            "max_ref": self.max_ref,
        }


def _resolve_targets(path: str, paths: list[str] | None) -> tuple[list[str], ToolOutput | None]:
    raw: list[str] = []
    if path and str(path).strip():
        raw.append(str(path).strip())
    if paths:
        if isinstance(paths, str):
            raw.append(paths.strip())
        else:
            raw.extend(str(p).strip() for p in paths if str(p).strip())
    if not raw:
        scope = current_scope()
        if scope is not None and scope.logs:
            raw = [str(p) for p in sorted(scope.logs)]
        else:
            return [], _err("请提供日志文件 path 或 paths。")
    deduped = list(dict.fromkeys(raw))
    return deduped, None


def _file_labels(paths: list[str]) -> list[str]:
    names = [Path(p).name or p for p in paths]
    return [p if names.count(n) > 1 else n for p, n in zip(paths, names, strict=True)]


def _parse_levels(level: str) -> tuple[set[str], ToolOutput | None]:
    if not level or not level.strip():
        return set(), None
    allowed: set[str] = set()
    for part in _LEVEL_SPLIT.split(level.strip()):
        if not part:
            continue
        norm = normalize_level(part)
        if not norm:
            return set(), _err(f"无法识别的日志级别 '{part}'（支持 FATAL / ERROR / WARN / INFO / DEBUG / TRACE）。")
        allowed.add(norm)
    return allowed, None


def _compile_optional(pattern: str, regex: bool, ignore_case: bool) -> tuple[re.Pattern[str] | None, str]:
    if not pattern:
        return None, ""
    flags = re.IGNORECASE if ignore_case else 0
    if not regex:
        return re.compile(re.escape(pattern), flags), ""
    try:
        return re.compile(pattern, flags), ""
    except re.error:
        return re.compile(re.escape(pattern), flags), "（过滤正则无效，已按普通文本匹配）"


def _stamp_epoch(stamp: datetime | time) -> tuple[float, bool]:
    if isinstance(stamp, datetime):
        return epoch_delta(stamp) // timedelta(seconds=1), False
    # time-only：映射到当天秒数
    return stamp.hour * 3600 + stamp.minute * 60 + stamp.second + stamp.microsecond / 1e6, True


def _format_bucket_label(epoch: float, width: int, time_only: bool) -> str:
    if time_only:
        sec = int(epoch) % 86400
        h, rem = divmod(sec, 3600)
        m, s = divmod(rem, 60)
        return f"{h:02d}:{m:02d}" if width >= 60 and s == 0 else f"{h:02d}:{m:02d}:{s:02d}"
    tz = default_timezone()
    dt = local_datetime(timedelta(seconds=epoch), tz)
    return dt.replace(tzinfo=None).isoformat(sep=" ", timespec="minutes" if width >= 60 else "seconds")


def aggregate_logs(
    path: str = "",
    mode: str = "top_values",
    field: str = "",
    extract_regex: str = "",
    filter_pattern: str = "",
    filter_regex: bool = True,
    ignore_case: bool = False,
    level: str = "",
    since: str = "",
    until: str = "",
    top_n: int = 20,
    bucket_seconds: int = 60,
    group_by: str = "",
    paths: list[str] | None = None,
) -> ToolOutput:
    """对一份或多份日志做结构化聚合统计（Top-N 分布、数值分位数、时间趋势），避免手工抽样估算出错。

    适合统计类排查问题：
    - 「哪个接口 / 租户 / 状态码 / 上游 IP 报错最多？」→ `mode="top_values"`, `field="path"`（或 `extract_regex`）
    - 「14:00~14:10 耗时 P50 / P95 / P99 是多少？哪个接口最慢？」→ `mode="numeric_stats"`, `field="latency_ms"`, 可选 `group_by="path"`
    - 「每分钟超时 / ERROR 数量怎么变化？」→ `mode="time_series"`, `level="ERROR"` 或 `filter_pattern="timeout"`

    Args:
        path: 单份日志路径；留空且传 `paths` 时统计多份；两者都留空时默认统计当前会话登记的全部日志。
        mode: 统计模式，可选 `top_values`（默认）、`numeric_stats`、`time_series`。
        field: 要提取的字段名，支持 JSON 点路径（如 `request.path`、`latency_ms`）和 logfmt/键值对（如 `status=502`、`cost: 120ms`）。
        extract_regex: 用正则从日志行提取值（优先取第 1 个捕获组，无分组时取整个匹配）；与 `field` 二选一（同时传时优先用正则）。
        filter_pattern: 可选预过滤模式，只统计命中该关键词/正则的行。
        filter_regex: `filter_pattern` 是否按正则解释，默认 True。
        ignore_case: 正则提取与预过滤是否忽略大小写。
        level: 可选日志级别过滤，多个用逗号分隔，如 `"ERROR"`、`"ERROR,FATAL"`。
        since: 可选起始时间（不传则沿用会话默认时间窗口）。
        until: 可选结束时间。
        top_n: `top_values` 或分组 `numeric_stats` 返回前 N 项，默认 20，上限 100。
        bucket_seconds: `time_series` 的时间桶宽度（秒），默认 60；桶数超过 60 时会自动加宽以保持输出精炼。
        group_by: 仅用于 `numeric_stats`，按另一个 JSON/logfmt 字段分组统计各组 P50/P95/P99/Max。
        paths: 可选的多份日志路径列表。
    """
    mode = (mode or "top_values").strip().lower()
    if mode not in _MODES:
        return _err(f"不支持的 mode '{mode}'，可选：{' / '.join(_MODES)}。")

    field = (field or "").strip()
    extract_regex = (extract_regex or "").strip()
    group_by = (group_by or "").strip()
    if mode in ("top_values", "numeric_stats") and not field and not extract_regex:
        return _err(f"mode='{mode}' 需要提供 field（字段名）或 extract_regex（提取正则）。")

    if since or until:
        try:
            window = parse_window(since, until)
        except ValueError as exc:
            return _err(str(exc))
    else:
        window = default_window()

    allowed_levels, err = _parse_levels(level)
    if err:
        return err

    target_paths, err = _resolve_targets(path, paths)
    if err:
        return err

    extract_compiled: re.Pattern[str] | None = None
    if extract_regex:
        try:
            extract_compiled = re.compile(extract_regex, re.IGNORECASE if ignore_case else 0)
        except re.error as exc:
            return _err(f"extract_regex 正则语法错误：{exc}")

    filter_compiled, filter_note = _compile_optional(filter_pattern, filter_regex, ignore_case)
    field_re = _field_regex(field) if field else None
    group_re = _field_regex(group_by) if group_by else None

    top_n = max(1, min(int(top_n or 20), _MAX_TOP_N))
    bucket_seconds = max(1, min(int(bucket_seconds or 60), 86400))

    logs = []
    opened: list[str] = []
    skipped: list[str] = []
    for p in target_paths:
        denied = log_denied(p)
        if denied:
            if len(target_paths) == 1:
                return _err(denied)
            skipped.append(f"{p}（拒绝访问）")
            continue
        try:
            logs.append(open_log(p))
            opened.append(p)
        except FileNotFoundError:
            if len(target_paths) == 1:
                return _err(f"日志文件不存在: {p}")
            skipped.append(f"{p}（不存在）")
        except OSError as exc:
            if len(target_paths) == 1:
                return _err(f"无法打开日志: {exc}")
            skipped.append(f"{p}（{exc}）")
    if not logs:
        return _err("所有日志都无法打开：" + "；".join(skipped))

    labels = _file_labels(opened)
    rng = random.Random(0)
    notes: list[str] = []
    if filter_note:
        notes.append(filter_note)
    if skipped:
        notes.append("（已跳过无法打开的日志：" + "；".join(skipped) + "）")

    scanned_lines = 0
    matched_lines = 0
    extracted_count = 0
    missing_count = 0
    invalid_numeric = 0

    top_counter: Counter[str] = Counter()
    top_first_ref: dict[str, str] = {}

    overall_num = _NumericAgg()
    grouped_num: dict[str, _NumericAgg] = {}

    series_points: list[tuple[float, bool, str]] = []
    need_record = bool(field or group_by or allowed_levels or window or mode == "time_series")

    def run_scan(active_window: TimeWindow) -> bool:
        nonlocal scanned_lines, matched_lines, extracted_count, missing_count, invalid_numeric, overall_num
        scanned_lines = matched_lines = extracted_count = missing_count = invalid_numeric = 0
        top_counter.clear()
        top_first_ref.clear()
        overall_num = _NumericAgg()
        grouped_num.clear()
        series_points.clear()
        any_ts = False

        for log, label in zip(logs, labels, strict=True):
            tracker = WindowTracker(active_window)
            for lineno, line in log.iter_lines(1):
                scanned_lines += 1
                record = line_record(line) if need_record else None
                found_ts = find_timestamp(line, record=record) if (active_window or mode == "time_series") else None
                if found_ts:
                    any_ts = True
                if active_window and not tracker.accept(line, found_ts):
                    if tracker.done:
                        break
                    continue
                if filter_compiled and not filter_compiled.search(line):
                    continue
                if allowed_levels:
                    parsed = level_and_body(line, record=record)
                    if not parsed or parsed[0] not in allowed_levels:
                        continue

                matched_lines += 1
                ref = f"{label}:{lineno}"

                if mode == "time_series":
                    if extract_compiled is not None:
                        if _extract_regex_value(line, extract_compiled) is None:
                            missing_count += 1
                            continue
                    elif field:
                        if _extract_field(line, record, field, field_re) is None:
                            missing_count += 1
                            continue
                    if not found_ts:
                        missing_count += 1
                        continue
                    extracted_count += 1
                    epoch, is_time_only = _stamp_epoch(found_ts[1])
                    series_points.append((epoch, is_time_only, ref))
                    continue

                raw_val = (
                    _extract_regex_value(line, extract_compiled)
                    if extract_compiled is not None
                    else _extract_field(line, record, field, field_re)
                )
                if raw_val is None:
                    missing_count += 1
                    continue

                if mode == "top_values":
                    text = _to_text(raw_val)
                    if text is None:
                        missing_count += 1
                        continue
                    safe_key = clip_line(redact_log(text), 120)
                    extracted_count += 1
                    top_counter[safe_key] += 1
                    top_first_ref.setdefault(safe_key, ref)
                else:
                    parsed_num = _parse_number(raw_val)
                    if parsed_num is None:
                        invalid_numeric += 1
                        continue
                    val, unit = parsed_num
                    extracted_count += 1
                    overall_num.add(val, unit, ref, rng)
                    if group_by:
                        g_raw = _extract_field(line, record, group_by, group_re)
                        g_text = _to_text(g_raw)
                        g_key = clip_line(redact_log(g_text), 80) if g_text is not None else "（空）"
                        agg = grouped_num.get(g_key)
                        if agg is None:
                            agg = grouped_num[g_key] = _NumericAgg()
                        agg.add(val, unit, ref, rng)
        return any_ts

    try:
        saw_ts = run_scan(window)
        if window and not saw_ts:
            notes.append(_NO_TS_NOTE)
            window = TimeWindow()
            saw_ts = run_scan(window)
    except OSError as exc:
        return _err(f"统计读取失败: {exc}")

    scope_desc = labels[0] if len(labels) == 1 else f"{len(labels)} 份日志"
    win_desc = f" · 窗口 {window.describe()}" if window else ""
    filter_bits = []
    if level:
        filter_bits.append(f"级别 {','.join(sorted(allowed_levels))}")
    if filter_pattern:
        filter_bits.append(f"过滤 '{clip_line(filter_pattern, 40)}'")
    filter_desc = f" · {' / '.join(filter_bits)}" if filter_bits else ""
    header = f"--- 日志聚合统计（{mode}）· {scope_desc}{win_desc}{filter_desc} ---"

    if matched_lines == 0:
        return _hint(
            f"{header}\n未匹配到任何日志行（共扫描 {scanned_lines:,} 行）。" + "".join(notes),
            "no_match",
            mode=mode,
            scanned_lines=scanned_lines,
            matched_lines=0,
            extracted=0,
        )

    if extracted_count == 0:
        extra = f"（其中 {invalid_numeric:,} 行不是有效数值）" if invalid_numeric else ""
        if mode == "time_series":
            return _hint(
                f"{header}\n匹配 {matched_lines:,} 行，但未识别到时间戳，无法按时间分桶。" + "".join(notes),
                "no_timestamp",
                mode=mode,
                scanned_lines=scanned_lines,
                matched_lines=matched_lines,
                extracted=0,
            )
        return _hint(
            f"{header}\n匹配 {matched_lines:,} 行，但未能提取到目标值{extra}；请检查 field 或 extract_regex。" + "".join(notes),
            "no_match",
            mode=mode,
            scanned_lines=scanned_lines,
            matched_lines=matched_lines,
            extracted=0,
        )

    lines_out = [header]
    if notes:
        lines_out.append("".join(notes))

    if mode == "top_values":
        unique = len(top_counter)
        lines_out.append(
            f"扫描 {scanned_lines:,} 行 · 命中 {matched_lines:,} 行 · 成功提取 {extracted_count:,} 条"
            f"（去重 {unique:,} 个取值，缺失 {missing_count:,} 行）"
        )
        lines_out.append("")
        shown = top_counter.most_common(top_n)
        for rank, (key, count) in enumerate(shown, start=1):
            pct = (count / extracted_count) * 100.0
            lines_out.append(f"  {rank:>2}. {key}  —  {count:,} ({pct:.1f}%)  [首见 {top_first_ref[key]}]")
        if unique > len(shown):
            lines_out.append(f"... 共 {unique:,} 个不同取值，仅显示前 {len(shown)} 项（可调大 top_n，上限 {_MAX_TOP_N}）。")
        return _ok(
            "\n".join(lines_out),
            mode=mode,
            scanned_lines=scanned_lines,
            matched_lines=matched_lines,
            extracted=extracted_count,
            unique=unique,
            window=window.describe() if window else None,
        )

    if mode == "numeric_stats":
        summary = overall_num.summarize()
        u = summary["unit"]
        norm_note = "（已将混合时间单位统一换算为 ms）" if summary["normalized"] else ""
        sample_note = f"（样本超过 {_MAX_SAMPLES_PER_BUCKET:,} 条，分位数基于蓄水池抽样估算）" if summary["sampled"] else ""
        lines_out.append(
            f"扫描 {scanned_lines:,} 行 · 命中 {matched_lines:,} 行 · 有效数值 {extracted_count:,} 条"
            f"（缺失 {missing_count:,}，非数值 {invalid_numeric:,}）{norm_note}{sample_note}"
        )
        lines_out.append(
            f"总体：count={summary['count']:,}  min={_fmt_num(summary['min'], u)} [{summary['min_ref']}]  "
            f"avg={_fmt_num(summary['avg'], u)}  p50={_fmt_num(summary['p50'], u)}  "
            f"p95={_fmt_num(summary['p95'], u)}  p99={_fmt_num(summary['p99'], u)}  "
            f"max={_fmt_num(summary['max'], u)} [{summary['max_ref']}]"
        )
        if group_by and grouped_num:
            ranked = sorted(
                ((k, agg.summarize()) for k, agg in grouped_num.items()),
                key=lambda item: (-item[1]["p95"], -item[1]["count"], item[0]),
            )
            lines_out.append(f"\n按 {group_by} 分组（按 p95 降序，共 {len(ranked)} 组）：")
            for idx, (gkey, st) in enumerate(ranked[:top_n], start=1):
                gu = st["unit"]
                lines_out.append(
                    f"  {idx:>2}. {gkey}  count={st['count']:,}  avg={_fmt_num(st['avg'], gu)}  "
                    f"p50={_fmt_num(st['p50'], gu)}  p95={_fmt_num(st['p95'], gu)}  "
                    f"p99={_fmt_num(st['p99'], gu)}  max={_fmt_num(st['max'], gu)} [{st['max_ref']}]"
                )
            if len(ranked) > top_n:
                lines_out.append(f"... 共 {len(ranked)} 组，仅显示前 {top_n} 组。")
        return _ok(
            "\n".join(lines_out),
            mode=mode,
            scanned_lines=scanned_lines,
            matched_lines=matched_lines,
            extracted=extracted_count,
            groups=len(grouped_num) if group_by else 1,
            window=window.describe() if window else None,
        )

    # time_series
    time_only = any(flag for _, flag, _ in series_points)
    epochs = [e for e, _, _ in series_points]
    min_e, max_e = min(epochs), max(epochs)
    span = max(0.0, max_e - min_e)
    effective_width = bucket_seconds
    if span > 0 and (span / effective_width) + 1 > _MAX_SERIES_BUCKETS:
        effective_width = max(bucket_seconds, int(math.ceil(span / (_MAX_SERIES_BUCKETS - 1))))

    buckets: dict[int, list[Any]] = {}  # bucket_start_int -> [count, first_ref]
    for epoch, _, ref in series_points:
        key = int(math.floor(epoch / effective_width)) * effective_width
        slot = buckets.get(key)
        if slot is None:
            buckets[key] = [1, ref]
        else:
            slot[0] += 1

    ordered = sorted(buckets.items())
    peak_key, peak_val = max(ordered, key=lambda kv: (kv[1][0], -kv[0]))
    max_count = peak_val[0]
    widen_note = f"（时间跨度较大，自动调整桶宽为 {effective_width}s）" if effective_width != bucket_seconds else ""
    lines_out.append(
        f"扫描 {scanned_lines:,} 行 · 命中 {extracted_count:,} 条 · 桶宽 {effective_width}s · 共 {len(ordered)} 个活跃时段"
        f" · 峰值 {_format_bucket_label(peak_key, effective_width, time_only)}（{max_count:,} 条，首见 {peak_val[1]}）{widen_note}"
    )
    lines_out.append("")
    for bstart, (cnt, first_ref) in ordered:
        bar_len = max(1, round((cnt / max_count) * 20)) if max_count else 0
        label_str = _format_bucket_label(bstart, effective_width, time_only)
        lines_out.append(f"  {label_str}  {cnt:>6,}  {'█' * bar_len:<20}  [首见 {first_ref}]")

    return _ok(
        "\n".join(lines_out),
        mode=mode,
        scanned_lines=scanned_lines,
        matched_lines=matched_lines,
        extracted=extracted_count,
        buckets=len(ordered),
        bucket_seconds=effective_width,
        window=window.describe() if window else None,
    )
