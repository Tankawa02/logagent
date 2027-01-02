"""配置文件：把每次都要写的模型、接口地址、源码目录等放进 TOML，命令行只写本次变化的部分。

查找顺序（后者覆盖前者）：
1. 用户级 `~/.log-agent/config.toml`
2. 项目级 `.log-agent.toml`：从当前目录逐级向上找，找到最近的一个
3. 环境变量 `LOG_AGENT_CONFIG` 指定的文件（设置后替代项目级查找）

优先级：命令行参数 > 环境变量（LOG_AGENT_MODEL 等）> 配置文件 > 内置默认值。

    model = "openai:qwen-max"
    base_url = "https://llm-gateway.example.com/v1"
    code = ["../sms-service"]      # 相对路径以配置文件所在目录为准
    timeout = 180

    [analyze]                      # 只对某个子命令生效的覆盖项
    verbose = true
"""

from __future__ import annotations

import os
import tomllib
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

PROJECT_FILE = ".log-agent.toml"
COMMANDS = ("analyze", "chat", "watch", "inspect")

# 配置键 -> 对应的 CLI 参数名；值为 None 的键不走命令行参数，改为写入环境变量
_KEYS: dict[str, str | None] = {
    "model": "model",
    "base_url": "base_url",
    "google_base_url": "google_base_url",
    "code": "code",
    "skills": "skills",
    "encoding": "encoding",
    "since": "since",
    "until": "until",
    "baseline": "baseline",
    "timezone": "timezone",
    "no_redact": "no_redact",
    "max_steps": "max_steps",
    "budget": "budget",
    "verbose": "verbose",
    "db": "db",
    "no_save": "no_save",
    "memory": "memory",
    "timeout": None,
    "max_retries": None,
    # 模型分层与结构化输出：经环境变量生效，build_agent 读取（见 agent.py）
    "subagent_model": None,
    # 结构化抽取 / 证据修正用的模型，缺省沿用 subagent_model
    "post_model": None,
    "fallback_models": None,
    "structured": None,
    "evidence_repair": None,
    # 排查经验库（见 experience.py）：是否注入已生效的经验、是否在每轮结束后在线复盘（默认关闭）
    "experience": None,
    "experience_reflection": None,
    # 价格表：[pricing."模型名"] input / output / cache_read / cache_write（美元 / 百万 tokens），见 pricing.py
    "pricing": None,
    # 日志解析相关，不走命令行参数，由 apply_log_settings 生效
    "log_formats": None,
    "app_packages": None,
    # 通用 MCP 客户端配置：[mcp] / [mcp.servers.<name>]，见 mcp_config.py
    "mcp": None,
}
# 这些键有对应的环境变量：环境变量已设置时以环境变量为准
_ENV_OVERRIDES = {
    "model": "LOG_AGENT_MODEL",
    "timezone": "LOG_AGENT_TIMEZONE",
    "encoding": "LOG_AGENT_ENCODING",
    "base_url": "OPENAI_BASE_URL",
    "google_base_url": "GOOGLE_BASE_URL",
    "timeout": "LOG_AGENT_TIMEOUT",
    "max_retries": "LOG_AGENT_MAX_RETRIES",
    "subagent_model": "LOG_AGENT_SUBAGENT_MODEL",
    "post_model": "LOG_AGENT_POST_MODEL",
    "fallback_models": "LOG_AGENT_FALLBACK_MODELS",
    "structured": "LOG_AGENT_STRUCTURED",
    "evidence_repair": "LOG_AGENT_EVIDENCE_REPAIR",
    "experience": "LOG_AGENT_EXPERIENCE",
    "experience_reflection": "LOG_AGENT_EXPERIENCE_REFLECTION",
}
_ENV_ONLY_KEYS = ("timeout", "max_retries", "subagent_model", "post_model", "fallback_models", "structured",
                  "evidence_repair", "experience", "experience_reflection")
_ONLY_FOR = {"db": ("chat", "analyze"), "no_save": ("analyze",)}
_PATH_KEYS = {"code", "skills", "db"}
_PATH_LIST_KEYS = {"code", "skills"}


class ConfigError(Exception):
    pass


@dataclass
class LoadedConfig:
    files: list[Path] = field(default_factory=list)
    shared: dict[str, Any] = field(default_factory=dict)
    per_command: dict[str, dict[str, Any]] = field(default_factory=dict)
    warnings: list[str] = field(default_factory=list)

    def for_command(self, command: str) -> dict[str, Any]:
        merged = {**self.shared, **self.per_command.get(command, {})}
        return {k: v for k, v in merged.items() if command in _ONLY_FOR.get(k, COMMANDS)}


def user_config_path() -> Path:
    return Path.home() / ".log-agent" / "config.toml"


def find_project_config(start: Path | None = None) -> Path | None:
    current = (start or Path.cwd()).resolve()
    for folder in (current, *current.parents):
        candidate = folder / PROJECT_FILE
        if candidate.is_file():
            return candidate
    return None


