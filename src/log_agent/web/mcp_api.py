"""Web 界面 MCP 配置、密钥管理与连通性测试接口（仅本人可访问）。

写入边界与 `web/settings.py` 一致：
- MCP 服务与默认设置写入用户级 `~/.log-agent/config.toml` 的 `[mcp]` / `[mcp.servers.<name>]` 段，
  保留原有注释与其它配置段，改写前后做 `tomllib.loads` 精确一致性校验，原子落盘。
- 项目级 `.log-agent.toml` 中的 MCP 服务在页面上只读展示，并标出与用户级的覆盖关系。
- 敏感密钥写入 `~/.log-agent/credentials.toml` 的 `[mcp_secrets]`（0600 权限）；所有 GET / 响应
  仅返回掩码预览，绝不回传明文凭据。
"""

from __future__ import annotations

import json
import os
import re
import tomllib
from collections.abc import Callable
from pathlib import Path
from typing import Any

from fastapi import Depends, FastAPI, HTTPException
from pydantic import BaseModel, Field

from .. import credentials, redact
from ..config import ConfigError, LoadedConfig, _read, find_project_config, load_config, set_loaded, user_config_path
from ..mcp_client import McpServerStatus, probe_servers
from ..mcp_config import (
    _PLACEHOLDER_RE,
    _SENSITIVE_KEY_RE,
    McpServerConfig,
    McpSettings,
    load_mcp_settings,
    parse_mcp_section,
    redact_url,
    validate_server_name,
)
from . import settings as web_settings

_TABLE_HEADER_RE = re.compile(r"^\s*\[\[?([^\]\n]+?)\]\]?\s*(?:#.*)?$")
_BARE_KEY_RE = re.compile(r"^[A-Za-z0-9_-]+$")


# ---------------------------------------------------------------------------
# TOML 安全序列化与改写（仅修改 [mcp] / [mcp.*] 段，完整保留其余内容）
# ---------------------------------------------------------------------------


def _toml_key(key: str) -> str:
    return key if _BARE_KEY_RE.fullmatch(key) else json.dumps(key, ensure_ascii=False)


def _toml_val(value: Any) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, (int, float)):
        return repr(value)
    if isinstance(value, list):
        return "[" + ", ".join(_toml_val(v) for v in value) + "]"
    if isinstance(value, dict):
        pairs = [f"{_toml_key(str(k))} = {_toml_val(v)}" for k, v in value.items()]
        return "{ " + ", ".join(pairs) + " }" if pairs else "{}"
    return json.dumps(str(value), ensure_ascii=False)


def _is_mcp_header(line: str) -> bool:
    match = _TABLE_HEADER_RE.match(line)
    if not match:
        return False
    inner = match.group(1).strip()
    first = inner.split(".", 1)[0].strip().strip('"').strip("'")
    return first == "mcp"


def _render_mcp_toml(mcp_dict: dict[str, Any]) -> list[str]:
    if not mcp_dict:
        return []
    blocks: list[str] = []
    top_keys = [k for k in ("default_timeout", "connect_timeout", "max_output_chars", "default_servers") if k in mcp_dict]
    extra_top = [k for k in mcp_dict if k not in (*top_keys, "servers")]
    if top_keys or extra_top:
        lines = ["[mcp]"]
        for key in (*top_keys, *extra_top):
            lines.append(f"{_toml_key(key)} = {_toml_val(mcp_dict[key])}")
        blocks.append("\n".join(lines))

    servers = mcp_dict.get("servers")
    if isinstance(servers, dict):
        field_order = (
            "transport", "enabled", "command", "args", "cwd", "env",
            "url", "headers", "read_only", "strict_read_only",
            "allow_tools", "deny_tools", "timeout", "connect_timeout",
            "max_output_chars", "description",
        )
        for name, body in servers.items():
            if not isinstance(body, dict):
                continue
            lines = [f"[mcp.servers.{_toml_key(name)}]"]
            ordered = [k for k in field_order if k in body] + [k for k in body if k not in field_order]
            for key in ordered:
                lines.append(f"{_toml_key(key)} = {_toml_val(body[key])}")
            blocks.append("\n".join(lines))

    return ("\n\n".join(blocks)).splitlines() if blocks else []


