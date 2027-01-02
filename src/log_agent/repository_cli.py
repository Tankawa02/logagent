"""在终端复用、更新或清理与 Web 共用的源码快照。"""

from __future__ import annotations

import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

import typer
from rich.text import Text

from . import repository_cache as cache
from .repositories import RepositoryError, remote_branches
from .term import console

repo_app = typer.Typer(help="管理已下载的源码仓库和版本快照。", no_args_is_help=True)
_db = typer.Option(None, "--db", help="额外检查这个会话库的引用")


@contextmanager
def _errors() -> Iterator[None]:
    try:
        yield
    except (RepositoryError, OSError, sqlite3.Error) as exc:
        console.print(Text(str(exc), style="err"))
        raise typer.Exit(code=2) from exc


@repo_app.command("list")
def list_repositories(db: Path = _db) -> None:
    """列出所有本地快照。目录名是快照 ID，完整路径可传给 -c。"""
    with _errors():
        items = cache.list_snapshots(db)
    if not items:
        console.print("还没有已下载的仓库。")
    for item in items:
        ref = item.ref or item.branch or ("默认分支" if item.host else "未知分支")
        status = "当前" if item.current else "历史"
        project = f"{item.host}/{item.project}" if item.host else item.project
        console.print(Text(f"{project} · {ref} · {status} · {item.method} · {item.version} · "
                           f"{item.size / 1024**2:.2f} MB · {item.sessions} 项引用"))
        console.print(Text(f"  ID  {item.id}\n  -c  {item.path}", style="muted"))


@repo_app.command("branches")
def branches(snapshot: str) -> None:
    """查询远程分支（最多 500 条）。"""
    with _errors():
        names = remote_branches(cache.origin(snapshot))
    console.print(Text("\n".join(names) or "没有找到可选分支"))


def _sync(snapshot: str, ref: str | None, url: str | None = None) -> None:
    with _errors():
        result = cache.sync_snapshot(snapshot, ref, url=url)
    state = "已是当前版本" if result.path.name == snapshot and ref is None else "已获取快照"
    method = "Git" if result.method == "git" else "ZIP，无提交历史"
    console.print(Text(f"{state}（{method}）\n{result.path}"))


@repo_app.command("update")
def update(snapshot: str, url: str | None = typer.Option(None, "--url", help="为缺少地址的旧快照补充原仓库地址")) -> None:
    """获取原分支或标签的最新版本。"""
    _sync(snapshot, None, url)


@repo_app.command("switch")
def switch(snapshot: str, ref: str = typer.Argument("", help="分支或标签名，省略时切回默认分支")) -> None:
    """切换到指定分支或标签，保留原来的快照。"""
    _sync(snapshot, ref)


@repo_app.command("clean")
def clean(
    snapshot: str | None = typer.Argument(None),
    old: bool = typer.Option(False, "--old", help="清理闲置历史版本"),
    force: bool = typer.Option(False, "--force", "-f", help="强制清理已被项目或历史会话引用的单个快照"),
    yes: bool = typer.Option(False, "--yes", "-y", help="跳过确认"),
    db: Path = _db,
) -> None:
    """清理一个快照或使用 --old 批量清理。加 --force 可强制清理已引用单个快照。"""
    if bool(snapshot) == old:
        raise typer.BadParameter("请指定一个快照 ID 或使用 --old")
    if old and force:
        raise typer.BadParameter("--old 批量清理不支持 --force")
    with _errors():
        items = cache.list_snapshots(db)
        if old:
            selected = [item for item in items if not item.current and not item.sessions]
        else:
            selected = [item for item in items if item.id == snapshot]
        if snapshot and not selected:
            raise RepositoryError("未找到快照，请先用 log-agent repo list 查看 ID")
        if not selected:
            console.print("没有可清理的历史版本。")
            return
        if not force and any(item.sessions for item in selected):
            raise RepositoryError("项目、会话或历史报告仍在使用所选快照，不能清理（如确认要删除单个快照，可加 --force）")
        for item in selected:
            console.print(Text(item.path))
        if not yes:
            prompt = (
                f"确认强制删除已被项目或历史会话引用的快照（共 {len(selected)} 个）？历史报告文字会保留，项目中的该目录和旧源码引用将失效。"
                if force and any(item.sessions for item in selected)
                else f"确认永久删除上面 {len(selected)} 个本地快照？"
            )
            typer.confirm(prompt, default=False, abort=True)
        size = cache.clean_snapshots([item.id for item in selected], db, old_only=old, force=force)
        console.print(f"已清理 {len(selected)} 个快照，共 {size / 1024**2:.2f} MB。")
