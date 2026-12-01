"""MCP 的终端交互：`log-agent mcp` 子命令、密钥管理与 analyze / chat 启动连接辅助。"""

from __future__ import annotations

import sys
from collections.abc import Sequence

import typer
from rich.table import Table
from rich.text import Text

from .config import ConfigError, load_config, loaded
from .credentials import (
    credentials_path,
    delete_mcp_secret,
    mask_secret,
    read_mcp_secrets,
    set_mcp_secret,
)
from .mcp_client import McpSession, probe_servers
from .mcp_config import McpSettings, load_mcp_settings, select_servers
from .term import console, glyphs

mcp_app = typer.Typer(
    help="管理与测试 MCP 外部数据源（支持 stdio / Streamable HTTP / SSE，多服务同时挂载）。",
    no_args_is_help=True,
)
secrets_app = typer.Typer(
    help="管理 ~/.log-agent/credentials.toml 中的 [mcp_secrets] 密钥（供配置里的 ${VAR} 引用）。",
    no_args_is_help=True,
)
mcp_app.add_typer(secrets_app, name="secrets")


def _fail(message: str, code: int = 2) -> None:
    console.print(Text(f"{glyphs.fail} {message}", style="err"))
    raise typer.Exit(code=code)


def _load_settings() -> McpSettings:
    try:
        cfg = load_config()
    except ConfigError as exc:
        _fail(str(exc))
    for warning in cfg.warnings:
        console.print(Text(f"{glyphs.notice} {warning}", style="warn"))
    return load_mcp_settings(cfg.shared.get("mcp"))


def open_mcp_for_cli(
    requested: Sequence[str] | None,
    *,
    disabled: bool = False,
    session_name: str | None = None,
) -> McpSession | None:
    """供 analyze / chat 调用：按配置和 --mcp / --no-mcp 打开本轮需要的 MCP 连接。"""
    import re

    from .inputs import data_dir

    cfg = loaded()
    raw_mcp = cfg.shared.get("mcp") if cfg.files else None
    settings = load_mcp_settings(raw_mcp)
    try:
        selected = select_servers(settings, requested, disabled=disabled)
    except ConfigError as exc:
        _fail(str(exc))
    if not selected:
        return None
    staging_dir = None
    if session_name:
        safe = re.sub(r"[^A-Za-z0-9._-]+", "_", session_name).strip("_") or "session"
        staging_dir = data_dir() / "mcp-logs" / safe
    names = "、".join(s.name for s in selected)
    with console.status(Text(f"正在连接 MCP 服务（{names}）…", style="muted"), spinner=glyphs.spinner):
        session = McpSession.open(selected, settings=settings, staging_dir=staging_dir)
    for failed in session.failed_servers:
        console.print(Text(f"{glyphs.fail} MCP 服务 '{failed.name}' 连接失败：{failed.error}", style="warn"))
    return session


def _mode_label(read_only: bool, strict_read_only: bool) -> str:
    if not read_only:
        return "读写（已显式关闭只读）"
    return "严格只读" if strict_read_only else "只读"