def update_user_mcp_toml(text: str, next_mcp: dict[str, Any] | None) -> str:
    """用 `next_mcp` 替换用户配置文件里的 `[mcp]` 及 `[mcp.*]` 段，其余内容和注释原样保留。"""
    try:
        before = tomllib.loads(text)
    except tomllib.TOMLDecodeError as exc:
        raise ConfigError(f"用户级配置文件格式错误，请先手动修正：{exc}") from exc

    lines = text.splitlines()
    kept: list[str] = []
    in_mcp = False
    found_mcp_header = False
    for line in lines:
        if _TABLE_HEADER_RE.match(line):
            in_mcp = _is_mcp_header(line)
            if in_mcp:
                found_mcp_header = True
                continue
        if not in_mcp:
            kept.append(line)

    if "mcp" in before and not found_mcp_header:
        raise ConfigError("无法安全改写行内 mcp = { ... } 配置，请手动改为 [mcp] 配置段后重试")

    while kept and not kept[-1].strip():
        kept.pop()

    # 规范化空 dict
    cleaned_mcp = dict(next_mcp or {})
    if isinstance(cleaned_mcp.get("servers"), dict) and not cleaned_mcp["servers"]:
        cleaned_mcp.pop("servers", None)

    rendered = _render_mcp_toml(cleaned_mcp)
    out_lines = list(kept)
    if not out_lines and rendered:
        out_lines.append("# log-agent 用户级配置。Web 设置页会管理这里的配置，其余内容保持原样。")
    if out_lines and rendered:
        out_lines.append("")
    out_lines.extend(rendered)
    result = "\n".join(out_lines).rstrip("\n")
    result = result + "\n" if result else ""

    expected = {k: v for k, v in before.items() if k != "mcp"}
    if cleaned_mcp:
        expected["mcp"] = cleaned_mcp
    try:
        after = tomllib.loads(result)
    except tomllib.TOMLDecodeError as exc:
        raise ConfigError("未能安全地改写用户级配置文件中的 MCP 配置，请手动编辑") from exc
    if after != expected:
        raise ConfigError("未能安全地改写用户级配置文件中的 MCP 配置（结构较复杂），请手动编辑")
    return result


def _read_user_raw_mcp(path: Path) -> dict[str, Any]:
    if not path.is_file():
        return {}
    try:
        data = tomllib.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, tomllib.TOMLDecodeError) as exc:
        raise ConfigError(f"读取用户级配置文件失败 {path}: {exc}") from exc
    raw = data.get("mcp")
    return dict(raw) if isinstance(raw, dict) else {}


def _write_user_raw_mcp(next_mcp: dict[str, Any] | None) -> Path:
    from .manage import _atomic_write

    path = user_config_path()
    old = path.read_text(encoding="utf-8-sig") if path.is_file() else ""
    new = update_user_mcp_toml(old, next_mcp)
    if new != old:
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        _atomic_write(path, new)
    return path


# ---------------------------------------------------------------------------
# 分层视图与掩码
# ---------------------------------------------------------------------------


def _other_config_path(cwd: Path | None) -> Path | None:
    explicit = os.environ.get("LOG_AGENT_CONFIG")
    if explicit:
        path = Path(explicit).expanduser()
        return path.resolve() if path.is_file() else None
    project = find_project_config(cwd)
    user = user_config_path()
    if project and (not user.exists() or project.resolve() != user.resolve()):
        return project
    return None


def _layer(path: Path | None) -> LoadedConfig:
    loaded = LoadedConfig()
    if path and path.is_file():
        _read(path, loaded)
    return loaded


def _list_secrets() -> list[dict[str, Any]]:
    stored = credentials.read_mcp_secrets()
    return [
        {
            "name": name,
            "masked": credentials.mask_secret(value),
            "overridden_by_env": bool(os.environ.get(name, "").strip()),
        }
        for name, value in sorted(stored.items())
    ]


