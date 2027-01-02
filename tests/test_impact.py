"""固定提交的版本对比、项目与会话隔离。测试仓库和模型均在本地运行。"""

from __future__ import annotations

import json
import shutil

import pytest
from langchain_core.messages import AIMessage
from typer.testing import CliRunner

from log_agent import agent, cli, impact
from log_agent.export import to_markdown
from log_agent.gittools import read_revision
from log_agent.scope import override_scope

from .conftest import ScriptedChatModel, tool_call
from .test_gittools import _commit, _git

pytestmark = pytest.mark.skipif(shutil.which("git") is None, reason="需要 git")


@pytest.fixture
def repo(tmp_path):
    root = tmp_path / "orders"
    root.mkdir()
    _git(root, "init", "-q", "-b", "main")
    _commit(root, {"app/pay.py": "return 1\n", "old.py": "legacy\n"}, "v1", "2026-01-01T00:00:00Z")
    _git(root, "tag", "v1")
    _git(root, "checkout", "-b", "feature/payment")
    _commit(root, {"app/pay.py": "return 2\n"}, "v2", "2026-01-02T00:00:00Z")
    _git(root, "tag", "v2")
    return root


@pytest.fixture
def model(repo, monkeypatch):
    stub = ScriptedChatModel(
        script=[
            tool_call("read_revision", "rev1", code_dir=str(repo), ref="v2", rel_path="app/pay.py"),
            AIMessage(content="修改返回值，见 `@head/app/pay.py:1`。"),
            AIMessage(content="继续核对旧版。"),
        ]
    )
    monkeypatch.setenv("OPENAI_API_KEY", "test")
    monkeypatch.setattr(agent, "_resolve_chat_model", lambda *args, **kwargs: stub)
    monkeypatch.setattr("log_agent.experience.open_session", lambda *a, **kw: pytest.fail("进入了故障排查"))
    return stub


def test_compare_and_merged_branch_are_scoped_and_read_only(repo):
    _git(repo, "checkout", "main")
    _commit(repo, {"other.py": "other"}, "other", "2026-01-03T00:00:00Z")
    path = str(repo)
    assert {"main", "feature/payment", "v1", "v2"} <= set(impact.revisions(path)["refs"])
    assert impact.compare(path, "main", "feature/payment")["files"] == 2
    result = impact.compare(path, "main", "feature/payment", merge_base=True)
    assert result["files"] == 1 and result["additions"] == result["deletions"] == 1
    assert result["base_sha"] == _git(repo, "rev-parse", "v1")
    assert result["original_base_sha"] == _git(repo, "rev-parse", "main")
    assert result["head_sha"] == _git(repo, "rev-parse", "v2")
    assert _git(repo, "branch", "--show-current") == "main"
    with override_scope([], [repo / "app"]):
        assert "return 2" in read_revision(str(repo / "app"), "v2", "pay.py")
        assert read_revision(path, "v2", "app/pay.py").status == "error"
        assert read_revision(str(repo / "app"), "v1", "../old.py").status == "error"
        assert read_revision(str(repo / "app"), "--help", "pay.py").status == "error"
        assert impact.compare(str(repo / "app"), "main", "v2")["files"] == 1


def test_invalid_comparisons(repo, tmp_path):
    for path in ("", "   ", "dir\x00"):
        with pytest.raises(ValueError, match="仓库目录"):
            impact.revisions(path)
    for ref in ("-", "--help", "v1..HEAD", "HEAD:app/pay.py", "", "unknown", "v2"):
        with pytest.raises(ValueError):
            impact.compare(str(repo), ref, "HEAD")
    with pytest.raises(ValueError, match="ZIP"):
        impact.compare(str(tmp_path), "v1", "v2")
    _commit(repo, {"old.py": "changed"}, "docs", "2026-01-03T00:00:00Z")
    with pytest.raises(ValueError, match="没有变更"):
        impact.compare(str(repo / "app"), "v2", "HEAD")


