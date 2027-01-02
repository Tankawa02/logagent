"""仓库缓存管理。只管理平铺在专用缓存根下的快照，版本切换不会改写任何会话。"""

from __future__ import annotations

import configparser
import json
import os
import re
import shutil
import sqlite3
import stat
import time
import uuid
from collections import defaultdict
from collections.abc import Iterator
from contextlib import ExitStack, closing, contextmanager
from dataclasses import dataclass, field
from functools import cache
from pathlib import Path

from .db import db_filename
from .repositories import ImportedRepository, Repository, RepositoryError, import_repository, parse_repository
from .sessions import default_db_path

_NAME = re.compile(r"([A-Za-z0-9_.-]{1,60})-([0-9a-f]{12})-(git|zip)-([0-9a-f]{12})")
_INDEX = ".index.sqlite3"


class CacheConflict(RepositoryError):
    """版本正被使用，或用户操作时列表已经变化。"""


@dataclass
class Snapshot:
    id: str
    key: str
    path: str
    project: str
    host: str
    method: str
    version: str
    ref: str | None
    branch: str
    updated_at: float
    size: int
    sessions: int = 0
    current: bool = False
    active: bool = False
    session_titles: list[str] = field(default_factory=list)


def _linked(path: Path) -> bool:
    # Windows 目录联接同样不能作为可删除的快照。
    return path.is_symlink() or (os.name == "nt" and path.exists() and
                                bool(path.lstat().st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT))


def cache_root(root: Path | None = None) -> Path:
    path = (root or Path.home() / ".log-agent" / "repositories").expanduser()
    if _linked(path):
        raise RepositoryError("仓库缓存目录不能是符号链接或目录联接")
    return path.resolve()


@contextmanager
def _index(root: Path, *, write: bool = False) -> Iterator[sqlite3.Connection]:
    """短事务串行化发布与清理。远程请求放在事务外，元数据不进入模型可读的源码目录。"""
    path = root / _INDEX
    if _linked(path):
        raise RepositoryError("仓库索引不能是符号链接")
    if write:
        db = sqlite3.connect(path)
    elif path.exists():
        db = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)
    else:
        db = sqlite3.connect(":memory:")
    with closing(db), db:
        if write:
            db.execute("BEGIN IMMEDIATE")
        db.execute("CREATE TABLE IF NOT EXISTS snapshots "
                   "(name TEXT PRIMARY KEY, url TEXT, branch TEXT, updated REAL, size INTEGER)")
        db.execute("CREATE TABLE IF NOT EXISTS session_dbs (path TEXT PRIMARY KEY)")
        yield db


def _size(directory: Path) -> int:
    total = 0
    for parent, dirs, files in os.walk(directory):
        dirs[:] = [d for d in dirs if not _linked(Path(parent) / d)]
        for name in files:
            total += (Path(parent) / name).lstat().st_size
    return total


def publish(root: Path, source: Path, repo: Repository, method: str, digest: str) -> Path:
    target = root / repo.snapshot_name(method, digest)
    size = _size(source)
    url = repo.source_url
    # 多个分支可能指向同一提交。共用目录时以这次克隆得到的分支为准。
    branch = _branch(source) if method == "git" else ""
    with _index(root, write=True) as db:
        if _linked(target) or (target.exists() and not target.is_dir()):
            raise RepositoryError("快照路径已被其他文件占用")
        if not target.exists():
            source.rename(target)
        db.execute("INSERT OR REPLACE INTO snapshots VALUES (?, ?, ?, ?, ?)", (target.name, url, branch, time.time(), size))
    return target


def _git_file(path: Path, name: str) -> str:
    git = path / ".git"
    file = git / name
    if _linked(git) or _linked(file) or not file.is_file():
        return ""
    with file.open("rb") as stream:
        return stream.read(65536).decode("utf-8", "replace")


def _branch(path: Path) -> str:
    head = _git_file(path, "HEAD").strip()
    return head.removeprefix("ref: refs/heads/") if head.startswith("ref: refs/heads/") else ""


def _origin(path: Path, method: str, version: str, url: str, branch: str) -> Repository | None:
    """兼容没有索引的旧 Git 快照。绝不直接把仓库配置中的地址传给 git。"""
    try:
        if not url and method == "git":
            config = configparser.ConfigParser(interpolation=None)
            config.read_string(_git_file(path, "config"))
            url = config.get('remote "origin"', "url") + (f"#{branch}" if branch else "")
        if url:
            repo = parse_repository(url)
            if repo.snapshot_name(method, version) == path.name:
                return repo
    except (RepositoryError, configparser.Error):
        pass
    return None


