from __future__ import annotations

import sqlite3
import subprocess
from contextlib import closing
from pathlib import Path

import pytest
from typer.testing import CliRunner

from log_agent import cli
from log_agent import repositories as repos
from log_agent import repository_cache as cache
from log_agent.sessions import SessionStore, default_db_path

URL = "https://github.com/team/app"


@pytest.fixture
def remote(monkeypatch):
    commits = {"": "a", "release/v2": "b", "same": "a"}

    def clone(repo, dest):
        commit = commits[repo.ref]
        dest.mkdir()
        (dest / "service.py").write_text(commit)
        (dest / "src").mkdir()
        (dest / ".git").mkdir()
        (dest / ".git" / "HEAD").write_text(f"ref: refs/heads/{repo.ref or 'main'}\n")
        (dest / ".git" / "config").write_text(f'[remote "origin"]\n\turl = {repo.git_url}\n')
        return commit * 40

    monkeypatch.setattr(repos, "_clone", clone)
    return commits


def test_update_switch_and_reuse_preserve_older_versions(remote):
    assert cache.list_snapshots() == []
    first = repos.import_repository(URL)
    current, = cache.list_snapshots()
    assert current.ref == "" and current.branch == "main"
    assert current.current and current.sessions == 0 and current.size > 0
    switched = cache.sync_snapshot(current.id, "release/v2")
    remote["release/v2"] = "c"
    updated = cache.sync_snapshot(switched.path.name)
    newest, branch, original = cache.list_snapshots()
    assert newest.current and not branch.current and not original.current
    assert newest.ref == branch.ref == "release/v2" and newest.version == "c" * 12
    assert (first.path / "service.py").read_text() == "a"
    assert (switched.path / "service.py").read_text() == "b"
    assert updated.path == Path(newest.path)
    assert cache.sync_snapshot(newest.id) == updated
    assert cache.sync_snapshot(newest.id, "") == first
    assert cache.list_snapshots()[0].id == current.id
    with pytest.raises(cache.CacheConflict):
        cache.clean_snapshots([current.id], old_only=True)
    assert cache.clean_snapshots([branch.id, newest.id], old_only=True) == branch.size + newest.size
    assert [s.path for s in cache.list_snapshots()] == [str(first.path)]


def test_two_refs_on_one_commit_and_failed_switch(remote, monkeypatch):
    one = repos.import_repository(URL)
    assert cache.sync_snapshot(one.path.name, "same") == one
    item, = cache.list_snapshots()
    assert item.ref == "same"
    with pytest.raises(repos.RepositoryError):
        cache.sync_snapshot(item.id, "--foo")
    monkeypatch.setattr(repos, "_clone", lambda *_: (_ for _ in ()).throw(repos.RepositoryError("失败")))
    with pytest.raises(repos.RepositoryError):
        cache.sync_snapshot(item.id, "other")
    assert cache.list_snapshots() == [item]


def test_discover_legacy_snapshots_and_restore_zip_origin(remote):
    source = repos.import_repository(URL)
    root = source.path.parent
    (root / ".index.sqlite3").unlink()
    item, = cache.list_snapshots()
    assert item.project == "team/app" and item.ref == "main"
    assert cache.origin(item.id).git_url == URL + ".git"
    (source.path / ".git/config").write_text('[remote "origin"]\nurl = https://secret@github.com/team/app\n')
    with pytest.raises(repos.RepositoryError):
        cache.origin(item.id)
    legacy = root / repos.parse_repository(URL).snapshot_name("zip", "d" * 64)
    legacy.mkdir()
    (legacy / "old.py").write_text("old")
    with pytest.raises(repos.RepositoryError, match="不匹配"):
        cache.sync_snapshot(legacy.name, url="https://github.com/wrong/app")
    new = cache.sync_snapshot(legacy.name, url=URL + "#release/v2")
    assert new.path != legacy and legacy.exists()
    assert cache.list_snapshots()[0].project == "team/app"


