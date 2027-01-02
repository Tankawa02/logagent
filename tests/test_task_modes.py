"""跨 CLI、Web 的任务隔离、续问和源码引用。"""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from langchain_core.messages import AIMessage
from typer.testing import CliRunner

from log_agent import agent, cli
from log_agent.db import connect_db
from log_agent.export import to_markdown
from log_agent.sessions import SessionStore
from log_agent.task_mode import TaskMode

from .conftest import ScriptedChatModel, tool_call

ANSWER = "支付入口在 `app/order.py:1-3`，返回订单编号。"


@pytest.fixture
def code_model(monkeypatch, code_repo):
    model = ScriptedChatModel(script=[
        tool_call("read_code_file", "r1", code_dir=str(code_repo), rel_path="app/order.py"),
        AIMessage(content=ANSWER),
        AIMessage(content="第二轮回答"),
    ])
    monkeypatch.setenv("OPENAI_API_KEY", "test")
    monkeypatch.setenv("LOG_AGENT_STRUCTURED", "extract")
    monkeypatch.setattr(agent, "_resolve_chat_model", lambda *args, **kwargs: model)
    monkeypatch.setattr("log_agent.cases.first_turn_hint", lambda *a: pytest.fail("unexpected diagnostic hint"))
    monkeypatch.setattr("log_agent.experience.open_session", lambda *a, **kw: pytest.fail("unexpected experience"))
    return model


@pytest.mark.parametrize("command", ["analyze", "chat"])
def test_cli_mode_validation(command, code_repo):
    runner = CliRunner()
    result = runner.invoke(cli.app, [command, "--mode", "code"])
    assert result.exit_code == 2 and "源码目录" in result.output
    for flag in ("--log", "--since", "--mcp", "--log-skill"):
        result = runner.invoke(cli.app, [command, "--mode", "code", "-c", str(code_repo), flag, "test"])
        assert result.exit_code == 2 and "源码问答不支持" in result.output
    result = runner.invoke(cli.app, [command, "-c", str(code_repo)])
    assert result.exit_code == 2 and "日志文件" in result.output


def test_cli_code_analyze_then_chat_without_logs(code_model, tmp_path: Path, code_repo, monkeypatch):
    runner = CliRunner()
    db, output = tmp_path / "agent.db", tmp_path / "answer.json"
    args = ["-s", "review", "--db", str(db)]
    monkeypatch.setattr("log_agent.mcp_cli.open_mcp_for_cli", lambda *a, **kw: pytest.fail("MCP opened"))
    result = runner.invoke(cli.app, ["analyze", "--mode", "code", "-c", str(code_repo), "-o", str(output), *args])
    assert result.exit_code == 0, (result.output, result.exception)
    assert "未获取到有效结构化报告" not in result.output
    data = json.loads(output.read_text("utf-8"))
    assert data["logs"] == [] and data["code"] == [str(code_repo)]
    assert data["settings"]["mode"] == "code" and "入口" in data["question"]
    assert data["report"] == ANSWER and data["summary"] == ANSWER
    assert data["analysis"] is None and data["finding"] is None and data["structured_status"] == "not_applicable"
    assert data["tool_calls"][0]["name"] == "read_code_file" and not data["tool_calls"][0]["failed"]
    assert code_model.cursor == 2
    md = to_markdown(data)
    assert "# 源码问答" in md and ANSWER in md and "结构化数据不可用" not in md and "时间范围" not in md
    mismatch = runner.invoke(cli.app, ["chat", "--mode", "diagnose", *args])
    assert mismatch.exit_code == 2 and "切换任务模式" in mismatch.output
    result = runner.invoke(cli.app, ["chat", *args], input="/add-log bad\n/window off\n还有其他入口吗？\nexit\n")
    assert result.exit_code == 0, (result.output, result.exception)
    assert "仅适用于问题排查" in result.output and code_model.cursor == 3
    conn = connect_db(db)
    try:
        store = SessionStore(conn)
        assert TaskMode.from_settings(store.get("review").settings) == TaskMode.CODE
        assert store.turn("review", 2)["report"] == "第二轮回答"
    finally:
        conn.close()