@mcp_app.command("list")
def mcp_list() -> None:
    """列出所有已配置的 MCP 服务（凭据自动掩码）。"""
    settings = _load_settings()
    if not settings.servers:
        console.print(Text("尚未配置任何 MCP 服务。", style="muted"))
        console.print(
            Text.assemble(
                ("在 ~/.log-agent/config.toml 或项目 .log-agent.toml 中添加 ", "muted"),
                ("[mcp.servers.<名称>]", "accent"),
                (" 即可接入，详见 docs/mcp.md。", "muted"),
            )
        )
        return

    table = Table(
        box=glyphs.box,
        border_style="muted",
        header_style="accent.strong",
        show_edge=False,
        pad_edge=False,
    )
    table.add_column("名称", style="accent", no_wrap=True)
    table.add_column("传输", no_wrap=True)
    table.add_column("状态", no_wrap=True)
    table.add_column("权限", no_wrap=True)
    table.add_column("目标", overflow="fold")
    table.add_column("说明", overflow="fold")

    default_set = set(settings.default_servers) if settings.default_servers is not None else None
    for cfg in settings.servers.values():
        if not cfg.enabled:
            state = Text("已停用", style="muted")
        elif default_set is not None and cfg.name not in default_set:
            state = Text("按需 (--mcp)", style="muted")
        else:
            state = Text("默认启用", style="ok")
        perm_style = "warn" if not cfg.read_only else "muted"
        desc_parts = [cfg.description] if cfg.description else []
        if cfg.allow_tools:
            desc_parts.append(f"allow={','.join(cfg.allow_tools)}")
        if cfg.deny_tools:
            desc_parts.append(f"deny={','.join(cfg.deny_tools)}")
        table.add_row(
            cfg.name,
            cfg.transport,
            state,
            Text(_mode_label(cfg.read_only, cfg.strict_read_only), style=perm_style),
            cfg.display_target() or "-",
            " · ".join(desc_parts) or "-",
        )
    console.print(table)
    console.print(
        Text.assemble(
            ("用 ", "muted"),
            ("log-agent mcp test", "accent"),
            (" 验证连通性，用 ", "muted"),
            ("log-agent mcp tools <名称>", "accent"),
            (" 查看工具清单。", "muted"),
        )
    )


@mcp_app.command("test")
def mcp_test(
    names: list[str] = typer.Argument(None, help="要测试的 MCP 服务名；不传时测试所有默认启用的服务"),
    verbose: bool = typer.Option(False, "--verbose", "-v", help="列出每个服务的放行与拦截工具明细"),
) -> None:
    """连接 MCP 服务并执行握手与工具发现，验证配置和凭据是否可用。"""
    settings = _load_settings()
    try:
        selected = select_servers(settings, names or None)
    except ConfigError as exc:
        _fail(str(exc))
    if not selected:
        console.print(Text("没有可测试的 MCP 服务（检查 enabled 配置，或显式传入服务名）。", style="muted"))
        return

    with console.status(Text(f"正在测试 {len(selected)} 个 MCP 服务…", style="muted"), spinner=glyphs.spinner):
        statuses = probe_servers(selected, settings=settings)

    any_failed = False
    for status in statuses:
        if status.connected:
            info_part = f" · {status.server_info}" if status.server_info else ""
            res_count = len(status.resources) + status.resource_templates_count
            res_part = f" · 资源 {res_count} 个" if res_count else ""
            filtered_part = f"（已拦截 {len(status.filtered_tools)} 个非只读/禁用工具）" if status.filtered_tools else ""
            console.print(
                Text.assemble(
                    (f"{glyphs.ok} {status.name}", "ok"),
                    (f"  [{status.transport}]  {status.latency_s:.2f}s{info_part}  ", "muted"),
                    (f"可用工具 {len(status.tools)} 个", "accent"),
                    (res_part, "muted"),
                    (filtered_part, "muted"),
                )
            )
            if verbose:
                for tool in status.tools:
                    console.print(
                        Text.assemble(
                            ("    + ", "ok"),
                            (tool.exposed_name, "accent"),
                            (f"  ({tool.raw_name} · {tool.reason})", "muted"),
                        )
                    )
                for blocked in status.filtered_tools:
                    console.print(
                        Text.assemble(
                            ("    - ", "warn"),
                            (blocked.raw_name, "muted"),
                            (f"  [{blocked.reason}]", "muted"),
                        )
                    )
        else:
            any_failed = True
            console.print(
                Text.assemble(
                    (f"{glyphs.fail} {status.name}", "err"),
                    (f"  [{status.transport}]  {status.error}", "err"),
                )
            )

    if any_failed:
        raise typer.Exit(code=1)