@pytest.mark.parametrize("custom", [False, True])
def test_cleanup_rechecks_live_and_historical_session_references(remote, tmp_path, custom):
    first = repos.import_repository(URL)
    second = repos.import_repository(URL + "#release/v2")
    db_path = tmp_path / "custom.db" if custom else default_db_path()
    with closing(sqlite3.connect(db_path)) as conn:
        store = SessionStore(conn)
        store.touch("incident", [], [str(first.path / "src")], "m")
        store.record_turn("incident", "?", 0, {"code": [str(first.path / "src")], "logs": []})
        store.touch("incident", [str(second.path / "service.py")], [], "m")
        assert [s.sessions for s in cache.list_snapshots()] == [1, 1]
        with pytest.raises(cache.CacheConflict, match="历史报告"):
            cache.clean_snapshots([first.path.name, second.path.name])
        store.touch("incident", [], [], "m")
        with pytest.raises(cache.CacheConflict):
            cache.clean_snapshots([second.path.name, first.path.name])
        assert second.path.exists() and first.path.exists()
        store.delete("incident")
    cache.clean_snapshots([first.path.name])
    assert not first.path.exists() and second.path.exists()


def test_cleanup_never_follows_client_paths_or_snapshot_links(remote, tmp_path):
    one = repos.import_repository(URL)
    other = tmp_path / "outside"
    other.mkdir()
    for fake in ("../outside", str(other), ".index.sqlite3", "random"):
        with pytest.raises(cache.CacheConflict):
            cache.clean_snapshots([fake])
    link = one.path.with_name(one.path.name[:-12] + "f" * 12)
    try:
        link.symlink_to(other, target_is_directory=True)
    except OSError:
        pytest.skip("symlinks unavailable")
    assert [s.id for s in cache.list_snapshots()] == [one.path.name]
    with pytest.raises(cache.CacheConflict):
        cache.clean_snapshots([link.name])
    assert other.is_dir() and link.is_symlink()


def test_session_holds_cleanup_lock_until_commit_and_rejects_removed_snapshot(remote):
    source = repos.import_repository(URL)
    index = source.path.parent / ".index.sqlite3"
    errors = []
    with closing(sqlite3.connect(default_db_path())) as conn:
        store = SessionStore(conn)

        def try_cleanup_lock(sql):
            if sql == "COMMIT":
                with closing(sqlite3.connect(index, timeout=0)) as other:
                    try:
                        other.execute("BEGIN IMMEDIATE")
                    except sqlite3.OperationalError as exc:
                        errors.append(exc.sqlite_errorcode)

        conn.set_trace_callback(try_cleanup_lock)
        store.touch("incident", [], [str(source.path)], "m")
        conn.set_trace_callback(None)
        assert errors == [sqlite3.SQLITE_BUSY]
        store.delete("incident")
        cache.clean_snapshots([source.path.name])
        with pytest.raises(cache.CacheConflict, match="已被清理"):
            store.touch("stale", [], [str(source.path)], "m")
        assert store.get("stale") is None


def test_cleanup_fails_closed_when_session_references_cannot_be_read(remote, tmp_path):
    source = repos.import_repository(URL)
    broken = tmp_path / "broken.db"
    broken.write_bytes(b"invalid database")
    with pytest.raises(cache.CacheConflict, match="暂停清理"):
        cache.clean_snapshots([source.path.name], broken)
    assert source.path.is_dir()


def test_recursive_delete_releases_writer_and_cannot_remove_republished_version(remote, monkeypatch):
    source = repos.import_repository(URL)
    other = repos.import_repository(URL + "#release/v2")
    root = source.path.parent
    remove = cache.shutil.rmtree
    calls = []

    def delete(path, **kwargs):
        if Path(path).name.startswith(".cleanup-"):
            calls.append(path)
            assert not source.path.exists()
            assert (path / source.path.name / "service.py").is_file()
            with closing(sqlite3.connect(root / ".index.sqlite3", timeout=0)) as db:
                db.execute("BEGIN IMMEDIATE")
                assert db.execute("SELECT name FROM snapshots").fetchall() == [(other.path.name,)]
            with closing(sqlite3.connect(default_db_path())) as conn:
                SessionStore(conn).touch("other", [], [str(other.path)], "m")
            assert repos.import_repository(URL) == source
        remove(path, **kwargs)

    monkeypatch.setattr(cache.shutil, "rmtree", delete)
    cache.clean_snapshots([source.path.name], old_only=True)
    assert len(calls) == 1 and not calls[0].exists()
    assert (source.path / "service.py").read_text() == "a"
    assert [item.sessions for item in cache.list_snapshots()] == [0, 1]