def test_web_code_session_and_turn_sources(code_model, tmp_path, code_repo, sample_log):
    pytest.importorskip("fastapi")
    from fastapi.testclient import TestClient

    from log_agent.web.app import WebConfig, create_app

    config = WebConfig(db_path=tmp_path / "agent.db", token=None, agent_factory=cli._web_agent_factory)
    client = TestClient(create_app(config), headers={"X-Log-Agent-Request": "1"})
    base = "/api/sessions"
    paths = [str(code_repo), str(tmp_path / "another")]
    Path(paths[1]).mkdir()
    assert client.post(base, json={"code": paths}).status_code == 400
    assert client.post(base, json={"mode": "other"}).status_code == 422
    for extra in ({"code": []}, {"logs": [str(sample_log)]}, {"mcp": ["remote"]}, {"since": "12:00"}):
        assert client.post(base, json={"mode": "code", "code": paths, **extra}).status_code == 400
    created = client.post(base, json={"mode": "code", "code": paths}).json()
    assert created["settings"]["mode"] == "code" and not created["logs"]
    url = f"{base}/{created['name']}"
    for body in ({"code": []}, {"code": paths, "logs": [str(sample_log)]}, {"mode": "diagnose", "code": paths}):
        assert client.put(url + "/sources", json=body).status_code == 400
    assert client.post(url + "/uploads", content=b"log").status_code == 400
    ref = {"source": "repo/app/order.py", "start": 1, "end": 3, "turn": 1}
    for question in ("支付入口在哪里？", "其他模块呢？"):
        response = client.post(url + "/chat", json={"question": question})
        assert "RUN_FINISHED" in response.text, response.text
        if question.startswith("支付"):
            assert client.get(url + "/source", params=ref).json()["kind"] == "code"
            changed = client.put(url + "/sources", json={"code": paths[1:]}).json()
            assert changed["pending_change"] and changed["settings"]["mode"] == "code"
    assert not client.get(url).json()["pending_change"]
    turn = client.get(url + "/turns/1").json()
    assert turn["report"] == ANSWER and turn["structured_status"] == "not_applicable"
    assert turn["code"] == paths and client.get(url + "/turns/2").json()["code"] == paths[1:]
    # 保持现有权限边界，历史回答不能重新打开已经从当前会话移除的目录。
    assert client.get(url + "/source", params=ref).status_code == 409
    assert client.get(url + "/source", params={**ref, "turn": 2}).status_code == 409
    token = client.post(url + "/shares", json={}).json()["token"]
    shared = f"/api/share/{token}"
    assert client.get(shared).json()["settings"]["mode"] == "code"
    assert client.get(shared + "/turns/1").json()["settings"]["mode"] == "code"


def test_chat_starts_in_code_mode_and_can_add_another_project(code_model, code_repo, tmp_path):
    extra = tmp_path / "shipments"
    extra.mkdir()
    db = tmp_path / "chat.db"
    result = CliRunner().invoke(
        cli.app, ["chat", "--mode", "code", "-c", str(code_repo), "-s", "projects", "--db", str(db)],
        input=f"支付入口？\n/add-code {extra}\n两个模块的关系？\nexit\n",
    )
    assert result.exit_code == 0, (result.output, result.exception)
    conn = connect_db(db)
    try:
        store = SessionStore(conn)
        assert store.turn("projects", 1)["code"] == [str(code_repo)]
        assert store.turn("projects", 2)["code"] == [str(code_repo), str(extra)]
        assert [item.name for item in store.search("shipments")] == ["projects"]
    finally:
        conn.close()


def test_legacy_session_stays_in_diagnose_mode(tmp_path, sample_log, code_repo):
    db = tmp_path / "legacy.db"
    conn = connect_db(db)
    try:
        SessionStore(conn).touch("legacy", [str(sample_log)], [str(code_repo)], "demo")
    finally:
        conn.close()
    result = CliRunner().invoke(cli.app, ["chat", "--mode", "code", "--db", str(db), "-s", "legacy"])
    assert result.exit_code == 2 and "切换任务模式" in result.output