def _mask_map(items: dict[str, str], *, mask_all_literals: bool) -> tuple[dict[str, str], dict[str, str]]:
    """把含字面量凭据的键值拆成 `(安全值字典, 掩码预览字典)`，保留 `${VAR}` 占位符原文。"""
    safe: dict[str, str] = {}
    masked: dict[str, str] = {}
    for k, v in items.items():
        if _PLACEHOLDER_RE.search(v):
            safe[k] = v
        elif mask_all_literals or _SENSITIVE_KEY_RE.search(k):
            safe[k] = ""
            masked[k] = credentials.mask_secret(v)
        else:
            safe[k] = v
    return safe, masked


def _serialize_server(
    cfg: McpServerConfig,
    *,
    source: str,
    overridden_by_project: bool,
    default_active: bool,
    raw_cwd: str | None = None,
) -> dict[str, Any]:
    safe_env, masked_env = _mask_map(cfg.env, mask_all_literals=False)
    safe_headers, masked_headers = _mask_map(cfg.headers, mask_all_literals=True)
    redacted_url = redact_url(cfg.url) if cfg.url else None
    url_redacted = bool(cfg.url and redacted_url != cfg.url)
    return {
        "name": cfg.name,
        "transport": cfg.transport,
        "enabled": cfg.enabled,
        "read_only": cfg.read_only,
        "strict_read_only": cfg.strict_read_only,
        "command": cfg.command,
        "args": list(cfg.args),
        "cwd": raw_cwd if raw_cwd is not None else cfg.cwd,
        "env": safe_env,
        "masked_env": masked_env,
        "url": redacted_url,
        "url_redacted": url_redacted,
        "headers": safe_headers,
        "masked_headers": masked_headers,
        "allow_tools": list(cfg.allow_tools),
        "deny_tools": list(cfg.deny_tools),
        "timeout": cfg.timeout,
        "connect_timeout": cfg.connect_timeout,
        "max_output_chars": cfg.max_output_chars,
        "description": cfg.description,
        "target_preview": cfg.display_target(),
        "source": source,
        "editable": source != "project",
        "overridden_by_project": overridden_by_project,
        "default_active": default_active,
    }


def _default_active_names(settings: McpSettings) -> set[str]:
    if settings.default_servers is not None:
        return {name for name in settings.default_servers if name in settings.servers and settings.servers[name].enabled}
    return {name for name, cfg in settings.servers.items() if cfg.enabled}


def describe_mcp(cwd: Path | None = None) -> dict[str, Any]:
    """返回完整 MCP 配置视图（合并后的服务列表、用户默认参数、脱敏密钥清单）。"""
    user_path = user_config_path()
    other_path = _other_config_path(cwd)
    user_layer = _layer(user_path)
    other_layer = _layer(other_path)
    merged_cfg = load_config(cwd)

    user_settings = load_mcp_settings(user_layer.shared.get("mcp"))
    other_settings = load_mcp_settings(other_layer.shared.get("mcp"))
    merged_settings = load_mcp_settings(merged_cfg.shared.get("mcp"))
    active_names = _default_active_names(merged_settings)

    # 保留用户级配置里的原始相对 cwd 字符串，便于编辑框里回显
    raw_user_servers = _read_user_raw_mcp(user_path).get("servers")
    raw_user_servers = raw_user_servers if isinstance(raw_user_servers, dict) else {}

    servers: list[dict[str, Any]] = []
    for name, cfg in merged_settings.servers.items():
        in_user = name in user_settings.servers
        in_project = name in other_settings.servers
        if in_project and in_user:
            source = "user_overridden"
        elif in_project:
            source = "project"
        else:
            source = "user"
        raw_item = raw_user_servers.get(name) if in_user and not in_project else None
        raw_cwd = raw_item.get("cwd") if isinstance(raw_item, dict) and isinstance(raw_item.get("cwd"), str) else None
        servers.append(
            _serialize_server(
                cfg,
                source=source,
                overridden_by_project=in_user and in_project,
                default_active=name in active_names,
                raw_cwd=raw_cwd,
            )
        )

    raw_user_mcp = _read_user_raw_mcp(user_path)
    return {
        "config_path": str(user_path),
        "credentials_path": str(credentials.credentials_path()),
        "project_config": str(other_path) if other_path else None,
        "defaults": {
            "default_timeout": merged_settings.default_timeout,
            "connect_timeout": merged_settings.connect_timeout,
            "max_output_chars": merged_settings.max_output_chars,
            "default_servers": list(merged_settings.default_servers) if merged_settings.default_servers is not None else None,
            "user_default_timeout": raw_user_mcp.get("default_timeout"),
            "user_connect_timeout": raw_user_mcp.get("connect_timeout"),
            "user_max_output_chars": raw_user_mcp.get("max_output_chars"),
        },
        "servers": servers,
        "secrets": _list_secrets(),
    }