def test_batch_cleanup_rolls_back_moves_and_index_on_failure(remote, monkeypatch):
    first = repos.import_repository(URL)
    second = repos.import_repository(URL + "#release/v2")
    root = first.path.parent
    before = cache.list_snapshots()
    rename = Path.rename
    moves = []

    def fail_second(path, target):
        if path.parent == root:
            moves.append(path)
            if len(moves) == 2:
                raise PermissionError("busy")
        return rename(path, target)

    monkeypatch.setattr(Path, "rename", fail_second)
    with pytest.raises(PermissionError, match="busy"):
        cache.clean_snapshots([first.path.name, second.path.name])
    assert cache.list_snapshots() == before
    assert not list(root.glob(".cleanup-*"))


def test_cleanup_restores_files_on_sqlite_commit_failure(remote, monkeypatch):
    source = repos.import_repository(URL)
    root = source.path.parent
    before = cache.list_snapshots()
    connect = sqlite3.connect
    with closing(connect(root / ".index.sqlite3")) as reader:
        # 读事务允许 BEGIN IMMEDIATE 和 DELETE，但会阻止提交。
        reader.execute("PRAGMA journal_mode=DELETE")
        reader.execute("BEGIN")
        reader.execute("SELECT name FROM snapshots").fetchall()
        monkeypatch.setattr(sqlite3, "connect", lambda *a, **kw: connect(*a, timeout=0, **kw))
        with pytest.raises(sqlite3.OperationalError, match="locked"):
            cache.clean_snapshots([source.path.name])
    assert (source.path / "service.py").read_text() == "a"
    assert cache.list_snapshots() == before
    assert not list(root.glob(".cleanup-*"))


def test_failed_disk_cleanup_is_retried_without_sweeping_unrelated_directories(remote, monkeypatch):
    first = repos.import_repository(URL)
    second = repos.import_repository(URL + "#release/v2")
    root = first.path.parent
    unrelated = root / (".cleanup-" + "0" * 32)
    unrelated.mkdir()
    with monkeypatch.context() as patch:
        def fail(*args, **kwargs):
            raise PermissionError("busy")

        patch.setattr(cache.shutil, "rmtree", fail)
        with pytest.raises(repos.RepositoryError, match="重试"):
            cache.clean_snapshots([first.path.name])
    assert [s.id for s in cache.list_snapshots()] == [second.path.name]
    assert len(list(root.glob(".cleanup-*"))) == 2
    cache.clean_snapshots([second.path.name])
    assert list(root.glob(".cleanup-*")) == [unrelated]


def test_remote_branch_lookup_is_explicit_and_filtered(monkeypatch):
    def run(cmd, **kwargs):
        assert cmd[-1] == URL + ".git" and "ls-remote" in cmd
        assert kwargs["env"]["GIT_TERMINAL_PROMPT"] == "0"
        kwargs["stdout"].write(b"0\trefs/heads/main\n1\trefs/heads/release/v2\n2\trefs/tags/v2\n3\trefs/heads/../bad\n")

    monkeypatch.setattr(subprocess, "run", run)
    assert repos.remote_branches(repos.parse_repository(URL)) == ["main", "release/v2"]


def test_repo_commands(remote):
    runner = CliRunner()
    first = repos.import_repository(URL)
    assert first.path.name in runner.invoke(cli.app, ["repo", "list"]).output
    result = runner.invoke(cli.app, ["repo", "switch", first.path.name, "release/v2"])
    assert result.exit_code == 0, result.output
    assert runner.invoke(cli.app, ["repo", "update", cache.list_snapshots()[0].id]).exit_code == 0
    assert runner.invoke(cli.app, ["repo", "clean", "--old"], input="n\n").exit_code != 0
    assert first.path.exists()
    assert runner.invoke(cli.app, ["repo", "clean", "--old", "-y"]).exit_code == 0
    assert not first.path.exists()