def test_cli_project_impact_and_resume(repo, model, tmp_path):
    runner = CliRunner()
    db = ["--db", str(tmp_path / "sessions.db")]
    saved = runner.invoke(cli.app, ["project", "save", "orders", "-c", str(repo), *db])
    assert saved.exit_code == 0, (saved.output, saved.exception)
    assert "orders" in runner.invoke(cli.app, ["project", "list", *db]).output
    output = tmp_path / "result.json"
    args = ["-s", "review", *db]
    result = runner.invoke(
        cli.app,
        [
            "analyze",
            "--project",
            "orders",
            "--mode",
            "impact",
            "--base",
            "v1",
            "--head",
            "feature/payment",
            "-o",
            str(output),
            *args,
        ],
    )
    assert result.exit_code == 0, (result.output, result.exception)
    data = json.loads(output.read_text("utf-8"))
    assert data["settings"]["mode"] == "impact" and data["settings"]["project_id"]
    assert data["settings"]["comparison"]["head_sha"] == _git(repo, "rev-parse", "HEAD")
    assert data["analysis"] is None and data["structured_status"] == "not_applicable"
    assert data["tool_calls"][0]["name"] == "read_revision" and not data["tool_calls"][0]["failed"]
    assert data["question"] == impact.DEFAULT_QUESTION
    assert "变更影响报告" in to_markdown(data) and "feature/payment" in to_markdown(data)
    assert runner.invoke(cli.app, ["project", "rm", "orders", *db]).exit_code == 0
    assert runner.invoke(cli.app, ["chat", "--base", "main", *args]).exit_code == 2
    result = runner.invoke(cli.app, ["chat", *args], input="/add-code bad\n/sources\n继续\nexit\n")
    assert result.exit_code == 0 and model.cursor == 3, (result.output, result.exception)
    assert "固定仓库" in result.output


def test_projects_and_pinned_impact_in_web(repo, model, sample_log, tmp_path):
    pytest.importorskip("fastapi")
    from fastapi.testclient import TestClient

    from log_agent.web.app import WebConfig, create_app

    config = WebConfig(db_path=tmp_path / "app.db", token=None, agent_factory=cli._web_agent_factory)
    api = TestClient(create_app(config), headers={"X-Log-Agent-Request": "1"})
    projects = "/api/projects"
    project = {"name": "订单", "code": [str(repo)], "logs": [str(sample_log)]}
    assert api.get(projects).json()["items"] == []
    assert api.post(projects, json={"name": "空"}).status_code == 400
    saved = api.post(projects, json=project).json()
    assert api.post(projects, json=project).status_code == 400
    key = saved["id"]
    assert api.get(projects).json()["items"] == [saved]
    body = {"project_id": key}
    diagnostic = api.post("/api/sessions", json=body).json()
    assert diagnostic["logs"] and diagnostic["code"]
    code = api.post("/api/sessions", json={**body, "mode": "code"}).json()
    assert not code["logs"] and code["code"]
    params = {"path": str(repo)}
    assert "v2" in api.post("/api/git/revisions", json=params).json()["refs"]
    preview = api.post("/api/git/compare", json=params).json()
    assert preview["files"] == 1 and preview["head"] == "HEAD"
    new = {**body, "mode": "impact", "expected_head_sha": preview["head_sha"]}
    for extra in ({"logs": [str(sample_log)]}, {"code": [str(repo), str(tmp_path)]}, {"base": "--help"}):
        assert api.post("/api/sessions", json={**new, **extra}).status_code == 400
    info = api.post("/api/sessions", json=new).json()
    assert info["settings"]["comparison"] == preview and not info["logs"]
    url = "/api/sessions/" + info["name"]
    assert api.put(url + "/sources", json={"code": [str(repo)]}).status_code == 400
    assert api.post(url + "/uploads", content=b"log").status_code == 400
    _commit(repo, {"app/pay.py": "return 3\n"}, "v3", "2026-01-03T00:00:00Z")
    assert api.post("/api/sessions", json=new).status_code == 409
    assert api.put(projects + "/" + key, json={"name": "新项目", "code": [str(tmp_path)]}).json()["id"] == key
    assert api.delete(projects + "/" + key).status_code == 200
    assert api.post("/api/sessions", json=new).status_code == 404
    assert "RUN_FINISHED" in api.post(url + "/chat", json={"question": "业务影响？"}).text
    turn = api.get(url + "/turns/1").json()
    assert turn["settings"]["comparison"] == preview and turn["structured_status"] == "not_applicable"
    (repo / "app/pay.py").unlink()
    for ref, line in (("@base/", "return 1"), ("@head/", "return 2"), ("", "return 2")):
        response = api.get(url + "/source", params={"turn": 1, "start": 1, "source": ref + "app/pay.py"})
        assert response.json()["lines"][0]["text"] == line
    assert api.get(url + "/source", params={"start": 1, "source": "@base/../old.py"}).status_code == 404
    readonly = TestClient(
        create_app(WebConfig(db_path=config.db_path, token=None)), headers={"X-Log-Agent-Request": "1"}
    )
    assert readonly.post("/api/git/compare", json={**params, "fetch_remote": True}).status_code == 403
    assert readonly.post(projects, json=project).status_code == 403
    assert readonly.delete(projects + "/" + key).status_code == 403