# ---------------------------------------------------------------------------
# 请求校验与构造
# ---------------------------------------------------------------------------


class McpServerPayload(BaseModel):
    transport: str = "stdio"
    enabled: bool = True
    read_only: bool = True
    strict_read_only: bool = False
    command: str | None = None
    args: list[str] = Field(default_factory=list)
    cwd: str | None = None
    env: dict[str, str] = Field(default_factory=dict)
    url: str | None = None
    headers: dict[str, str] = Field(default_factory=dict)
    allow_tools: list[str] = Field(default_factory=list)
    deny_tools: list[str] = Field(default_factory=list)
    timeout: float | None = None
    connect_timeout: float | None = None
    max_output_chars: int | None = None
    description: str = ""
    # 前端在编辑已保存服务时，对未修改的掩码字面量键值传入键名列表，由服务端保留原值
    preserve_env: list[str] = Field(default_factory=list)
    preserve_headers: list[str] = Field(default_factory=list)
    preserve_url: bool = False


class McpDefaultsPayload(BaseModel):
    default_timeout: float | None = None
    connect_timeout: float | None = None
    max_output_chars: int | None = None


class McpTestPayload(BaseModel):
    name: str | None = None
    server_name: str | None = None
    server: McpServerPayload | None = None


class McpSecretPayload(BaseModel):
    value: str = Field(min_length=1, max_length=credentials.MAX_SECRET_LENGTH + 64)


def _merge_preserved(
    submitted: dict[str, str],
    preserve_keys: list[str],
    existing: dict[str, str],
) -> dict[str, str]:
    out: dict[str, str] = {}
    preserve = set(preserve_keys)
    for raw_k, raw_v in submitted.items():
        key = raw_k.strip()
        if not key:
            continue
        if not raw_v and key in preserve and key in existing:
            out[key] = existing[key]
        else:
            out[key] = raw_v
    return out