def _snapshots(root: Path, db: sqlite3.Connection) -> list[tuple[Snapshot, Repository | None]]:
    saved = {name: values for name, *values in db.execute("SELECT name, url, branch, updated, size, rowid FROM snapshots")}
    order = {}
    results = []
    for path in root.iterdir():
        match = _NAME.fullmatch(path.name)
        if not match or _linked(path) or not path.is_dir():
            continue
        name, key, method, version = match.groups()
        if path.name in saved:
            url, branch, stamp, size, order[path.name] = saved[path.name]
        else:
            url, stamp, size = "", path.stat().st_mtime, _size(path)
            branch = _branch(path) if method == "git" else ""
        repo = _origin(path, method, version, url, branch)
        ref = repo.ref if repo else None
        if repo and repo.pull_request:
            ref = f"PR #{repo.pull_request}"
        item = Snapshot(
            id=path.name, key=key, path=str(path), project=repo.project if repo else name,
            host=repo.host if repo else "", method=method, version=version, ref=ref,
            branch=branch, updated_at=stamp, size=size,
        )
        results.append((item, repo))
    # 时钟精度不够时，两次拉取可能同一时间，按最后写入的版本排序。
    results.sort(key=lambda pair: (pair[0].updated_at, order.get(pair[0].id, 0)), reverse=True)
    seen = set()
    for item, _ in results:
        item.current = item.key not in seen
        seen.add(item.key)
    return results


@contextmanager
def guard_session_sources(conn: sqlite3.Connection, code: list[str], logs: list[str]) -> Iterator[None]:
    """在写入会话前锁住快照，直到引用提交。与其他进程的清理共用同一把写锁。"""
    paths = [Path(p) for p in (*code, *logs) if "repositories" in str(p).lower()]
    if not paths:
        yield
        return
    root = cache_root()
    snapshots = set()
    for path in paths:
        source = path.expanduser().resolve()
        if source.is_relative_to(root) and source != root:
            name = source.relative_to(root).parts[0]
            if _NAME.fullmatch(name):
                snapshots.add(root / name)
    if not snapshots:
        yield
        return
    with _index(root, write=True) as db:
        if any(not path.is_dir() or _linked(path) for path in snapshots):
            raise CacheConflict("源码快照已被清理，请重新选择版本")
        filename = db_filename(conn)
        if filename and Path(filename).resolve() != default_db_path().resolve():
            db.execute("INSERT OR IGNORE INTO session_dbs VALUES (?)", (str(Path(filename).resolve()),))
        yield


def _inspect_references(
    root: Path, db: sqlite3.Connection, db_path: Path | None
) -> tuple[dict[str, set[tuple[Path, str]]], set[str], dict[tuple[Path, str], str]]:
    paths = {default_db_path(), *(Path(row[0]) for row in db.execute("SELECT path FROM session_dbs"))}
    if db_path:
        paths.add(db_path)
    refs: dict[str, set[tuple[Path, str]]] = defaultdict(set)
    db_protected: set[str] = set()
    titles: dict[tuple[Path, str], str] = {}

    @cache
    def snapshot(raw: str) -> str | None:
        path = Path(raw).expanduser().resolve()
        if path.is_relative_to(root) and path != root:
            return path.relative_to(root).parts[0]
        return None

    def add(raw: str, name: str, *, is_db: bool = False) -> None:
        if key := snapshot(raw):
            refs[key].add((file, name))
            if is_db:
                db_protected.add(key)

    try:
        for file in {p.expanduser().resolve() for p in paths}:
            if not file.exists():
                continue
            add(str(file), "db", is_db=True)
            # 只投影日志、源码路径，不把报告和 trace 读进 Python。
            with closing(sqlite3.connect(file.as_uri() + "?mode=ro", uri=True)) as conn:
                tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
                if "log_agent_sessions" in tables:
                    cols = {r[1] for r in conn.execute("PRAGMA table_info(log_agent_sessions)")}
                    if "title" in cols:
                        rows = conn.execute("SELECT name, code, logs, title FROM log_agent_sessions")
                    else:
                        rows = ((n, c, lg, "") for n, c, lg in conn.execute("SELECT name, code, logs FROM log_agent_sessions"))
                    for session, code, logs, title in rows:
                        if title:
                            titles[(file, session)] = str(title).strip()
                        for raw in json.loads(code) + json.loads(logs):
                            add(raw, session)
                if "log_agent_projects" in tables:
                    for project_id, name, code, logs in conn.execute("SELECT id, name, code, logs FROM log_agent_projects"):
                        key = f"project:{project_id}"
                        titles[(file, key)] = f"项目 · {name}"
                        for raw in json.loads(code) + json.loads(logs):
                            add(raw, key)
                if "log_agent_turns" in tables:
                    for session, values in conn.execute(
                        "SELECT name, json_extract(payload, '$.code', '$.logs') FROM log_agent_turns"
                    ):
                        for group in json.loads(values) or []:
                            for raw in group or []:
                                add(raw, session)
    except (sqlite3.Error, OSError, RuntimeError, ValueError, TypeError) as exc:
        raise CacheConflict("无法核对会话和历史报告对源码的引用，已暂停清理") from exc
    return refs, db_protected, titles