def test_web_repository_management_permissions_and_version_changes(remote, monkeypatch, tmp_path):
    from fastapi.testclient import TestClient

    from log_agent.web.app import WebConfig, create_app

    def client(read_only=False):
        return TestClient(create_app(WebConfig(db_path=tmp_path / "sessions.db", token="test",
                                               agent_factory=None if read_only else cli._web_agent_factory)))

    owner = {"Authorization": "Bearer test"}
    write = {**owner, "X-Log-Agent-Request": "1"}
    first = repos.import_repository(URL)
    prefix = "/api/repositories"
    base = prefix + "/" + first.path.name
    http, reader = client(), client(True)
    assert http.get(prefix).status_code == 401
    assert reader.get(prefix, headers=owner).json()["read_only"]
    for endpoint in (base + "/branches", base + "/sync", prefix + "/clean"):
        assert http.post(endpoint, headers=owner, json={}).status_code == 403
        assert reader.post(endpoint, headers=write, json={}).status_code == 403
    monkeypatch.setattr(repos, "remote_branches", lambda repo: ["release/v2"])
    assert http.post(base + "/branches", headers=write).json()["branches"] == ["release/v2"]
    switched = http.post(base + "/sync", headers=write, json={"ref": "release/v2"}).json()
    assert switched["path"] != str(first.path)
    items = http.get(prefix, headers=owner).json()["items"]
    assert items[0]["current"] and items[0]["ref"] == "release/v2"
    assert http.post(prefix + "/clean", headers=write, json={"ids": [items[0]["id"]], "old_only": True}).status_code == 409
    response = http.post(prefix + "/clean", headers=write, json={"ids": [first.path.name], "old_only": True})
    assert response.json()["freed"] > 0 and not first.path.exists()


def test_force_clean_referenced_snapshot_blocks_running_and_batch_old(remote, tmp_path):
    first = repos.import_repository(URL)
    db_path = tmp_path / "sessions.db"
    with closing(sqlite3.connect(db_path)) as conn:
        store = SessionStore(conn)
        store.touch("incident-1", [], [str(first.path)], "m")
        store.rename("incident-1", "支付 504 故障")
        store.record_turn("incident-1", "?", 0, {"code": [str(first.path)], "logs": []})

    listed = cache.list_snapshots(db_path, active_sessions={"incident-1"})
    assert len(listed) == 1 and listed[0].sessions == 1 and listed[0].active is True
    assert listed[0].session_titles == ["支付 504 故障"]

    # 批量清理旧版本不允许搭配 force
    with pytest.raises(cache.CacheConflict, match="批量清理"):
        cache.clean_snapshots([first.path.name], db_path, old_only=True, force=True)

    # 正在运行中的会话即使 force=True 也禁止清理
    with pytest.raises(cache.CacheConflict, match="正在使用"):
        cache.clean_snapshots([first.path.name], db_path, force=True, active_sessions={"incident-1"})
    assert first.path.exists()

    # 运行结束后允许单条强制清理，且不删除历史会话记录
    freed = cache.clean_snapshots([first.path.name], db_path, force=True, active_sessions=set())
    assert freed > 0 and not first.path.exists()
    with closing(sqlite3.connect(db_path)) as conn:
        assert SessionStore(conn).get("incident-1") is not None


def test_web_force_clean_endpoint(remote, tmp_path):
    from fastapi.testclient import TestClient

    from log_agent.web.app import WebConfig, create_app

    first = repos.import_repository(URL)
    db_path = tmp_path / "sessions.db"
    with closing(sqlite3.connect(db_path)) as conn:
        store = SessionStore(conn)
        store.touch("incident-web", [], [str(first.path)], "m")
        store.rename("incident-web", "网关超时复盘")

    http = TestClient(create_app(WebConfig(db_path=db_path, token="test", agent_factory=cli._web_agent_factory)))
    write = {"Authorization": "Bearer test", "X-Log-Agent-Request": "1"}

    listed = http.get("/api/repositories", headers={"Authorization": "Bearer test"}).json()["items"]
    assert listed[0]["sessions"] == 1 and listed[0]["session_titles"] == ["网关超时复盘"] and listed[0]["active"] is False

    # 非强制仍返回 409
    assert http.post("/api/repositories/clean", headers=write, json={"ids": [first.path.name], "old_only": False}).status_code == 409
    # 强制清理成功
    res = http.post("/api/repositories/clean", headers=write, json={"ids": [first.path.name], "old_only": False, "force": True})
    assert res.status_code == 200 and res.json()["freed"] > 0 and not first.path.exists()


def test_saved_project_protects_its_snapshot_until_removed(remote, tmp_path):
    from log_agent.projects import project_store

    item = repos.import_repository(URL)
    with project_store(tmp_path / "other.db") as store:
        project = store.save("支付", [str(item.path)], [], [], [])
        assert cache.list_snapshots()[0].sessions == 1
        with pytest.raises(cache.CacheConflict, match="项目"):
            cache.clean_snapshots([item.path.name])
        store.delete(project["id"])
    assert cache.list_snapshots()[0].sessions == 0
    cache.clean_snapshots([item.path.name])
    assert not item.path.exists()
