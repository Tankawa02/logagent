"""纯确定性解码与时间戳换算工具（无副作用、不联网、尊重会话时区与脱敏开关）。

解决排查日志时模型最容易心算出错的几类确定性转换：
- `timestamp`：Unix 秒 / 毫秒 / 微秒 / 纳秒时间戳 ↔ UTC 与目标时区 ISO 时间；
- `jwt`：解析 JWT Header 与 Payload JSON，并自动把 `iat` / `exp` / `nbf` 换算成可读时间；
- `base64`：标准 / URL-safe Base64 解码（自动识别 gzip+base64 并安全限长解压）；
- `url`：URL 百分号解码并拆解 Query 参数；
- `unicode`：解码 `\\uXXXX` / `\\UXXXXXXXX` 转义（如日志里的中文 JSON 转义）；
- `hex`：十六进制转整数或 UTF-8 文本；
- `auto`：自动识别上述格式。
"""

from __future__ import annotations

import base64
import binascii
import gzip
import io
import json
import re
from datetime import UTC, datetime
from urllib.parse import parse_qsl, unquote, unquote_plus, urlsplit

from .logfile import detect_encoding
from .redact import redact_log
from .timefilter import default_timezone, parse_timezone
from .tooloutput import ToolOutput, _err, _hint, _ok

_MAX_INPUT_CHARS = 32 * 1024
_MAX_DECODED_BYTES = 256 * 1024
_MAX_OUTPUT_CHARS = 8000
_MODES = ("auto", "timestamp", "jwt", "base64", "url", "unicode", "hex")

_UNIX_RE = re.compile(r"^\s*(\d{9,19})(?:\.(\d{1,9}))?\s*$")
_ISO_RE = re.compile(
    r"^\s*(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:?\d{2})?\s*$"
)
_JWT_RE = re.compile(r"^[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*$")
_B64_RE = re.compile(r"^[A-Za-z0-9+/_-]+=*$")
_URL_ENC_RE = re.compile(r"%[0-9A-Fa-f]{2}")
_UNICODE_ESC_RE = re.compile(r"\\u[0-9A-Fa-f]{4}|\\U[0-9A-Fa-f]{8}")
_HEX_RE = re.compile(r"^(?:0x)?[0-9A-Fa-f]+$")


def _pad_b64(text: str) -> str:
    rem = len(text) % 4
    return text + ("=" * (4 - rem) if rem else "")


def _b64_decode(text: str) -> bytes:
    cleaned = "".join(text.split())
    padded = _pad_b64(cleaned)
    if "-" in padded or "_" in padded:
        return base64.urlsafe_b64decode(padded.encode("ascii"))
    return base64.b64decode(padded.encode("ascii"), validate=True)


def _clip_out(text: str) -> tuple[str, bool]:
    if len(text) <= _MAX_OUTPUT_CHARS:
        return text, False
    return f"{text[:_MAX_OUTPUT_CHARS]}\n…（解码结果共 {len(text):,} 字，已截断）", True