def test_github_pr_uses_merge_snapshot_and_never_falls_back_to_zip(repo, monkeypatch):
    import subprocess

    from log_agent import repositories, repository_cache

    _git(repo, "checkout", "main")
    _git(repo, "-c", "user.name=Dev", "-c", "user.email=dev@example.org", "merge", "--no-ff", "-m", "test", "v2")
    _git(repo, "update-ref", "refs/pull/42/merge", "HEAD")
    url = "https://github.com/team/orders/pull/42"
    run = subprocess.run

    def local(cmd, **kwargs):
        if "fetch" in cmd:
            assert cmd[-2] == "https://github.com/team/orders.git"
            assert cmd[-1] in {"refs/pull/42/merge", "refs/pull/43/merge"}
            cmd = [*cmd[:-2], repo.as_uri(), cmd[-1]]
            kwargs["env"] = {**kwargs["env"], "GIT_ALLOW_PROTOCOL": "file"}
        return run(cmd, **kwargs)

    monkeypatch.setattr(subprocess, "run", local)
    monkeypatch.setattr(repositories, "_download_zip", lambda *_: pytest.fail("ZIP 没有 PR 提交历史"))
    item = repositories.import_repository(url)
    assert item.method == "git"
    c = impact.compare(str(item.path), "HEAD~1", "HEAD")
    assert c["base_sha"] == _git(repo, "rev-parse", "v1") and c["files"] == 1
    assert repository_cache.origin(item.path.name).source_url == url
    assert repository_cache.sync_snapshot(item.path.name).path == item.path
    with pytest.raises(repositories.RepositoryError, match="临时合并"):
        repositories.import_repository(url[:-1] + "3")
    for invalid in (url + "#ref", url + "/files", url + "?key=x", url.replace("42", "--help")):
        with pytest.raises(repositories.RepositoryError):
            repositories.parse_repository(invalid)


def test_cli_project_preserves_named_sources_only(tmp_path, monkeypatch):
    from log_agent.projects import project_store

    from .test_log_skills import make_skill

    monkeypatch.chdir(tmp_path)
    (tmp_path / ".log-agent.toml").write_text(
        '[mcp.servers.metrics]\ncommand = "example-command"\nenv = { TOKEN = "dummy" }\n', encoding="utf-8")
    make_skill(tmp_path / ".log-agent" / "skills", "query", "查询日志", front="metadata:\n  log-source: true\n")
    db = tmp_path / "project.db"
    runner = CliRunner()
    cmd = ["project", "save", "Orders", "--db", str(db)]
    result = runner.invoke(cli.app, [*cmd, "--mcp", "metrics", "--log-skill", "query"])
    assert result.exit_code == 0, (result.output, result.exception)
    with project_store(db) as store:
        first = store.get("orders", by_name=True)
        assert first["mcp"] == ["metrics"] and first["log_skills"] == ["query"]
        assert "dummy" not in str(first)
    assert runner.invoke(cli.app, [*cmd, "--replace", "--mcp", "unknown"]).exit_code == 2
    assert runner.invoke(cli.app, [*cmd, "--replace", "-c", str(tmp_path)]).exit_code == 0
    with project_store(db) as store:
        second = store.get(first["id"])
    assert second["code"] == [str(tmp_path.resolve())] and not second["mcp"] and not second["log_skills"]


