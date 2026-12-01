"""MCP 服务配置解析、合并、占位符展开与安全掩码。

配置段放在 `~/.log-agent/config.toml` 或项目级 `.log-agent.toml`：

    [mcp]
    default_timeout = 30.0
    connect_timeout = 15.0
    max_output_chars = 24000

    [mcp.servers.logs]
    transport = "stdio"
    command = "uvx"
    args = ["your-log-mcp"]
    env = { API_TOKEN = "${LOG_API_TOKEN}" }
    read_only = true

    [mcp.servers.metrics]
    transport = "http"
    url = "https://mcp.example.com/mcp"
    headers = { Authorization = "Bearer ${METRICS_TOKEN}" }
"""

from __future__ import annotations

import os
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from .config import ConfigError
from .credentials import mask_secret, read_mcp_secrets

Transport = Literal["stdio", "http", "sse"]

DEFAULT_TIMEOUT = 30.0
DEFAULT_CONNECT_TIMEOUT = 15.0
DEFAULT_MAX_OUTPUT_CHARS = 24_000
MIN_OUTPUT_CHARS = 500
MAX_OUTPUT_CHARS_CAP = 500_000

_SERVER_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
_PLACEHOLDER_RE = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}")
_SENSITIVE_KEY_RE = re.compile(r"(?:token|secret|pass|pwd|key|auth|cred|cookie|session|bearer)", re.IGNORECASE)

_TRANSPORT_ALIASES: dict[str, Transport] = {
    "stdio": "stdio",
    "http": "http",
    "streamable_http": "http",
    "streamable-http": "http",
    "streamablehttp": "http",
    "sse": "sse",
}

_TOP_KEYS = frozenset({"default_timeout", "connect_timeout", "max_output_chars", "default_servers", "servers"})
_SERVER_KEYS = frozenset({
    "transport",
    "command",
    "args",
    "cwd",
    "env",
    "url",
    "headers",
    "enabled",
    "read_only",
    "strict_read_only",
    "allow_tools",
    "deny_tools",
    "timeout",
    "connect_timeout",
    "max_output_chars",
    "description",
    "source",
})


@dataclass(frozen=True)
class McpServerConfig:
    name: str
    transport: Transport
    command: str | None = None
    args: tuple[str, ...] = ()
    cwd: str | None = None
    env: dict[str, str] = field(default_factory=dict)
    url: str | None = None
    headers: dict[str, str] = field(default_factory=dict)
    enabled: bool = True
    read_only: bool = True
    strict_read_only: bool = False
    allow_tools: tuple[str, ...] = ()
    deny_tools: tuple[str, ...] = ()
    timeout: float | None = None
    connect_timeout: float | None = None
    max_output_chars: int | None = None
    description: str = ""
    source: str = ""

    def effective_timeout(self, default: float = DEFAULT_TIMEOUT) -> float:
        return self.timeout if self.timeout is not None else default

    def effective_connect_timeout(self, default: float = DEFAULT_CONNECT_TIMEOUT) -> float:
        return self.connect_timeout if self.connect_timeout is not None else default

    def effective_max_output_chars(self, default: int = DEFAULT_MAX_OUTPUT_CHARS) -> int:
        return self.max_output_chars if self.max_output_chars is not None else default

    def display_target(self) -> str:
        if self.transport == "stdio":
            parts = [self.command or "", *self.args]
            return " ".join(p for p in parts if p)
        return redact_url(self.url or "")


@dataclass(frozen=True)
class McpSettings:
    default_timeout: float = DEFAULT_TIMEOUT
    connect_timeout: float = DEFAULT_CONNECT_TIMEOUT
    max_output_chars: int = DEFAULT_MAX_OUTPUT_CHARS
    default_servers: tuple[str, ...] | None = None
    servers: dict[str, McpServerConfig] = field(default_factory=dict)


def _positive_float(value: Any, where: str, key: str, *, cap: float = 3600.0) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ConfigError(f"{where}: {key} 必须是正数")
    num = float(value)
    if num <= 0 or num > cap:
        raise ConfigError(f"{where}: {key} 必须在 (0, {cap:g}] 秒范围内")
    return num