def _normalize(raw: dict[str, Any], source: Path, section: str, warnings: list[str]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    where = f"{source}" + (f" [{section}]" if section else "")
    for raw_key, value in raw.items():
        key = raw_key.replace("-", "_")
        if key not in _KEYS:
            warnings.append(f"{where}: 忽略不认识的配置项 {raw_key}")
            continue
        if key in _PATH_KEYS:
            value = _resolve_paths(key, value, source.parent, where)
        out[key] = value
    return out


def _resolve_paths(key: str, value: Any, base: Path, where: str) -> Any:
    def resolve(item: Any) -> str:
        if not isinstance(item, str) or not item.strip():
            raise ConfigError(f"{where}: {key} 必须是路径字符串")
        path = Path(os.path.expandvars(item)).expanduser()
        return str(path if path.is_absolute() else (base / path).resolve())

    if key in _PATH_LIST_KEYS:
        items = value if isinstance(value, list) else [value]
        return [resolve(item) for item in items]
    return resolve(value)


def _read(path: Path, config: LoadedConfig) -> None:
    try:
        data = tomllib.loads(path.read_text(encoding="utf-8-sig"))
    except tomllib.TOMLDecodeError as exc:
        raise ConfigError(f"配置文件格式错误 {path}: {exc}") from exc
    except OSError as exc:
        raise ConfigError(f"读取配置文件失败 {path}: {exc}") from exc

    shared = {k: v for k, v in data.items() if not isinstance(v, dict)}
    config.shared.update(_normalize(shared, path, "", config.warnings))
    for name, section in data.items():
        if not isinstance(section, dict):
            continue
        if name == "log_formats":  # 只写了一个 [log_formats] 表（而不是 [[log_formats]] 数组）
            # 和 [[log_formats]] 数组一样按“后读的文件覆盖先读的”处理；追加会让用户级格式排在前面先命中
            config.shared["log_formats"] = [section]
            continue
        if name == "pricing":  # [pricing."模型名"] 价格表：按模型名合并，后读的文件覆盖同名模型
            config.shared["pricing"] = {**config.shared.get("pricing", {}), **section}
            continue
        if name == "mcp":  # [mcp] / [mcp.servers.<name>]：按服务名合并，后读的文件覆盖同名服务
            from .mcp_config import merge_mcp_sections, parse_mcp_section

            parsed_mcp = parse_mcp_section(section, path, config.warnings)
            config.shared["mcp"] = merge_mcp_sections(config.shared.get("mcp"), parsed_mcp)
            continue
        if name not in COMMANDS:
            config.warnings.append(f"{path}: 忽略不认识的配置段 [{name}]")
            continue
        config.per_command.setdefault(name, {}).update(_normalize(section, path, name, config.warnings))
    config.files.append(path)


def load_config(cwd: Path | None = None) -> LoadedConfig:
    config = LoadedConfig()
    user = user_config_path()
    if user.is_file():
        _read(user, config)

    explicit = os.environ.get("LOG_AGENT_CONFIG")
    if explicit:
        path = Path(explicit).expanduser()
        if not path.is_file():
            raise ConfigError(f"LOG_AGENT_CONFIG 指向的文件不存在: {path}")
        _read(path.resolve(), config)
    else:
        project = find_project_config(cwd)
        if project and project.resolve() != user.resolve():
            _read(project, config)
    return config


def apply_log_settings(values: dict[str, Any]) -> None:
    """让配置里的自定义日志格式与业务包前缀生效。

    Raises:
        ConfigError: 自定义格式写错（正则无效、缺少命名分组、sample 对不上等）。
    """
    from .logformat import set_custom_formats
    from .stacktrace import set_app_packages

    try:
        set_custom_formats(values.get("log_formats"))
    except ValueError as exc:
        raise ConfigError(f"自定义日志格式有误：{exc}") from exc
    packages = values.get("app_packages")
    if packages is not None and (not isinstance(packages, list) or not all(isinstance(p, str) for p in packages)):
        raise ConfigError("app_packages 必须是字符串列表，例如 [\"com.acme\", \"app/\"]")
    set_app_packages(packages)


def apply_to_environment(values: dict[str, Any]) -> None:
    """只作用于环境变量的配置项（超时、重试、模型分层、结构化方式），环境变量已设置时不覆盖。"""
    for key in _ENV_ONLY_KEYS:
        if key in values:
            value = values[key]
            if isinstance(value, bool):
                text = "on" if value else "off"
            else:
                text = ",".join(str(v) for v in value) if isinstance(value, list) else str(value)
            os.environ.setdefault(_ENV_OVERRIDES[key], text)


def cli_defaults(values: dict[str, Any]) -> dict[str, Any]:
    """转成 click 的 default_map：只含命令行参数，且跳过已被环境变量覆盖的项。"""
    defaults: dict[str, Any] = {}
    for key, value in values.items():
        param = _KEYS.get(key)
        if param is None:
            continue
        env = _ENV_OVERRIDES.get(key)
        if env and os.environ.get(env):
            continue
        defaults[param] = value
    return defaults


_loaded = LoadedConfig()


def set_loaded(config: LoadedConfig) -> None:
    global _loaded
    _loaded = config


def loaded() -> LoadedConfig:
    return _loaded