def _references(root: Path, db: sqlite3.Connection, db_path: Path | None) -> dict[str, int]:
    refs, _, _ = _inspect_references(root, db, db_path)
    return {name: len(users) for name, users in refs.items()}


def list_snapshots(db_path: Path | None = None, *, active_sessions: set[str] | None = None) -> list[Snapshot]:
    root = cache_root()
    if not root.is_dir():
        return []
    with _index(root) as db:
        items = [item for item, _ in _snapshots(root, db)]
        if items:
            refs, db_protected, titles = _inspect_references(root, db, db_path)
            running = active_sessions or set()
            for item in items:
                users = refs.get(item.id, set())
                item.sessions = len(users)
                item.active = item.id in db_protected or any(session in running for _, session in users)
                labels = sorted({titles.get(u) or u[1] for u in users if u[1] != "db"})
                item.session_titles = labels[:5]
        return items


def origin(snapshot_id: str) -> Repository:
    root = cache_root()
    if root.is_dir():
        with _index(root) as db:
            for item, repo in _snapshots(root, db):
                if item.id == snapshot_id:
                    if repo is None:
                        raise RepositoryError("旧快照缺少仓库地址，请重新导入原仓库")
                    return repo
    raise CacheConflict("快照已不存在，请刷新列表")


def git_snapshot(path: Path) -> Repository | None:
    """只识别默认缓存下、来源与快照标识匹配的 Git 根目录。"""
    match = _NAME.fullmatch(path.name)
    if not match or match[3] != "git" or path.parent != cache_root() or _linked(path):
        return None
    git = path / ".git"
    if _linked(git) or not git.is_dir():
        return None
    try:
        with _index(path.parent) as db:
            row = db.execute("SELECT url, branch FROM snapshots WHERE name = ?", (path.name,)).fetchone()
        url, branch = row if row else ("", _branch(path))
        return _origin(path, "git", match[4], url, branch)
    except (OSError, sqlite3.Error) as exc:
        raise RepositoryError("无法读取仓库缓存索引。") from exc


def fetch_comparison(path: Path, repo: Repository, branches: list[str]) -> None:
    from .repositories import fetch_comparison_branches

    if git_snapshot(path) != repo:
        raise CacheConflict("快照已变化，请重新选择仓库。")
    if not fetch_comparison_branches(repo, path, branches):
        return
    # 统计新增的对象，不改变当前快照排序。网络请求与目录遍历均在写事务之外。
    try:
        size = _size(path)
        with _index(path.parent, write=True) as db:
            db.execute("UPDATE snapshots SET size=? WHERE name=?", (size, path.name))
    except (OSError, sqlite3.Error) as exc:
        raise CacheConflict("仓库快照已变化，请刷新后重试。") from exc


def sync_snapshot(snapshot_id: str, ref: str | None = None, *, url: str | None = None) -> ImportedRepository:
    if url is not None:
        # 旧 ZIP 的目录名只含仓库标识，用户补填的地址必须属于同一个项目。
        repo = parse_repository(url)
        match = _NAME.fullmatch(snapshot_id)
        if not match or repo.snapshot_name(match[3], match[4]) != snapshot_id:
            raise RepositoryError("地址与原仓库不匹配，请检查项目名和大小写")
        item = next((item for item in list_snapshots() if item.id == snapshot_id), None)
        if not item:
            raise CacheConflict("快照已不存在，请刷新列表")
        result = import_repository(url)
        if item.ref is None and result.path.name != snapshot_id:
            with _index(cache_root(), write=True) as db:
                db.execute("INSERT OR IGNORE INTO snapshots VALUES (?, ?, ?, ?, ?)",
                           (item.id, url.strip(), item.branch, item.updated_at, item.size))
        return result
    repo = origin(snapshot_id)
    # None 沿用导入时的分支或标签，空字符串显式切回默认分支。
    if ref is None:
        return import_repository(repo.source_url)
    return import_repository(repo.git_url + (f"#{ref}" if ref else ""))