def _int_range(value: Any, where: str, key: str, lo: int, hi: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise ConfigError(f"{where}: {key} 必须是整数")
    if value < lo or value > hi:
        raise ConfigError(f"{where}: {key} 必须在 [{lo}, {hi}] 范围内")
    return value


def _str_list(value: Any, where: str, key: str) -> list[str]:
    if not isinstance(value, list) or not all(isinstance(v, str) and v.strip() for v in value):
        raise ConfigError(f"{where}: {key} 必须是非空字符串列表")
    return [v.strip() for v in value]


def _str_map(value: Any, where: str, key: str) -> dict[str, str]:
    if not isinstance(value, dict) or not all(isinstance(k, str) and isinstance(v, str) for k, v in value.items()):
        raise ConfigError(f"{where}: {key} 必须是字符串键值对（table）")
    return {k: v for k, v in value.items()}


def _bool(value: Any, where: str, key: str) -> bool:
    if not isinstance(value, bool):
        raise ConfigError(f"{where}: {key} 必须是布尔值 true / false")
    return value


def validate_server_name(name: str, where: str = "mcp") -> str:
    cleaned = name.strip()
    if not _SERVER_NAME_RE.fullmatch(cleaned) or "__" in cleaned:
        raise ConfigError(
            f"{where}: MCP 服务名 '{name}' 不合法（只允许字母、数字、单下划线、连字符，不能包含 '__'，最多 64 字符）"
        )
    return cleaned


def _parse_server(name: str, raw: Any, source: Path, warnings: list[str]) -> dict[str, Any]:
    where = f"{source} [mcp.servers.{name}]"
    clean_name = validate_server_name(name, where)
    if not isinstance(raw, dict):
        raise ConfigError(f"{where}: 服务配置必须是 TOML table")

    normalized: dict[str, Any] = {}
    for raw_key, value in raw.items():
        key = raw_key.replace("-", "_")
        if key not in _SERVER_KEYS:
            warnings.append(f"{where}: 忽略不认识的配置项 {raw_key}")
            continue
        normalized[key] = value

    raw_transport = normalized.get("transport")
    if raw_transport is None:
        if "command" in normalized:
            transport: Transport = "stdio"
        elif "url" in normalized:
            transport = "http"
        else:
            raise ConfigError(f"{where}: 缺少 transport，且无法根据 command / url 自动推断")
    else:
        if not isinstance(raw_transport, str):
            raise ConfigError(f"{where}: transport 必须是字符串（stdio / http / sse）")
        mapped = _TRANSPORT_ALIASES.get(raw_transport.strip().lower())
        if mapped is None:
            raise ConfigError(f"{where}: 不支持的 transport '{raw_transport}'，请使用 stdio、http 或 sse")
        transport = mapped

    out: dict[str, Any] = {"name": clean_name, "transport": transport, "source": str(source)}

    if transport == "stdio":
        command = normalized.get("command")
        if not isinstance(command, str) or not command.strip():
            raise ConfigError(f"{where}: stdio 传输必须指定非空的 command")
        out["command"] = command.strip()
        if "args" in normalized:
            if not isinstance(normalized["args"], list) or not all(isinstance(a, str) for a in normalized["args"]):
                raise ConfigError(f"{where}: args 必须是字符串列表")
            out["args"] = list(normalized["args"])
        if "cwd" in normalized:
            cwd = normalized["cwd"]
            if not isinstance(cwd, str) or not cwd.strip():
                raise ConfigError(f"{where}: cwd 必须是非空路径字符串")
            expanded = Path(os.path.expandvars(cwd.strip())).expanduser()
            out["cwd"] = str(expanded if expanded.is_absolute() else (source.parent / expanded).resolve())
        if "env" in normalized:
            out["env"] = _str_map(normalized["env"], where, "env")
    else:
        url = normalized.get("url")
        if not isinstance(url, str) or not url.strip():
            raise ConfigError(f"{where}: {transport} 传输必须指定非空的 url")
        cleaned_url = url.strip()
        scheme = urlsplit(cleaned_url).scheme.lower()
        if scheme not in {"http", "https"}:
            raise ConfigError(f"{where}: url 必须以 http:// 或 https:// 开头")
        out["url"] = cleaned_url
        if "headers" in normalized:
            out["headers"] = _str_map(normalized["headers"], where, "headers")

    for flag in ("enabled", "read_only", "strict_read_only"):
        if flag in normalized:
            out[flag] = _bool(normalized[flag], where, flag)
    for lst in ("allow_tools", "deny_tools"):
        if lst in normalized:
            out[lst] = _str_list(normalized[lst], where, lst)
    for num_key in ("timeout", "connect_timeout"):
        if num_key in normalized:
            out[num_key] = _positive_float(normalized[num_key], where, num_key)
    if "max_output_chars" in normalized:
        out["max_output_chars"] = _int_range(
            normalized["max_output_chars"], where, "max_output_chars", MIN_OUTPUT_CHARS, MAX_OUTPUT_CHARS_CAP
        )
    if "description" in normalized:
        desc = normalized["description"]
        if not isinstance(desc, str):
            raise ConfigError(f"{where}: description 必须是字符串")
        out["description"] = desc.strip()
    return out


def parse_mcp_section(raw: dict[str, Any], source: Path, warnings: list[str]) -> dict[str, Any]:
    """解析单个配置文件中的 `[mcp]` 段，返回标准化后的字典供合并。"""
    where = f"{source} [mcp]"
    out: dict[str, Any] = {}
    for raw_key, value in raw.items():
        key = raw_key.replace("-", "_")
        if key not in _TOP_KEYS:
            warnings.append(f"{where}: 忽略不认识的配置项 {raw_key}")
            continue
        if key == "default_timeout":
            out[key] = _positive_float(value, where, raw_key)
        elif key == "connect_timeout":
            out[key] = _positive_float(value, where, raw_key)
        elif key == "max_output_chars":
            out[key] = _int_range(value, where, raw_key, MIN_OUTPUT_CHARS, MAX_OUTPUT_CHARS_CAP)
        elif key == "default_servers":
            out[key] = _str_list(value, where, raw_key)
        elif key == "servers":
            if not isinstance(value, dict):
                raise ConfigError(f"{where}: servers 必须是 TOML table（如 [mcp.servers.logs]）")
            parsed_servers: dict[str, dict[str, Any]] = {}
            for srv_name, srv_body in value.items():
                parsed = _parse_server(srv_name, srv_body, source, warnings)
                parsed_servers[parsed["name"]] = parsed
            out["servers"] = parsed_servers
    return out


def merge_mcp_sections(base: dict[str, Any] | None, override: dict[str, Any]) -> dict[str, Any]:
    """合并用户级与项目级 `[mcp]` 配置：按 server 名合并，同名时后者覆盖前者。"""
    merged = dict(base or {})
    merged_servers = dict(merged.get("servers") or {})
    for key, value in override.items():
        if key == "servers":
            merged_servers.update(value)
        else:
            merged[key] = value
    if merged_servers:
        merged["servers"] = merged_servers
    return merged


def load_mcp_settings(raw: dict[str, Any] | None) -> McpSettings:
    """将合并后的 `config.shared["mcp"]` 字典构造成类型安全的 `McpSettings`。"""
    if not raw:
        return McpSettings()
    servers: dict[str, McpServerConfig] = {}
    for name, item in (raw.get("servers") or {}).items():
        if isinstance(item, McpServerConfig):
            servers[name] = item
            continue
        servers[name] = McpServerConfig(
            name=item["name"],
            transport=item["transport"],
            command=item.get("command"),
            args=tuple(item.get("args") or ()),
            cwd=item.get("cwd"),
            env=dict(item.get("env") or {}),
            url=item.get("url"),
            headers=dict(item.get("headers") or {}),
            enabled=bool(item.get("enabled", True)),
            read_only=bool(item.get("read_only", True)),
            strict_read_only=bool(item.get("strict_read_only", False)),
            allow_tools=tuple(item.get("allow_tools") or ()),
            deny_tools=tuple(item.get("deny_tools") or ()),
            timeout=item.get("timeout"),
            connect_timeout=item.get("connect_timeout"),
            max_output_chars=item.get("max_output_chars"),
            description=str(item.get("description") or ""),
            source=str(item.get("source") or ""),
        )
    raw_defaults = raw.get("default_servers")
    default_servers = tuple(raw_defaults) if raw_defaults is not None else None
    return McpSettings(
        default_timeout=float(raw.get("default_timeout", DEFAULT_TIMEOUT)),
        connect_timeout=float(raw.get("connect_timeout", DEFAULT_CONNECT_TIMEOUT)),
        max_output_chars=int(raw.get("max_output_chars", DEFAULT_MAX_OUTPUT_CHARS)),
        default_servers=default_servers,
        servers=servers,
    )


def parse_mcp_flag(values: Sequence[str] | None) -> list[str]:
    """解析 `--mcp` 参数（支持重复传参及逗号分隔，去重保序）。"""
    if not values:
        return []
    out: list[str] = []
    for raw in values:
        for part in str(raw).split(","):
            name = part.strip()
            if name and name not in out:
                out.append(name)
    return out


def select_servers(
    settings: McpSettings,
    requested: Sequence[str] | None = None,
    *,
    disabled: bool = False,
) -> list[McpServerConfig]:
    """根据 `--no-mcp`、`--mcp` 和配置默认值选出本轮需要连接的 MCP 服务列表。"""
    if disabled:
        return []
    names = parse_mcp_flag(requested)
    if names:
        if len(names) == 1 and names[0].lower() == "none":
            return []
        known = sorted(settings.servers)
        selected: list[McpServerConfig] = []
        for name in names:
            cfg = settings.servers.get(name)
            if cfg is None:
                avail = "、".join(known) if known else "（尚未配置任何 MCP 服务）"
                raise ConfigError(f"未找到名为 '{name}' 的 MCP 服务。已配置：{avail}")
            selected.append(cfg)
        return selected

    if settings.default_servers is not None:
        selected = []
        known = sorted(settings.servers)
        for name in settings.default_servers:
            cfg = settings.servers.get(name)
            if cfg is None:
                avail = "、".join(known) if known else "（无）"
                raise ConfigError(f"[mcp].default_servers 引用了不存在的服务 '{name}'。已配置：{avail}")
            if cfg.enabled:
                selected.append(cfg)
        return selected

    return [cfg for cfg in settings.servers.values() if cfg.enabled]


def expand_placeholders(text: str, *, secrets: Mapping[str, str] | None = None) -> tuple[str, list[str]]:
    """展开字符串中的 `${VAR}` 占位符，返回 `(展开后文本, 缺失的变量名列表)`。

    解析优先级：环境变量 > `~/.log-agent/credentials.toml` 的 `[mcp_secrets]`。
    """
    missing: list[str] = []
    secret_map = secrets if secrets is not None else read_mcp_secrets()

    def replace(match: re.Match[str]) -> str:
        var = match.group(1)
        env_val = os.environ.get(var)
        if env_val:
            return env_val
        file_val = secret_map.get(var)
        if file_val:
            return file_val
        if var not in missing:
            missing.append(var)
        return match.group(0)

    return _PLACEHOLDER_RE.sub(replace, text), missing


def redact_url(url: str) -> str:
    """对 URL 中的 userinfo 与敏感 query 参数做脱敏，用于安全展示。"""
    try:
        parts = urlsplit(url)
    except ValueError:
        return url
    netloc = parts.netloc
    if "@" in netloc:
        _, host = netloc.rsplit("@", 1)
        netloc = f"***@{host}"
    query = parts.query
    if query:
        redacted_pairs = [
            (k, "****" if _SENSITIVE_KEY_RE.search(k) else v)
            for k, v in parse_qsl(query, keep_blank_values=True)
        ]
        query = urlencode(redacted_pairs)
    return urlunsplit((parts.scheme, netloc, parts.path, query, parts.fragment))


def _mask_value(key: str, value: str, *, always: bool = False) -> str:
    if _PLACEHOLDER_RE.search(value):
        return value
    if always or _SENSITIVE_KEY_RE.search(key):
        return mask_secret(value)
    return value


def mask_mcp_config(raw: dict[str, Any]) -> dict[str, Any]:
    """返回脱敏后的 MCP 配置视图（供 `log-agent config` 展示，绝不输出明文凭据）。"""
    out = dict(raw)
    servers = raw.get("servers")
    if isinstance(servers, dict):
        masked_servers: dict[str, Any] = {}
        for name, item in servers.items():
            if not isinstance(item, dict):
                continue
            entry = {k: v for k, v in item.items() if k != "source"}
            if isinstance(entry.get("url"), str):
                entry["url"] = redact_url(entry["url"])
            if isinstance(entry.get("headers"), dict):
                entry["headers"] = {
                    k: _mask_value(k, str(v), always=True) for k, v in entry["headers"].items()
                }
            if isinstance(entry.get("env"), dict):
                entry["env"] = {
                    k: _mask_value(k, str(v), always=False) for k, v in entry["env"].items()
                }
            masked_servers[name] = entry
        out["servers"] = masked_servers
    return out
