"""项目来源的命令行管理，与 Web 共用会话数据库。"""

from pathlib import Path

import typer
from rich.table import Table
from rich.text import Text

from .cli_context import _skill_sources, resolve_code
from .config import ConfigError, load_config
from .inputs import resolve_log_inputs
from .projects import project_store
from .term import console

project_app = typer.Typer(help="管理可复用的源码与日志来源。", no_args_is_help=True)
_db = typer.Option(None, "--db", help="会话数据库文件路径")


@project_app.command("list")
def list_projects(db: Path = _db) -> None:
    """列出项目和来源。"""
    with project_store(db) as store:
        items = store.list()
    table = Table("项目", "源码目录", "日志来源")
    for p in items:
        table.add_row(Text(p["name"]), Text("\n".join(p["code"])), Text("\n".join(p["logs"] + p["mcp"] + p["log_skills"])))
    console.print(table)


@project_app.command("save")
def save_project(
    name: str,
    code: list[str] = typer.Option(None, "--code", "-c"),
    log: list[str] = typer.Option(None, "--log", "-l"),
    mcp: list[str] = typer.Option(None, "--mcp", help="已配置的 MCP 服务名，可重复传入"),
    log_skill: list[str] = typer.Option(None, "--log-skill", help="可用的日志技能名，可重复传入"),
    replace: bool = typer.Option(False, "--replace", help="替换同名项目的全部来源"),
    db: Path = _db,
) -> None:
    """保存源码目录、远程仓库或日志来源。更新时不会修改原有会话。"""
    from .log_skills import discover, select
    from .mcp_config import load_mcp_settings, parse_mcp_flag, select_servers

    try:
        if "-" in (log or []):
            raise ValueError("项目不能保存标准输入。")
        servers = parse_mcp_flag(mcp)
        if servers:
            settings = load_mcp_settings(load_config().shared.get("mcp"))
            servers = [s.name for s in select_servers(settings, servers)]
        skills = [s.name for s in select(discover(_skill_sources(None)), log_skill)] if log_skill else []
        logs = resolve_log_inputs(log) if log else []
        dirs = [resolve_code(c) for c in (code or [])]
        with project_store(db) as store:
            key = store.get(name, by_name=True)["id"] if replace else None
            item = store.save(name, dirs, logs, servers, skills, project_id=key)
        console.print(Text(f"已保存项目 {item['name']}"))
    except (ConfigError, ValueError) as exc:
        raise typer.BadParameter(str(exc)) from exc


@project_app.command("rm")
def remove_project(name: str, db: Path = _db) -> None:
    """移除项目，保留会话、仓库和文件。"""
    try:
        with project_store(db) as store:
            store.delete(store.get(name, by_name=True)["id"])
        console.print(Text(f"已移除项目 {name}，历史会话和文件保持不变。"))
    except ValueError as exc:
        raise typer.BadParameter(str(exc)) from exc
