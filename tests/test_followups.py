"""相关追问：清洗规则、给模型的上下文，以及网页一轮里的存档、计费与失败降级。"""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest

from log_agent import agent as agent_module
from log_agent import cli
from log_agent.followups import clean_questions, generate_follow_ups
from log_agent.postprocess import PostProcessor

from .conftest import AIMessage, ScriptedChatModel
from .test_web import OWNER, WRITE, client_for, sse_events
from .web_fixtures import QUESTION, SESSION, report_text, seed_session, spike_log

QUESTIONS = ["10:05 前后有没有发布？", "缺 order_id 的请求来自哪个客户端？", "pay() 该怎么改？"]


class FakePost:
    def __init__(self, questions: list[str] | None) -> None:
        self.questions = questions
        self.calls: list[list[dict[str, str]]] = []

    def with_structured_output(self, schema: Any, method: str, include_raw: bool) -> Any:
        def invoke(messages):
            self.calls.append(messages)
            if self.questions is None:
                raise RuntimeError("429")
            raw = AIMessage(content="", response_metadata={"model_name": "post-model"},
                            usage_metadata={"input_tokens": 30, "output_tokens": 5, "total_tokens": 35})
            return {"raw": raw, "parsed": schema(questions=self.questions), "parsing_error": None}

        return SimpleNamespace(invoke=invoke)


def test_clean_questions_strips_marks_and_drops_unusable() -> None:
    assert clean_questions([
        "1. `pay()` 的  调用方\n有哪些？", "- 已经问过的？", "pay() 的调用方有哪些", "看 https://evil.example 怎么修？",
        "长" * 81, "", "2.5s 的延迟从哪来？", "“影响了多少订单？”", "第四个？",
    ], asked=["已经问过的"]) == ["pay() 的 调用方 有哪些？", "2.5s 的延迟从哪来？", "影响了多少订单？"]


def test_prompt_carries_history_sources_and_redacts() -> None:
    model, backup = FakePost(QUESTIONS), FakePost(QUESTIONS)
    questions, calls = generate_follow_ups(
        [model, backup], "支付为什么失败？", "用户 13812345678 支付失败", None, asked=["先看概览", QUESTIONS[0]],
    )
    assert questions == QUESTIONS[1:]
    [[_, user]] = model.calls
    assert "先看概览" in user["content"] and "源码：无" in user["content"] and "13812345678" not in user["content"]
    assert [c["purpose"] for c in calls] == ["follow_ups"]

    failing = FakePost(None)
    questions, calls = generate_follow_ups([failing, backup], "q", "报告", None)
    # 首选模型失败就放弃，不再为追问逐个等备用模型
    assert questions == [] and all(c["error"] for c in calls) and not backup.calls
    assert generate_follow_ups([], "q", "报告", None) == ([], [])


@pytest.mark.parametrize("questions", [QUESTIONS, None])
def test_web_turn_saves_follow_ups(tmp_path, code_repo, monkeypatch, questions) -> None:
    db, log = tmp_path / "sessions.db", spike_log(tmp_path / "app.log")
    seed_session(db, log, code_repo)
    post = FakePost(questions)
    real = agent_module.build_agent

    def build(**kwargs):
        agent = real(model=ScriptedChatModel(script=[AIMessage(content=report_text(log))]),
                     checkpointer=kwargs.get("checkpointer"))
        agent.log_agent_post = PostProcessor(post, "auto")
        return agent

    monkeypatch.setattr(agent_module, "build_agent", build)
    client = client_for(db, agent_factory=cli._web_agent_factory)
    events = sse_events(client.post(f"/api/sessions/{SESSION}/chat", json={"question": "尖峰是什么原因？"}, headers=WRITE))
    phases = [e["value"]["phase"] for e in events if e.get("name") == "log_agent.phase"]
    assert phases[-2:] == ["suggesting", "saving"]
    turn = client.get(f"/api/sessions/{SESSION}/turns/2", headers=OWNER).json()
    assert turn["status"] == "ok" and turn["follow_ups"] == (questions or [])
    assert any(c.get("purpose") == "follow_ups" for c in turn["llm_calls"])
    if questions:
        assert turn["usage_by_model"]["post-model"]["total"] == 35
    content = post.calls[-1][1]["content"]
    # 用户看到的原问题，而不是拼了来源说明的完整消息
    assert "## 用户这次的问题\n尖峰是什么原因？\n" in content and QUESTION in content and "源码：有" in content

    share = client.post(f"/api/sessions/{SESSION}/shares", json={}, headers=WRITE).json()
    shared = client.get(f"/api/share/{share['token']}/turns/2")
    assert shared.status_code == 200 and "follow_ups" not in shared.json()
