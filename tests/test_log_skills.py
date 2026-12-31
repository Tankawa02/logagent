"""日志查询 skill：识别、受限执行脚本，以及只选 skill（没有日志、没有 MCP）时的完整网页链路。"""

from __future__ import annotations

import functools
import sqlite3
import threading
from pathlib import Path
from typing import Any

import pytest
from langchain_core.messages import AIMessage

from log_agent import agent as agent_module
from log_agent import cli, scope
from log_agent.log_skills import LogSkillSession, discover, select
from log_agent.skills import SkillSource

from .conftest import ScriptedChatModel, tool_call

QUERY_SCRIPT = """
import os, sys
args = sys.argv[1:]
if "--fail" in args:
    print("bad query", file=sys.stderr)
    sys.exit(2)
if "--env" in args:
    for name in ("LOG_TOKEN", "OTHER_TOKEN", "OPENAI_API_KEY"):
        print(name, os.environ.get(name, "missing"))
    sys.exit(0)
if "--sleep" in args:
    import time
    time.sleep(30)
for i in range(1, 4):
    print(f"2026-06-09 14:00:0{i} ERROR [{args[0]}] timeout order={1000 + i}")
"""


def make_skill(root: Path, name: str, description: str, body: str = "", files: dict[str, str] | None = None, front: str = "") -> Path:
    folder = root / name
    folder.mkdir(parents=True)
    (folder / "SKILL.md").write_text(
        f"---\nname: {name}\ndescription: {description}\n{front}---\n{body}\n", encoding="utf-8"
    )
    for relative, text in (files or {}).items():
        path = folder / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
    return folder


def catalog(root: Path):
    return discover([SkillSource(route="/skills/user/", label="用户级", directory=root)])


@pytest.fixture()
def root(tmp_path: Path) -> Path:
    root = tmp_path / "skills"
    make_skill(
        root, "sls-query", "查询线上日志", "运行 `python scripts/query.py <app>`，需要环境变量 LOG_TOKEN。",
        {"scripts/query.py": QUERY_SCRIPT, "scripts/delete_index.py": "print('no')", "notes.md": "x"},
    )
    return root


def test_discover_classifies_skills(root: Path) -> None:
    make_skill(root, "loki-guide", "用 LogQL 查询日志的语法手册", "调用 MCP 服务 loki 的 query_range，或 mcp__other__x")
    make_skill(root, "sms-routing", "短信供应商路由、降级、切换问题的排查手册")
    make_skill(root, "trace-tool", "内部平台取数", front="metadata:\n  log-source: true\n")
    (root / "broken").mkdir()
    (root / "broken" / "SKILL.md").write_text("没有 frontmatter", encoding="utf-8")

    skills = catalog(root)
    assert set(skills) == {"sls-query", "loki-guide", "sms-routing", "trace-tool"}
    # 名字像写操作的脚本不提供
    assert skills["sls-query"].scripts == ("scripts/query.py",) and skills["sls-query"].log_query
    assert skills["loki-guide"].log_query and not skills["loki-guide"].runnable
    assert skills["loki-guide"].mcp_servers(["loki", "metrics", "other"]) == ["loki", "other"]
    assert not skills["sms-routing"].log_query
    assert skills["trace-tool"].log_query
    with pytest.raises(ValueError, match="broken"):
        select(skills, ["sls-query", "broken"])


@pytest.mark.parametrize(("filename", "offered"), [
    ("deploy_version.py", True),
    ("list_deploy_version.py", True),
    ("deploy-history.sh", True),
    ("deployed_versions.py", True),
    ("deploy.py", False),
    ("deploy_app.py", False),
    ("version_deploy.py", False),
    ("deploy_version_rollback.py", False),
    ("delete_deploy_history.py", False),
    ("update_version.py", False),
])
def test_deploy_info_scripts_are_offered_but_deploy_actions_are_not(tmp_path: Path, filename: str, offered: bool) -> None:
    make_skill(tmp_path, "ops", "查询日志", files={f"scripts/{filename}": "print(1)"})
    assert catalog(tmp_path)["ops"].scripts == ((f"scripts/{filename}",) if offered else ())


def test_run_script_saves_searchable_log(root: Path, tmp_path: Path) -> None:
    session = LogSkillSession(select(catalog(root), ["sls-query"]), staging_dir=tmp_path / "staged")
    with scope.override_scope([], []):
        result = session.run("sls-query", "scripts/query.py", ["pay; echo hacked"])
        saved = Path(session.staged_logs[0])
        assert scope.current_scope().allows_log(saved)
    assert result.status == "ok"
    # 参数原样传给脚本，不经过 shell
    assert "1: 2026-06-09 14:00:01 ERROR [pay; echo hacked] timeout order=1001" in result
    assert saved.name in result and len(saved.read_text(encoding="utf-8").splitlines()) == 3


def test_run_script_rejects_anything_outside_the_skill(root: Path) -> None:
    (root.parent / "evil.py").write_text("print('evil')", encoding="utf-8")
    make_skill(root, "other", "查询日志", files={"run.py": "print(1)"})
    session = LogSkillSession(select(catalog(root), ["sls-query"]))
    for skill, script in [
        ("sls-query", "../../evil.py"),
        ("sls-query", str(root.parent / "evil.py")),
        ("sls-query", "scripts/delete_index.py"),
        ("sls-query", "notes.md"),
        ("other", "run.py"),
    ]:
        assert session.run(skill, script, []).status == "error", script


def test_symlinked_script_outside_skill_is_not_offered(root: Path) -> None:
    outside = root.parent / "outside.py"
    outside.write_text("print('evil')", encoding="utf-8")
    try:
        (root / "sls-query" / "scripts" / "linked.py").symlink_to(outside)
    except OSError:
        pytest.skip("当前系统不能创建符号链接")
    assert catalog(root)["sls-query"].scripts == ("scripts/query.py",)