def _decode_timestamp(raw: str, tz_name: str) -> ToolOutput | None:
    tz = parse_timezone(tz_name) if tz_name else default_timezone()
    tz_label = tz_name or str(tz)
    text = raw.strip()

    m_unix = _UNIX_RE.match(text)
    if m_unix:
        whole, frac = m_unix.group(1), m_unix.group(2)
        digits = len(whole)
        if frac:
            scale, precision = 1.0, "秒（带小数）"
            sec = float(text)
        elif digits <= 10:
            scale, precision = 1.0, "秒（Unix s）"
            sec = float(int(whole))
        elif digits <= 13:
            scale, precision = 1e3, "毫秒（Unix ms）"
            sec = int(whole) / scale
        elif digits <= 16:
            scale, precision = 1e6, "微秒（Unix µs）"
            sec = int(whole) / scale
        else:
            scale, precision = 1e9, "纳秒（Unix ns）"
            sec = int(whole) / scale
        try:
            dt_utc = datetime.fromtimestamp(sec, tz=UTC)
        except (OverflowError, OSError, ValueError):
            return None
        if not (1970 <= dt_utc.year <= 2200):
            return None
        dt_local = dt_utc.astimezone(tz)
        out = "\n".join(
            [
                f"格式：时间戳 · {precision}",
                f"UTC：{dt_utc.isoformat(timespec='milliseconds').replace('+00:00', 'Z')}",
                f"{tz_label}：{dt_local.isoformat(timespec='milliseconds')}",
                f"Unix 秒：{int(sec)} · Unix 毫秒：{int(round(sec * 1000))}",
            ]
        )
        return _ok(out, mode="timestamp", precision=precision)

    m_iso = _ISO_RE.match(text)
    if m_iso:
        date_part, time_part, frac_part, zone_part = m_iso.groups()
        micro = int((frac_part or "0")[:6].ljust(6, "0"))
        dt = datetime.strptime(f"{date_part} {time_part}", "%Y-%m-%d %H:%M:%S").replace(microsecond=micro)
        if zone_part:
            src_tz = parse_timezone(zone_part)
            dt = dt.replace(tzinfo=src_tz)
        else:
            dt = dt.replace(tzinfo=tz)
        dt_utc = dt.astimezone(UTC)
        dt_local = dt_utc.astimezone(tz)
        sec = dt_utc.timestamp()
        out = "\n".join(
            [
                "格式：ISO 时间字符串",
                f"UTC：{dt_utc.isoformat(timespec='milliseconds').replace('+00:00', 'Z')}",
                f"{tz_label}：{dt_local.isoformat(timespec='milliseconds')}",
                f"Unix 秒：{int(sec)} · Unix 毫秒：{int(round(sec * 1000))}",
            ]
        )
        return _ok(out, mode="timestamp", precision="iso")
    return None


def _decode_jwt(raw: str, tz_name: str) -> ToolOutput | None:
    text = raw.strip()
    if text.lower().startswith("bearer "):
        text = text[7:].strip()
    if not _JWT_RE.match(text):
        return None
    parts = text.split(".")
    try:
        header = json.loads(_b64_decode(parts[0]).decode("utf-8"))
        payload = json.loads(_b64_decode(parts[1]).decode("utf-8"))
    except (binascii.Error, UnicodeDecodeError, ValueError):
        return None
    if not isinstance(header, dict) or not isinstance(payload, dict):
        return None
    tz = parse_timezone(tz_name) if tz_name else default_timezone()
    tz_label = tz_name or str(tz)
    lines = [
        "格式：JWT（仅解析 Header 与 Payload，未校验签名）",
        "Header:",
        redact_log(json.dumps(header, ensure_ascii=False, indent=2)),
        "Payload:",
        redact_log(json.dumps(payload, ensure_ascii=False, indent=2)),
    ]
    time_notes: list[str] = []
    for key in ("iat", "nbf", "exp"):
        val = payload.get(key)
        if isinstance(val, (int, float)) and not isinstance(val, bool) and 0 < val < 10**11:
            try:
                dt_utc = datetime.fromtimestamp(float(val), tz=UTC)
                dt_local = dt_utc.astimezone(tz)
                time_notes.append(
                    f"  {key} = {int(val)} → {dt_local.isoformat(timespec='seconds')} ({tz_label}) / "
                    f"{dt_utc.isoformat(timespec='seconds').replace('+00:00', 'Z')}"
                )
            except (OverflowError, OSError, ValueError):
                pass
    if time_notes:
        lines.append("时间字段换算：")
        lines.extend(time_notes)
    body, truncated = _clip_out("\n".join(lines))
    return _ok(body, mode="jwt", truncated=truncated)


def _gunzip_limited(data: bytes) -> bytes:
    with gzip.GzipFile(fileobj=io.BytesIO(data), mode="rb") as gz:
        out = gz.read(_MAX_DECODED_BYTES + 1)
    if len(out) > _MAX_DECODED_BYTES:
        raise ValueError(f"gzip 解压后超过上限（{_MAX_DECODED_BYTES // 1024} KB）")
    return out