def test_managed_snapshot_compares_remote_branches_without_checkout(repo, monkeypatch, tmp_path):
    import subprocess

    from log_agent import repositories, repository_cache

    _git(repo, "checkout", "main")
    url = "https://github.com/team/orders"
    run = subprocess.run
    downloads = []

    def local(cmd, **kwargs):
        if url + ".git" in cmd:
            if "fetch" in cmd:
                assert kwargs["cwd"] != path
                assert kwargs["env"]["GIT_ALLOW_PROTOCOL"] == "https"
                downloads.append(cmd[cmd.index(url + ".git") + 1:])
            cmd = [repo.as_uri() if word == url + ".git" else word for word in cmd]
            kwargs["env"] = {**kwargs["env"], "GIT_ALLOW_PROTOCOL": "file"}
        return run(cmd, **kwargs)

    monkeypatch.setattr(subprocess, "run", local)
    path = repositories.import_repository(url).path
    info = impact.revisions(str(path))
    assert info["current"] == "main" and info["snapshot_id"] == path.name
    assert "origin/feature/payment" not in info["refs"] and "origin" not in info["refs"]
    assert "feature/payment" in repositories.remote_branches(repository_cache.origin(path.name))
    head = _git(path, "rev-parse", "HEAD")
    (path / "old.py").write_text("local edit")
    remote = "origin/feature/payment"
    result = impact.compare(str(path), "HEAD", remote, fetch_remote=True)
    assert result["base_sha"] == head and result["head_sha"] == _git(repo, "rev-parse", "v2")
    assert "main (" in impact.describe(result) and "HEAD" not in impact.describe(result)
    assert "return 2" in read_revision(str(path), result["head_sha"], "app/pay.py")
    assert impact.compare(str(path), "HEAD", remote) == result
    assert impact.compare(str(path), "HEAD", remote, fetch_remote=True) == result
    assert len(downloads) == 1 and remote in impact.revisions(str(path))["refs"]
    _git(repo, "checkout", "feature/payment")
    _commit(repo, {"app/pay.py": "return 3\n"}, "v3", "2026-01-03T00:00:00Z")
    newer = impact.compare(str(path), "origin/main", remote, fetch_remote=True)
    assert newer["head_sha"] != result["head_sha"]
    assert "return 2" in read_revision(str(path), result["head_sha"], "app/pay.py")
    assert _git(path, "rev-parse", "HEAD") == head and _git(path, "branch", "--show-current") == "main"
    assert (path / "old.py").read_text() == "local edit"
    assert len(downloads) == 2
    with pytest.raises(ValueError):
        impact.compare(str(path), "HEAD", "origin/../bad", fetch_remote=True)
    with pytest.raises(ValueError):
        impact.compare(str(repo), "HEAD", remote, fetch_remote=True)
    assert len(downloads) == 2
    assert repository_cache.list_snapshots()[0].size == repository_cache._size(path)


def test_revision_labels_and_detached_head(repo):
    path = str(repo)
    c = impact.compare(path, "HEAD~1", "HEAD")
    assert c["current"] == "feature/payment"
    assert "feature/payment 的上一次提交" in impact.describe(c)
    _git(repo, "checkout", "--detach", "v2")
    assert impact.revisions(path)["current"] == "提交 " + _git(repo, "rev-parse", "--short", "HEAD")
    assert "feature/payment" in impact.describe(c)