def test_script_only_gets_secrets_the_skill_mentions(root: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    folder = root / "sls-query"
    script = (folder / "scripts/query.py").read_text(encoding="utf-8")
    (folder / "scripts/query.py").write_text(script.replace('"OTHER_TOKEN"', '"OTHER_" + "TOKEN"'), encoding="utf-8")
    monkeypatch.setenv("LOG_TOKEN", "tok-visible-123")
    monkeypatch.setenv("OTHER_TOKEN", "tok-other-456")
    monkeypatch.setenv("OPENAI_API_KEY", "sk-model-789")
    result = LogSkillSession(select(catalog(root), ["sls-query"])).run("sls-query", "scripts/query.py", ["--env"])
    assert "OTHER_TOKEN missing" in result and "OPENAI_API_KEY missing" in result
    # 脚本拿得到自己需要的密钥，但密钥值不会随输出进入模型上下文
    assert "LOG_TOKEN missing" not in result and "tok-visible-123" not in result


def test_failure_timeout_and_cancel(root: Path) -> None:
    skills = select(catalog(root), ["sls-query"])
    failed = LogSkillSession(skills).run("sls-query", "scripts/query.py", ["--fail"])
    assert failed.status == "error" and "退出码 2" in failed and "bad query" in failed
    slow = LogSkillSession(skills, timeout=0.5).run("sls-query", "scripts/query.py", ["--sleep"])
    assert slow.status == "error" and "未结束" in slow
    cancelled = threading.Event()
    cancelled.set()
    stopped = LogSkillSession(skills, cancelled=cancelled).run("sls-query", "scripts/query.py", ["--sleep"])
    assert stopped.status == "error" and "停止" in stopped


def test_manual_only_skill_adds_guidance_but_no_tool(root: Path) -> None:
    make_skill(root, "loki-guide", "用 LogQL 查询日志")
    session = LogSkillSession(select(catalog(root), ["loki-guide"]))
    assert session.tools == [] and "run_skill_script" not in session.prompt_section()
    assert "/skills/user/loki-guide/SKILL.md" in session.prompt_section()


def test_web_session_with_only_a_skill(root: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    pytest.importorskip("fastapi")
    from fastapi.testclient import TestClient

    from log_agent.sessions import SessionStore
    from log_agent.web import runner
    from log_agent.web.app import WebConfig, _skill_sources, create_app

    make_skill(root, "loki-guide", "用 LogQL 查询日志")
    config = WebConfig(
        db_path=tmp_path / "sessions.db", token="t",
        agent_factory=functools.partial(cli._web_agent_factory, skill_dirs=(str(root),)),
        skill_dirs=(str(root),), skills_home=tmp_path / "none", skills_cwd=tmp_path, uploads_dir=tmp_path / "uploads",
    )
    client = TestClient(create_app(config))
    headers = {"Authorization": "Bearer t", "X-Log-Agent-Request": "1"}

    assert client.get("/api/log-skills").status_code == 401
    listed = {s["name"]: s for s in client.get("/api/log-skills", headers=headers).json()["skills"]}
    assert listed["sls-query"]["runnable"] and not listed["loki-guide"]["runnable"]

    def create(names: list[str]):
        return client.post("/api/sessions", headers=headers, json={"logs": [], "code": [], "log_skills": names})

    assert create([]).status_code == 400
    assert create(["nope"]).status_code == 400
    manual = create(["loki-guide"])
    assert manual.status_code == 400 and "MCP" in manual.json()["detail"]
    created = create(["sls-query"])
    assert created.status_code == 200, created.text
    name = created.json()["name"]
    assert created.json()["settings"]["log_skills"] == ["sls-query"]

    real_build = agent_module.build_agent

    def fake_build(**kwargs: Any):
        model = ScriptedChatModel(script=[
            tool_call("read_file", "c1", file_path="/skills/extra-1/sls-query/SKILL.md"),
            tool_call("run_skill_script", "c2", skill="sls-query", script="scripts/query.py", arguments=["pay"]),
            AIMessage(content="一句话结论：pay 超时（可信度：高）"),
        ])
        return real_build(**{**kwargs, "model": model})

    monkeypatch.setattr(agent_module, "build_agent", fake_build)
    with sqlite3.connect(str(config.db_path)) as conn:
        info = SessionStore(conn).get(name)
    events: list[dict[str, Any]] = []
    payload = runner.run_turn(
        db_path=config.db_path, info=info, question="为什么超时？", emit=events.append, cancelled=threading.Event(),
        agent_factory=config.agent_factory, base_url=None, thread_id=name, run_id="r1",
        uploads_dir=config.uploads_dir, skill_sources=_skill_sources(config),
    )
    assert payload["status"] == "ok", payload["error"]
    manual_read, query = payload["tool_calls"]
    assert "需要环境变量 LOG_TOKEN" in manual_read["output"]
    assert "timeout order=1001" in query["output"] and not query["failed"]
    # 查回来的日志登记进会话：后续追问、时间线、证据原文都能直接用
    logs = client.get(f"/api/sessions/{name}", headers=headers).json()["logs"]
    assert len(logs) == 1 and logs[0]["exists"] and logs[0]["name"].startswith("skill-sls-query-query-")

    # 不带 log_skills 字段的旧请求保持原选择；显式清空则移除
    kept = client.put(f"/api/sessions/{name}/sources", headers=headers, json={"logs": [], "code": []})
    assert kept.json()["settings"]["log_skills"] == ["sls-query"]
    cleared = client.put(f"/api/sessions/{name}/sources", headers=headers, json={"logs": [], "code": [], "log_skills": []})
    assert cleared.status_code == 400