@mcp_app.command("tools")
def mcp_tools(
    server: str = typer.Argument(..., help="要查看工具清单的 MCP 服务名"),
) -> None:
    """连接指定 MCP 服务并列出全部发现的工具（含代理内名称与放行/拦截状态）。"""
    settings = _load_settings()
    try:
        selected = select_servers(settings, [server])
    except ConfigError as exc:
        _fail(str(exc))

    with console.status(Text(f"正在获取 '{server}' 的工具清单…", style="muted"), spinner=glyphs.spinner):
        statuses = probe_servers(selected, settings=settings)

    status = statuses[0]
    if not status.connected:
        _fail(f"连接 '{server}' 失败：{status.error}", code=1)

    if not status.tools and not status.filtered_tools:
        console.print(Text(f"MCP 服务 '{server}' 未暴露任何工具。", style="muted"))
        return

    table = Table(
        box=glyphs.box,
        border_style="muted",
        header_style="accent.strong",
        show_edge=False,
        pad_edge=False,
    )
    table.add_column("原始工具名", no_wrap=True)
    table.add_column("代理内名称", style="accent", no_wrap=True)
    table.add_column("状态", no_wrap=True)
    table.add_column("说明 / 原因", overflow="fold")

    for tool in status.tools:
        desc = tool.description.splitlines()[0] if tool.description else "-"
        table.add_row(tool.raw_name, tool.exposed_name, Text("放行", style="ok"), f"{desc}（{tool.reason}）")
    for blocked in status.filtered_tools:
        table.add_row(blocked.raw_name, "-", Text("已拦截", style="warn"), blocked.reason)
    console.print(table)


# ---------------------------------------------------------------------------
# mcp secrets
# ---------------------------------------------------------------------------


@secrets_app.command("list")
def secrets_list() -> None:
    """列出已保存在 credentials.toml [mcp_secrets] 中的密钥名与掩码预览。"""
    secrets = read_mcp_secrets()
    if not secrets:
        console.print(Text(f"还没有保存任何 MCP 密钥（存放位置：{credentials_path()}）。", style="muted"))
        return
    table = Table(
        box=glyphs.box,
        border_style="muted",
        header_style="accent.strong",
        show_edge=False,
        pad_edge=False,
    )
    table.add_column("变量名", style="accent", no_wrap=True)
    table.add_column("掩码预览", style="muted", no_wrap=True)
    for name in sorted(secrets):
        table.add_row(name, mask_secret(secrets[name]))
    console.print(table)


@secrets_app.command("set")
def secrets_set(
    name: str = typer.Argument(..., help="密钥变量名，对应配置中的 ${变量名}（如 LOG_API_TOKEN）"),
    value: str = typer.Option(None, "--value", help="直接传入密钥值（不传时交互隐藏输入或从 stdin 读取）"),
) -> None:
    """保存一条 MCP 密钥到 ~/.log-agent/credentials.toml（权限 0600）。"""
    if value is None:
        if sys.stdin.isatty():
            value = typer.prompt(f"请输入 {name} 的值", hide_input=True)
        else:
            value = sys.stdin.read().strip()
    try:
        set_mcp_secret(name, value)
    except ValueError as exc:
        _fail(str(exc))
    console.print(
        Text.assemble(
            (f"{glyphs.ok} 已保存密钥 ", "ok"),
            (name.strip(), "accent"),
            (f" ({mask_secret(value.strip())}) -> {credentials_path()}", "muted"),
        )
    )


@secrets_app.command("rm")
def secrets_rm(
    name: str = typer.Argument(..., help="要删除的密钥变量名"),
) -> None:
    """删除 ~/.log-agent/credentials.toml 中的指定 MCP 密钥。"""
    try:
        removed = delete_mcp_secret(name)
    except ValueError as exc:
        _fail(str(exc))
    if not removed:
        console.print(Text(f"{glyphs.notice} 未找到密钥 {name.strip()}。", style="warn"))
        return
    console.print(Text.assemble((f"{glyphs.ok} 已删除密钥 ", "ok"), (name.strip(), "accent")))