def _payload_to_raw_server(
    name: str,
    body: McpServerPayload,
    *,
    existing_raw: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """将表单输入校验并转换成可写入 TOML 的标准 dict（复用 mcp_config 校验规则）。"""
    clean_name = validate_server_name(name, "mcp")
    existing = existing_raw if isinstance(existing_raw, dict) else {}
    raw: dict[str, Any] = {"transport": body.transport.strip()}

    if raw["transport"].lower() == "stdio":
        if body.command is not None and body.command.strip():
            raw["command"] = body.command.strip()
        args = [a for a in body.args if a != ""]
        if args:
            raw["args"] = args
        if body.cwd is not None and body.cwd.strip():
            raw["cwd"] = body.cwd.strip()
        existing_env = existing.get("env") if isinstance(existing.get("env"), dict) else {}
        env = _merge_preserved(body.env, body.preserve_env, existing_env)
        if env:
            raw["env"] = env
    else:
        if body.preserve_url and isinstance(existing.get("url"), str) and existing["url"].strip():
            raw["url"] = existing["url"].strip()
        elif body.url is not None and body.url.strip():
            raw["url"] = body.url.strip()
        existing_headers = existing.get("headers") if isinstance(existing.get("headers"), dict) else {}
        headers = _merge_preserved(body.headers, body.preserve_headers, existing_headers)
        if headers:
            raw["headers"] = headers

    if not body.enabled:
        raw["enabled"] = False
    if not body.read_only:
        raw["read_only"] = False
    if body.strict_read_only:
        raw["strict_read_only"] = True
    allow = [a.strip() for a in body.allow_tools if a and a.strip()]
    deny = [d.strip() for d in body.deny_tools if d and d.strip()]
    if allow:
        raw["allow_tools"] = allow
    if deny:
        raw["deny_tools"] = deny
    if body.timeout is not None:
        raw["timeout"] = body.timeout
    if body.connect_timeout is not None:
        raw["connect_timeout"] = body.connect_timeout
    if body.max_output_chars is not None:
        raw["max_output_chars"] = body.max_output_chars
    if body.description.strip():
        raw["description"] = body.description.strip()

    # 借用 mcp_config.parse_mcp_section 做完整合法性校验（传输、URL scheme、超时范围等）
    warnings: list[str] = []
    parse_mcp_section({"servers": {clean_name: raw}}, user_config_path(), warnings)
    return raw


def _status_to_test_response(status: McpServerStatus) -> dict[str, Any]:
    return {
        "ok": status.connected,
        "name": status.name,
        "transport": status.transport,
        "target": status.target,
        "latency_s": round(status.latency_s, 3),
        "server_info": status.server_info,
        "error": redact.redact_log(status.error, enabled=True) if status.error else "",
        "tools": [
            {
                "exposed_name": t.exposed_name,
                "raw_name": t.raw_name,
                "description": t.description,
                "reason": t.reason,
            }
            for t in status.tools
        ],
        "filtered_tools": [
            {
                "raw_name": b.raw_name,
                "reason": b.reason,
                "description": b.description,
            }
            for b in status.filtered_tools
        ],
        "resources_count": len(status.resources),
        "resource_templates_count": status.resource_templates_count,
        "resources": [
            {
                "uri": r.uri,
                "name": r.name,
                "description": r.description,
                "mime_type": r.mime_type,
            }
            for r in status.resources[:50]
        ],
    }


# ---------------------------------------------------------------------------
# FastAPI 路由注册
# ---------------------------------------------------------------------------


def register(app: FastAPI, *, require_owner: Callable[..., None], config: Any) -> None:
    def _cwd() -> Path | None:
        return config.settings.cwd if config.settings is not None else None

    @app.get("/api/mcp", dependencies=[Depends(require_owner)])
    def get_mcp() -> dict[str, Any]:
        try:
            return describe_mcp(_cwd())
        except ConfigError as exc:
            raise HTTPException(400, str(exc)) from exc

    @app.put("/api/mcp/defaults", dependencies=[Depends(require_owner)])
    def put_mcp_defaults(body: McpDefaultsPayload) -> dict[str, Any]:
        with web_settings._lock:
            try:
                user_path = user_config_path()
                raw_mcp = _read_user_raw_mcp(user_path)
                for key in ("default_timeout", "connect_timeout", "max_output_chars"):
                    val = getattr(body, key)
                    if val is None:
                        raw_mcp.pop(key, None)
                    else:
                        raw_mcp[key] = val
                warnings: list[str] = []
                if raw_mcp:
                    parse_mcp_section(raw_mcp, user_path, warnings)
                _write_user_raw_mcp(raw_mcp)
                set_loaded(load_config(_cwd()))
                return describe_mcp(_cwd())
            except ConfigError as exc:
                raise HTTPException(400, str(exc)) from exc
            except OSError as exc:
                raise HTTPException(500, f"写入配置失败：{exc.strerror or exc}") from exc

    @app.put("/api/mcp/servers/{name}", dependencies=[Depends(require_owner)])
    def put_mcp_server(name: str, body: McpServerPayload) -> dict[str, Any]:
        with web_settings._lock:
            try:
                clean_name = validate_server_name(name, "mcp")
                user_path = user_config_path()
                raw_mcp = _read_user_raw_mcp(user_path)
                raw_servers = dict(raw_mcp.get("servers") or {}) if isinstance(raw_mcp.get("servers"), dict) else {}
                existing = raw_servers.get(clean_name)
                raw_servers[clean_name] = _payload_to_raw_server(clean_name, body, existing_raw=existing)
                raw_mcp["servers"] = raw_servers
                _write_user_raw_mcp(raw_mcp)
                set_loaded(load_config(_cwd()))
                return describe_mcp(_cwd())
            except ConfigError as exc:
                raise HTTPException(400, str(exc)) from exc
            except OSError as exc:
                raise HTTPException(500, f"写入配置失败：{exc.strerror or exc}") from exc

    @app.delete("/api/mcp/servers/{name}", dependencies=[Depends(require_owner)])
    def delete_mcp_server(name: str) -> dict[str, Any]:
        with web_settings._lock:
            try:
                clean_name = validate_server_name(name, "mcp")
                user_path = user_config_path()
                raw_mcp = _read_user_raw_mcp(user_path)
                raw_servers = dict(raw_mcp.get("servers") or {}) if isinstance(raw_mcp.get("servers"), dict) else {}
                if clean_name not in raw_servers:
                    raise HTTPException(404, f"用户级配置中未找到 MCP 服务 '{clean_name}'")
                del raw_servers[clean_name]
                if raw_servers:
                    raw_mcp["servers"] = raw_servers
                else:
                    raw_mcp.pop("servers", None)
                _write_user_raw_mcp(raw_mcp)
                set_loaded(load_config(_cwd()))
                return describe_mcp(_cwd())
            except ConfigError as exc:
                raise HTTPException(400, str(exc)) from exc
            except OSError as exc:
                raise HTTPException(500, f"写入配置失败：{exc.strerror or exc}") from exc

    @app.post("/api/mcp/test", dependencies=[Depends(require_owner)])
    def test_mcp_server(body: McpTestPayload) -> dict[str, Any]:
        try:
            merged_cfg = load_config(_cwd())
            mcp_settings = load_mcp_settings(merged_cfg.shared.get("mcp"))
        except ConfigError as exc:
            raise HTTPException(400, str(exc)) from exc

        if body.server is not None:
            test_name = (body.server_name or body.name or "draft").strip() or "draft"
            existing_raw = None
            if body.name:
                raw_servers = _read_user_raw_mcp(user_config_path()).get("servers")
                if isinstance(raw_servers, dict):
                    existing_raw = raw_servers.get(body.name)
            try:
                raw_srv = _payload_to_raw_server(test_name, body.server, existing_raw=existing_raw)
                parsed = parse_mcp_section({"servers": {test_name: raw_srv}}, user_config_path(), [])
                cfg_obj = load_mcp_settings(parsed).servers[test_name]
            except ConfigError as exc:
                raise HTTPException(400, str(exc)) from exc
        elif body.name:
            cfg_obj = mcp_settings.servers.get(body.name.strip())
            if cfg_obj is None:
                raise HTTPException(404, f"未找到名为 '{body.name}' 的 MCP 服务")
        else:
            raise HTTPException(400, "请指定要测试的 MCP 服务名或提供草稿配置")

        statuses = probe_servers([cfg_obj], settings=mcp_settings)
        return _status_to_test_response(statuses[0])

    @app.put("/api/mcp/secrets/{name}", dependencies=[Depends(require_owner)])
    def put_mcp_secret(name: str, body: McpSecretPayload) -> dict[str, Any]:
        with web_settings._lock:
            try:
                credentials.set_mcp_secret(name, body.value)
            except ValueError as exc:
                raise HTTPException(400, str(exc)) from exc
            except OSError as exc:
                raise HTTPException(500, f"保存密钥失败：{exc.strerror or exc}") from exc
            return {"secrets": _list_secrets()}

    @app.delete("/api/mcp/secrets/{name}", dependencies=[Depends(require_owner)])
    def delete_mcp_secret(name: str) -> dict[str, Any]:
        with web_settings._lock:
            try:
                deleted = credentials.delete_mcp_secret(name)
            except ValueError as exc:
                raise HTTPException(400, str(exc)) from exc
            except OSError as exc:
                raise HTTPException(500, f"删除密钥失败：{exc.strerror or exc}") from exc
            return {"deleted": deleted, "secrets": _list_secrets()}