def _remove_readonly(function, filename, error) -> None:
    """Windows 上 Git 对象通常带只读属性，只对普通只读文件重试删除。"""
    path = Path(filename)
    if function in (os.unlink, os.remove) and not _linked(path) and path.is_file() and not os.access(path, os.W_OK):
        path.chmod(stat.S_IWRITE)
        function(filename)
    else:
        raise error[1]


def _stage_cleanup(root: Path, db: sqlite3.Connection, paths: list[Path]) -> list[Path]:
    """在写锁内移走整批快照。失败时先恢复原目录，再让外层事务回滚。"""
    db.execute("CREATE TABLE IF NOT EXISTS cleanup_retry (name TEXT PRIMARY KEY)")
    # 只重试上次删除失败且在索引登记过的目录，不能按前缀扫掉其他进程正在使用的目录。
    retries = [
        root / name for (name,) in db.execute("SELECT name FROM cleanup_retry")
        if re.fullmatch(r"\.cleanup-[0-9a-f]{32}", name)
    ]
    db.execute("DELETE FROM cleanup_retry")
    trash = root / f".cleanup-{uuid.uuid4().hex}"
    with ExitStack() as rollback:
        trash.mkdir(mode=0o700)
        rollback.callback(trash.rmdir)
        for path in paths:
            if _linked(path) or path.resolve().parent != root:
                raise CacheConflict("快照路径已变化，无法清理")
            staged = path.rename(trash / path.name)
            rollback.callback(staged.rename, path)
            db.execute("DELETE FROM snapshots WHERE name = ?", (path.name,))
        # 先确认提交成功，再撤销回滚动作。某个目录恢复失败也会尝试恢复其他目录。
        db.commit()
        rollback.pop_all()
    return [trash, *retries]


def _purge_cleanup(root: Path, batches: list[Path]) -> None:
    failed = []
    for batch in batches:
        if _linked(batch):
            raise CacheConflict("暂存目录路径已变化，无法清理")
        try:
            shutil.rmtree(batch, onerror=_remove_readonly if os.name == "nt" else None)
        except OSError:
            if batch.exists():
                failed.append(batch.name)
    if failed:
        with _index(root, write=True) as db:
            db.executemany("INSERT OR IGNORE INTO cleanup_retry VALUES (?)", [(name,) for name in failed])
        raise RepositoryError("快照已移出清单，部分文件未能删除，下次清理时会重试")


def clean_snapshots(
    ids: list[str],
    db_path: Path | None = None,
    *,
    old_only: bool = False,
    force: bool = False,
    active_sessions: set[str] | None = None,
) -> int:
    """仅删除刚刚重新核对过的快照。客户端传来的 ID 只做匹配，不拼接为路径。"""
    root = cache_root()
    if not ids or not root.is_dir():
        raise CacheConflict("没有可清理的快照")
    if old_only and force:
        raise CacheConflict("批量清理旧版本不支持强制删除已引用快照")
    with _index(root, write=True) as db:
        snapshots = {item.id: item for item, _ in _snapshots(root, db)}
        selected = set(ids)
        if not selected <= snapshots.keys() or (old_only and any(snapshots[i].current for i in selected)):
            raise CacheConflict("快照列表已变化，请刷新后重试")
        refs, db_protected, _ = _inspect_references(root, db, db_path)
        if selected.intersection(db_protected):
            raise CacheConflict("会话数据库位于所选快照内，不能清理")
        running = active_sessions or set()
        if running and any(session in running for key in selected for _, session in refs.get(key, set())):
            raise CacheConflict("有分析会话正在使用所选快照，请等运行结束后再清理")
        if not force and selected.intersection(refs):
            raise CacheConflict("项目、会话或历史报告仍在使用所选快照，不能清理")
        batches = _stage_cleanup(root, db, [Path(snapshots[key].path) for key in selected])
    _purge_cleanup(root, batches)
    return sum(snapshots[i].size for i in selected)
