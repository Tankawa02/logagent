"""Web 停止：开跑前不请求模型，收尾中保留已有结果和用量。"""

import threading
from types import SimpleNamespace

import pytest

from log_agent.agent import build_agent
from log_agent.render import TurnResult
from log_agent.web.runner import WebStreamRenderer, request_stop

from .conftest import AIMessage, ScriptedChatModel
from .test_trace_recording import _Agent, _InterruptedMessage, _tool
from .test_web import OWNER, WRITE, _PiecewiseStream, client_for, sse_events
from .web_fixtures import SESSION, report_text, seed_session, spike_log


@pytest.mark.parametrize("early", [True, False])
def test_stop_archives_interrupted_turn(tmp_path, code_repo, early):
    db = tmp_path / "sessions.db"
    seed_session(db, spike_log(tmp_path / "app.log"), code_repo)
    url = f"/api/sessions/{SESSION}/chat"
    run_id = f"stop-{early}"
    model = ScriptedChatModel(script=[AIMessage(content="## 结论\n\n连接池耗尽")])

    def structure(report):
        request_stop(SESSION, run_id)
        return None, [{"model": "post", "usage": {"total": 5}}]

    agent = build_agent(model=model)
    agent.log_agent_post = SimpleNamespace(extracts=True, structure=structure)
    def factory(**kwargs):
        assert not early, "提前停止不应创建 agent"
        return agent

    client = client_for(db, agent_factory=factory, can_chat=True)
    if early:
        assert client.post(url + "/stop", json={"run_id": run_id}, headers=WRITE).json()["pending"]
    events = sse_events(client.post(url, json={"question": "排查", "runId": run_id}, headers=WRITE))
    [saved] = [e["value"] for e in events if e.get("name") == "log_agent.turn"]
    turn = client.get(f"/api/sessions/{SESSION}/turns/2", headers=OWNER).json()
    assert saved["status"] == turn["status"] == "interrupted"
    assert events[-1]["type"] == "RUN_FINISHED"
    assert model.cursor == (0 if early else 1)
    if not early:
        assert "连接池耗尽" in turn["report"] and turn["usage_by_model"]["post"]["total"] == 5


def test_interrupted_web_tool_keeps_trace_and_partial_report():
    agent = _Agent([("tool_calls", _tool("a", "read_lines", False)), ("messages", _InterruptedMessage())])
    events = []
    result = WebStreamRenderer(events.append, threading.Event()).run(agent, {})
    assert result.interrupted and "数据库连接池" in result.report
    assert "".join(e["delta"] for e in events if e["type"] == "TEXT_MESSAGE_CONTENT") == result.report
    [end] = [e["value"] for e in events if e.get("name") == "log_agent.tool_end"]
    assert end["id"] == "a" and end["incomplete"] and not end["failed"]
    assert result.tools[0].incomplete and result.llm_calls[0]["incomplete"]


_PHASES = ["structuring", "verifying", "repairing", "reflecting"]


@pytest.mark.parametrize("phase", _PHASES)
@pytest.mark.parametrize("when", ["before", "during", "ctrl-c"])
def test_stop_skips_remaining_phases(tmp_path, monkeypatch, phase, when):
    cancelled = threading.Event()
    calls = []
    analysis = TurnResult(report=report_text(spike_log(tmp_path / "app.log"))).analysis
    check = {"mismatch": 1}

    def emit(event):
        if when == "before" and event.get("value", {}).get("phase") == phase:
            cancelled.set()

    def step(name, value):
        calls.append(name)
        if name == phase:
            if when == "ctrl-c":
                raise KeyboardInterrupt
            cancelled.set()
        return value

    agent = _Agent([("messages", _PiecewiseStream(["## 结论"]))])
    agent.log_agent_post = SimpleNamespace(
        extracts=True, repairs=True, usable=True, models=[],
        structure=lambda *_: step("structuring", (analysis, [])),
        repair=lambda *_: step("repairing", (analysis, check, {}, [])),
    )
    agent.log_agent_experience = SimpleNamespace(
        drain_calls=list, should_reflect=lambda _: True, reflect_turn=lambda *_: step("reflecting", (None, [])),
    )
    monkeypatch.setattr("log_agent.evidence.check_analysis", lambda *_: step("verifying", check))
    renderer = WebStreamRenderer(emit, cancelled, linker=SimpleNamespace(log_paths=[], code_dirs=[]))
    result = renderer.run(agent, {})
    assert result.interrupted and result.report == "## 结论"
    assert calls == _PHASES[:_PHASES.index(phase) + (when != "before")]