def _decode_base64(raw: str, *, strict_auto: bool = False) -> ToolOutput | None:
    cleaned = "".join(raw.strip().split())
    if len(cleaned) < 4 or not _B64_RE.match(cleaned):
        return None
    if strict_auto and len(cleaned) < 8:
        return None
    try:
        data = _b64_decode(cleaned)
    except (binascii.Error, ValueError):
        return None
    if not data:
        return None
    if len(data) > _MAX_DECODED_BYTES:
        return _err(f"Base64 解码体积超过上限（{_MAX_DECODED_BYTES // 1024} KB）")

    label = "Base64"
    if data[:2] == b"\x1f\x8b":
        try:
            data = _gunzip_limited(data)
            label = "Base64 + Gzip"
        except (OSError, ValueError) as exc:
            return _err(f"检测到 gzip+base64，但解压失败：{exc}")

    if b"\x00" in data[:4096]:
        if strict_auto:
            return None
        preview = data[:64].hex(" ")
        return _ok(f"格式：{label}（二进制数据，共 {len(data):,} 字节）\n前 64 字节 Hex：{preview}", mode="base64", bytes=len(data))

    enc = detect_encoding(data[:8192])
    text = data.decode(enc, errors="replace")
    if strict_auto:
        printable = sum(1 for ch in text[:500] if ch.isprintable() or ch in "\r\n\t")
        if not text or printable / min(len(text), 500) < 0.85:
            return None
    try:
        parsed = json.loads(text)
        formatted = json.dumps(parsed, ensure_ascii=False, indent=2)
        label += " (JSON)"
    except ValueError:
        formatted = text
    body, truncated = _clip_out(f"格式：{label}（{len(data):,} 字节）\n{redact_log(formatted)}")
    return _ok(body, mode="base64", bytes=len(data), truncated=truncated)


def _decode_url(raw: str) -> ToolOutput:
    text = raw.strip()
    decoded = unquote_plus(text) if ("?" not in text and "&" in text and "=" in text) else unquote(text)
    lines = ["格式：URL 解码", redact_log(decoded)]
    parsed = urlsplit(text)
    query_str = parsed.query if parsed.query else (text if ("=" in text and ("&" in text or "%" in text)) else "")
    if query_str:
        pairs = parse_qsl(query_str, keep_blank_values=True)
        if pairs:
            lines.append("\n参数明细：")
            for k, v in pairs[:50]:
                lines.append(f"  {redact_log(k)} = {redact_log(v)}")
    body, truncated = _clip_out("\n".join(lines))
    return _ok(body, mode="url", truncated=truncated)


def _decode_unicode(raw: str) -> ToolOutput:
    def repl(match: re.Match[str]) -> str:
        token = match.group(0)
        return chr(int(token[2:], 16))

    # 处理 JSON 里的 UTF-16 代理对（如 \uD83D\uDE00）
    text = raw.strip()
    try:
        decoded = json.loads(f'"{text}"') if '"' not in text and "\n" not in text else _UNICODE_ESC_RE.sub(repl, text)
    except ValueError:
        decoded = _UNICODE_ESC_RE.sub(repl, text)
    body, truncated = _clip_out(f"格式：Unicode 转义解码\n{redact_log(decoded)}")
    return _ok(body, mode="unicode", truncated=truncated)


