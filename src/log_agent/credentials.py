"""本机敏感凭据存放：`~/.log-agent/credentials.toml`（API Key 与 MCP 密钥）。

- 和 `config.toml` 分开存放：配置文件常被复制进项目、贴给同事，Key / Token 不能跟着走。
- 文件权限 0600（只有本人可读写）；写入先落临时文件再原子替换，不会留下半截内容。
- 环境变量优先：只有环境变量没设置时，才用文件里保存的凭据补上。
"""

from __future__ import annotations

import contextlib
import json
import os
import re
import tempfile
import tomllib
from pathlib import Path

API_KEY_ENV = "OPENAI_API_KEY"
_FIELD = "openai_api_key"
_MCP_SECTION = "mcp_secrets"
MAX_KEY_LENGTH = 512
MAX_SECRET_LENGTH = 4096
_SECRET_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,127}$")

# 启动时 Key 从哪里来："env" 用户自己设的环境变量；"file" 本文件；None 没有
_source: str | None = None


def credentials_path() -> Path:
    return Path.home() / ".log-agent" / "credentials.toml"


def validate_api_key(key: str) -> str:
    """返回去掉首尾空白的 Key；格式明显不对时抛 ValueError。"""
    key = key.strip()
    if not key:
        raise ValueError("API Key 不能为空")
    if len(key) > MAX_KEY_LENGTH:
        raise ValueError(f"API Key 太长（超过 {MAX_KEY_LENGTH} 个字符）")
    if any(ch.isspace() or not ch.isprintable() or ord(ch) > 0x7E for ch in key):
        raise ValueError("API Key 只能包含可见的 ASCII 字符，不能有空格或换行")
    return key


def validate_secret_name(name: str) -> str:
    """校验 MCP 密钥键名（需与 ${VAR_NAME} 占位符规范一致）。"""
    cleaned = name.strip()
    if not _SECRET_NAME_RE.fullmatch(cleaned):
        raise ValueError("密钥名必须以字母或下划线开头，且只包含字母、数字和下划线（不超过 128 字符）")
    return cleaned


def validate_secret_value(value: str) -> str:
    """校验 MCP 密钥值（允许常见可见字符，禁止换行或控制字符）。"""
    cleaned = value.strip()
    if not cleaned:
        raise ValueError("密钥值不能为空")
    if len(cleaned) > MAX_SECRET_LENGTH:
        raise ValueError(f"密钥值太长（超过 {MAX_SECRET_LENGTH} 个字符）")
    if any(ch in "\r\n\x00" or not ch.isprintable() for ch in cleaned):
        raise ValueError("密钥值不能包含换行或不可见控制字符")
    return cleaned


def mask_secret(value: str) -> str:
    """生成用于终端 / 接口展示的掩码预览，绝不回显完整凭据。"""
    if len(value) <= 6:
        return "****"
    if len(value) <= 10:
        return f"{value[:2]}…{value[-2:]}"
    return f"{value[:3]}…{value[-4:]}"


def _read_raw(path: Path) -> tuple[str | None, dict[str, str]]:
    try:
        data = tomllib.loads(path.read_text(encoding="utf-8"))
    except (OSError, tomllib.TOMLDecodeError):
        return None, {}
    raw_key = data.get(_FIELD)
    api_key = raw_key.strip() or None if isinstance(raw_key, str) else None
    raw_mcp = data.get(_MCP_SECTION)
    secrets: dict[str, str] = {}
    if isinstance(raw_mcp, dict):
        for k, v in raw_mcp.items():
            if isinstance(k, str) and isinstance(v, str) and v.strip():
                secrets[k] = v.strip()
    return api_key, secrets


def _write_credentials(path: Path, api_key: str | None, mcp_secrets: dict[str, str]) -> None:
    if api_key is None and not mcp_secrets:
        with contextlib.suppress(FileNotFoundError):
            path.unlink()
        return
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    lines = [
        "# log-agent 本机凭据（API Key 与 MCP 密钥）。只有本人可读写，不要提交到仓库或发给别人。",
        "# 环境变量已设置时以环境变量为准。",
    ]
    if api_key is not None:
        lines.append(f"{_FIELD} = {json.dumps(api_key)}")
    if mcp_secrets:
        if api_key is not None:
            lines.append("")
        lines.append(f"[{_MCP_SECTION}]")
        for key in sorted(mcp_secrets):
            lines.append(f"{key} = {json.dumps(mcp_secrets[key], ensure_ascii=False)}")
    content = "\n".join(lines) + "\n"
    # mkstemp 创建的文件本身就是 0600，写完再原子替换，避免出现权限过宽的中间状态
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".credentials-", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(content)
        os.replace(tmp, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise
    with contextlib.suppress(OSError):  # Windows 上 chmod 只影响只读位，忽略
        os.chmod(path, 0o600)


def read_api_key(path: Path | None = None) -> str | None:
    api_key, _ = _read_raw(path or credentials_path())
    return api_key


def save_api_key(key: str | None, path: Path | None = None) -> None:
    """保存 API Key；key 为 None 时清除它（若已无其它凭据则删除文件）。"""
    target = path or credentials_path()
    _, mcp_secrets = _read_raw(target)
    validated = validate_api_key(key) if key is not None else None
    _write_credentials(target, validated, mcp_secrets)


def read_mcp_secrets(path: Path | None = None) -> dict[str, str]:
    """读取 `[mcp_secrets]` 键值表（用于解析 MCP 配置中的 `${VAR}`）。"""
    _, mcp_secrets = _read_raw(path or credentials_path())
    return mcp_secrets


def set_mcp_secret(name: str, value: str, path: Path | None = None) -> None:
    """新增或更新一条 MCP 密钥，保留已有的 API Key 与其它密钥。"""
    target = path or credentials_path()
    clean_name = validate_secret_name(name)
    clean_value = validate_secret_value(value)
    api_key, mcp_secrets = _read_raw(target)
    mcp_secrets[clean_name] = clean_value
    _write_credentials(target, api_key, mcp_secrets)


def delete_mcp_secret(name: str, path: Path | None = None) -> bool:
    """删除一条 MCP 密钥，返回是否存在并被删除。"""
    target = path or credentials_path()
    clean_name = validate_secret_name(name)
    api_key, mcp_secrets = _read_raw(target)
    if clean_name not in mcp_secrets:
        return False
    del mcp_secrets[clean_name]
    _write_credentials(target, api_key, mcp_secrets)
    return True


def load_into_environment(path: Path | None = None) -> str | None:
    """环境变量没有 Key 时，用文件里保存的 Key 补上；返回并记录 Key 的来源。"""
    global _source
    if os.environ.get(API_KEY_ENV, "").strip():
        _source = "env"
    else:
        key = read_api_key(path)
        if key:
            os.environ[API_KEY_ENV] = key
            _source = "file"
        else:
            _source = None
    return _source


def key_source() -> str | None:
    return _source