def _decode_hex(raw: str) -> ToolOutput | None:
    text = raw.strip()
    compact = re.sub(r"[\s:_-]+", "", text)
    had_prefix = compact.lower().startswith("0x")
    digits = compact[2:] if had_prefix else compact
    if not digits or not _HEX_RE.match(digits):
        return None
    lines = [f"格式：Hex（{len(digits)} 位十六进制）"]
    if len(digits) <= 32:
        lines.append(f"十进制整数：{int(digits, 16)}")
    if len(digits) % 2 == 0 and len(digits) <= _MAX_DECODED_BYTES * 2:
        data = bytes.fromhex(digits)
        if b"\x00" not in data[:4096]:
            decoded = data.decode(detect_encoding(data[:4096]), errors="replace")
            lines.append(f"文本：{redact_log(decoded)}")
        else:
            lines.append(f"字节长度：{len(data)} 字节（含非文本字节）")
    body, truncated = _clip_out("\n".join(lines))
    return _ok(body, mode="hex", truncated=truncated)


def decode_value(value: str, mode: str = "auto", timezone: str = "") -> ToolOutput:
    """对日志里的时间戳或编码字符串做确定性换算 / 解码，避免手工心算出错。

    支持模式（`mode`）：
    - `auto`（默认）：自动识别 JWT、Unix/ISO 时间戳、URL 编码、Unicode 转义（`\\uXXXX`）或 Base64（含 gzip+base64）。
    - `timestamp`：Unix 秒/毫秒/微秒/纳秒时间戳或 ISO 时间，转换为 UTC 和目标时区（默认会话时区）。
    - `jwt`：解析 JWT Header 与 Payload JSON，并自动换算 `iat`/`exp`/`nbf`。
    - `base64`：Base64 / Base64URL 解码（若内容为 gzip 会自动安全解压）。
    - `url`：URL 百分号解码并展开 Query 参数。
    - `unicode`：解码 `\\uXXXX` / `\\UXXXXXXXX` 转义。
    - `hex`：十六进制转十进制整数或文本。

    Args:
        value: 要换算或解码的原始字符串（如 `1764501900123`、`eyJhbGci...`、`%E6%94%AF%E4%BB%98`）。
        mode: 解码模式，默认 `auto`。
        timezone: 目标时区（如 `Asia/Shanghai`、`+08:00`、`UTC`），留空则沿用当前会话时区。
    """
    if not isinstance(value, str) or not value.strip():
        return _err("value 不能为空。")
    if len(value) > _MAX_INPUT_CHARS:
        return _err(f"输入过长（上限 {_MAX_INPUT_CHARS // 1024} KB）。")
    mode = (mode or "auto").strip().lower()
    if mode not in _MODES:
        return _err(f"不支持的 mode '{mode}'，可选：{' / '.join(_MODES)}。")
    timezone = (timezone or "").strip()
    if timezone:
        try:
            parse_timezone(timezone)
        except ValueError as exc:
            return _err(str(exc))

    if mode == "timestamp":
        res = _decode_timestamp(value, timezone)
        return res or _err(f"无法按时间戳解析：{value.strip()[:80]}")
    if mode == "jwt":
        res = _decode_jwt(value, timezone)
        return res or _err("无法按 JWT 解析（需为三段 Base64URL 编码的 JSON 头部与载荷）。")
    if mode == "base64":
        res = _decode_base64(value, strict_auto=False)
        return res or _err("无法按 Base64 解码，请检查输入字符与长度。")
    if mode == "url":
        return _decode_url(value)
    if mode == "unicode":
        return _decode_unicode(value)
    if mode == "hex":
        res = _decode_hex(value)
        return res or _err("无法按十六进制解析。")

    # auto 模式按明确特征依次尝试
    for fn in (
        lambda: _decode_jwt(value, timezone),
        lambda: _decode_timestamp(value, timezone),
    ):
        res = fn()
        if res is not None:
            return res
    if _URL_ENC_RE.search(value):
        return _decode_url(value)
    if _UNICODE_ESC_RE.search(value):
        return _decode_unicode(value)
    res = _decode_base64(value, strict_auto=True)
    if res is not None:
        return res
    if value.strip().lower().startswith("0x"):
        res = _decode_hex(value)
        if res is not None:
            return res
    return _hint(
        "未能自动识别该值的编码格式；如需强制转换，请指定 mode（timestamp / jwt / base64 / url / unicode / hex）。",
        "unrecognized",
    )
