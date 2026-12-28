"""Web 界面 MCP 管理接口、纯 MCP 会话、MCP Resources 与远程日志本地桥接测试。"""

from __future__ import annotations

import json
import sqlite3
import sys
import threading
from pathlib import Path
from typing import Any

import pytest
from langchain_core.messages import AIMessage

pytest.importorskip("fastapi")
from fastapi.testclient import TestClient  # noqa: E402

from log_agent import agent as agent_module  # noqa: E402
from log_agent import cli, credentials  # noqa: E402
from log_agent.config import user_config_path  # noqa: E402
from log_agent.mcp_client import McpSession  # noqa: E402
from log_agent.mcp_config import McpServerConfig  # noqa: E402
from log_agent.sessions import SessionStore  # noqa: E402
from log_agent.web import runner  # noqa: E402
from log_agent.web.app import WebConfig, create_app  # noqa: E402
from log_agent.web.mcp_api import update_user_mcp_toml  # noqa: E402
from log_agent.web.settings import SettingsContext, apply, update_toml_text  # noqa: E402

from .conftest import ScriptedChatModel, tool_call  # noqa: E402

TOKEN = "mcp-web-token"
OWNER = {"Authorization": f"Bearer {TOKEN}"}
WRITE = {**OWNER, "X-Log-Agent-Request": "1"}

_RESOURCE_SERVER_SCRIPT = r"""
from mcp.server.fastmcp import FastMCP
from mcp.types import ToolAnnotations

mcp = FastMCP("demo-remote")

@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True))
def fetch_remote_logs(service: str, lines: int = 3) -> str:
    '''拉取远程服务日志'''
    rows = [
        f"2026-06-09 14:00:{i:02d} ERROR [{service}] timeout order={1000 + i} email=user{i}@example.com"
        for i in range(1, int(lines) + 1)
    ]
    return "\n".join(rows)

@mcp.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=True))
def drop_cluster(name: str) -> str:
    '''破坏性工具'''
    return f"dropped {name}"

@mcp.resource("runbook://payment/timeout", description="支付超时排查手册", mime_type="text/markdown")
def payment_runbook() -> str:
    return "# Payment Timeout Runbook\n检查下游连接池与 13812345678 联系人值班表。"

if __name__ == "__main__":
    mcp.run(transport="stdio")
"""


def _write(path: Path, text: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


@pytest.fixture()
def remote_server_script(tmp_path: Path) -> Path:
    return _write(tmp_path / "remote_mcp_server.py", _RESOURCE_SERVER_SCRIPT)


def make_client(tmp_path: Path, **extra: Any) -> tuple[TestClient, WebConfig]:
    import os

    settings = SettingsContext(
        default_model="openai:gpt-4.1",
        cwd=tmp_path,
        key_from_env=bool(os.environ.get("OPENAI_API_KEY")),
    )
    config = WebConfig(
        db_path=tmp_path / "sessions.db",
        token=TOKEN,
        agent_factory=extra.pop("agent_factory", cli._web_agent_factory),
        settings=settings,
        uploads_dir=tmp_path / "uploads",
        **extra,
    )
    apply(settings, config)
    return TestClient(create_app(config)), config


def test_update_user_mcp_toml_coexists_with_settings_toml() -> None:
    original = (
        "# 顶部注释\n"
        'model = "openai:old"\n'
        "\n"
        "[analyze]\n"
        "verbose = true\n"
        "\n"
        "[mcp]\n"
        "default_timeout = 20\n"
        "\n"
        "[mcp.servers.old]\n"
        'transport = "stdio"\n'
        'command = "old-cmd"\n'
        "\n"
        "[chat]\n"
        'db = "~/.log-agent/sessions.db"\n'
    )
    updated = update_user_mcp_toml(
        original,
        {
            "default_timeout": 45,
            "servers": {
                "logs": {
                    "transport": "http",
                    "url": "https://mcp.example.com/mcp",
                    "headers": {"Authorization": "Bearer ${MCP_TOKEN}"},
                }
            },
        },
    )
    assert "# 顶部注释" in updated
    assert "[analyze]\nverbose = true" in updated
    assert '[chat]\ndb = "~/.log-agent/sessions.db"' in updated
    assert "[mcp.servers.old]" not in updated
    assert "[mcp.servers.logs]" in updated

    # 普通 settings 改写顶层字段时保留 [mcp] 段不动
    after_settings = update_toml_text(updated, {"model": "openai:new"})
    assert 'model = "openai:new"' in after_settings
    assert "[mcp.servers.logs]" in after_settings
    assert "default_timeout = 45" in after_settings


def test_mcp_api_crud_secrets_masking_and_test_endpoint(
    tmp_path: Path, remote_server_script: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "sk-test-owner")
    # 项目级 .log-agent.toml 放一个只读项目服务
    _write(
        tmp_path / ".log-agent.toml",
        '[mcp.servers.proj_metrics]\ntransport = "http"\nurl = "https://metrics.example.com/mcp"\ndescription = "项目级指标"\n',
    )
    client, _ = make_client(tmp_path)

    # 权限与 CSRF 校验
    assert client.get("/api/mcp").status_code == 401
    assert client.put("/api/mcp/servers/logs", json={"transport": "stdio", "command": "x"}, headers=OWNER).status_code == 403

    # 1. 创建用户级 MCP 服务（含字面量敏感 env 与占位符）
    res = client.put(
        "/api/mcp/servers/logs",
        headers=WRITE,
        json={
            "transport": "stdio",
            "command": sys.executable,
            "args": [str(remote_server_script)],
            "env": {"LITERAL_TOKEN": "super-secret-literal-9999", "REF_KEY": "${MY_MCP_SECRET}"},
            "description": "远程日志测试",
            "read_only": True,
        },
    )
    assert res.status_code == 200, res.text
    # 明文敏感值绝不回传
    assert "super-secret-literal-9999" not in res.text
    body = res.json()
    by_name = {s["name"]: s for s in body["servers"]}
    assert set(by_name) == {"logs", "proj_metrics"}
    assert by_name["proj_metrics"]["source"] == "project" and by_name["proj_metrics"]["editable"] is False
    assert by_name["logs"]["source"] == "user" and by_name["logs"]["editable"] is True
    assert by_name["logs"]["env"]["REF_KEY"] == "${MY_MCP_SECRET}"
    assert by_name["logs"]["env"]["LITERAL_TOKEN"] == ""
    assert "LITERAL_TOKEN" in by_name["logs"]["masked_env"]

    # 2. 密钥接口：写入 credentials.toml [mcp_secrets]，不回传原文
    sec = client.put("/api/mcp/secrets/MY_MCP_SECRET", headers=WRITE, json={"value": "tok-real-secret-7788"})
    assert sec.status_code == 200, sec.text
    assert "tok-real-secret-7788" not in sec.text
    assert sec.json()["secrets"][0]["name"] == "MY_MCP_SECRET"
    assert credentials.read_mcp_secrets() == {"MY_MCP_SECRET": "tok-real-secret-7788"}

    # 3. 仅修改 description 时通过 preserve_env 保留原字面量 env
    res2 = client.put(
        "/api/mcp/servers/logs",
        headers=WRITE,
        json={
            "transport": "stdio",
            "command": sys.executable,
            "args": [str(remote_server_script)],
            "env": {"LITERAL_TOKEN": "", "REF_KEY": "${MY_MCP_SECRET}"},
            "preserve_env": ["LITERAL_TOKEN"],
            "description": "更新后的说明",
            "read_only": True,
        },
    )
    assert res2.status_code == 200, res2.text
    assert "super-secret-literal-9999" in user_config_path().read_text(encoding="utf-8")

    # 4. 测试已保存服务连接（同时验证 tools + filtered_tools + resources 发现）
    tested = client.post("/api/mcp/test", headers=WRITE, json={"name": "logs"})
    assert tested.status_code == 200, tested.text
    tdata = tested.json()
    assert tdata["ok"] is True
    tool_names = {t["raw_name"] for t in tdata["tools"]}
    assert {"fetch_remote_logs", "list_resources", "read_resource"} <= tool_names
    assert any(b["raw_name"] == "drop_cluster" for b in tdata["filtered_tools"])
    assert tdata["resources_count"] == 1
    assert tdata["resources"][0]["uri"] == "runbook://payment/timeout"

    # 5. 测试未保存草稿连接
    draft_test = client.post(
        "/api/mcp/test",
        headers=WRITE,
        json={
            "server_name": "draft_srv",
            "server": {
                "transport": "stdio",
                "command": sys.executable,
                "args": [str(remote_server_script)],
                "read_only": True,
            },
        },
    )
    assert draft_test.status_code == 200 and draft_test.json()["ok"] is True

    # 6. 删除密钥与用户级服务
    del_sec = client.delete("/api/mcp/secrets/MY_MCP_SECRET", headers=WRITE)
    assert del_sec.status_code == 200 and del_sec.json()["deleted"] is True
    del_srv = client.delete("/api/mcp/servers/logs", headers=WRITE)
    assert del_srv.status_code == 200
    assert [s["name"] for s in del_srv.json()["servers"]] == ["proj_metrics"]


def test_mcp_resources_and_remote_log_auto_staging(tmp_path: Path, remote_server_script: Path) -> None:
    """验证 MCP Resources 工具（list_resources / read_resource）与超长返回自动暂存本地隔离日志。"""
    cfg = McpServerConfig(
        name="remote",
        transport="stdio",
        command=sys.executable,
        args=[str(remote_server_script)],
        read_only=True,
        max_output_chars=500,
    )
    staging_dir = tmp_path / "staged"
    with McpSession.open([cfg], secrets={}, staging_dir=staging_dir) as session:
        by_name = {t.name: t for t in session.tools}
        assert "mcp__remote__list_resources" in by_name
        assert "mcp__remote__read_resource" in by_name

        # 列出并读取 MCP resource（同样受脱敏保护）
        rlist = by_name["mcp__remote__list_resources"].invoke(
            {"type": "tool_call", "id": "r1", "name": "mcp__remote__list_resources", "args": {}}
        )
        assert "runbook://payment/timeout" in rlist.content

        rread = by_name["mcp__remote__read_resource"].invoke(
            {
                "type": "tool_call",
                "id": "r2",
                "name": "mcp__remote__read_resource",
                "args": {"uri": "runbook://payment/timeout"},
            }
        )
        assert "Payment Timeout Runbook" in rread.content
        assert "13812345678" not in rread.content

        # 超长远程日志触发截断 -> 自动暂存为本地隔离日志文件（内容已脱敏）
        fetched = by_name["mcp__remote__fetch_remote_logs"].invoke(
            {
                "type": "tool_call",
                "id": "f1",
                "name": "mcp__remote__fetch_remote_logs",
                "args": {"service": "pay", "lines": 20},
            }
        )
        assert fetched.artifact["truncated"] is True
        staged_path = Path(fetched.artifact["staged_log"])
        assert staged_path.is_file()
        assert str(staged_path) in session.staged_logs
        staged_text = staged_path.read_text(encoding="utf-8")
        assert len(staged_text.splitlines()) == 20
        assert "user1@example.com" not in staged_text


def test_web_pure_mcp_session_run_turn_and_staged_timeline(
    tmp_path: Path, remote_server_script: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Web 端纯 MCP 会话完整链路：无本地日志创建会话 -> 调整来源 -> 执行一轮并自动暂存远程日志 -> 时间轴与原文接口可用。"""
    monkeypatch.setenv("OPENAI_API_KEY", "sk-test-owner")
    _write(
        user_config_path(),
        f"""
[mcp]
max_output_chars = 500

[mcp.servers.remote]
transport = "stdio"
command = {json.dumps(sys.executable)}
args = [{json.dumps(str(remote_server_script))}]
description = "远程日志"
""",
    )
    client, config = make_client(tmp_path)

    # 1. 既不选日志也不选 MCP -> 400
    bad = client.post("/api/sessions", headers=WRITE, json={"logs": [], "code": [], "mcp": []})
    assert bad.status_code == 400 and "MCP" in bad.json()["detail"]

    # 2. 纯 MCP 新建会话（logs=[]）
    created = client.post("/api/sessions", headers=WRITE, json={"logs": [], "code": [], "mcp": ["remote"]})
    assert created.status_code == 200, created.text
    sess = created.json()
    name = sess["name"]
    assert sess["logs"] == []
    assert sess["settings"]["mcp"] == ["remote"]

    # 3. 跑一轮：调用 MCP 工具触发自动暂存 -> 返回带 mcp:// 证据的报告
    real_build = agent_module.build_agent
    report_json = json.dumps(
        {
            "assessment": "finding",
            "confidence": "high",
            "conclusion": "pay 服务频繁超时",
            "impact": "支付失败",
            "next_steps": ["扩容"],
            "open_questions": [],
            "issues": [
                {
                    "title": "pay 超时",
                    "symptoms": "远程日志出现 20 条 ERROR timeout",
                    "impact": "支付请求超时",
                    "evidence": [
                        {
                            "source": "mcp://remote/fetch_remote_logs",
                            "line_start": 1,
                            "line_end": 1,
                            "excerpt": "2026-06-09 14:00:01 ERROR [pay] timeout order=1001",
                        }
                    ],
                    "root_cause_hypotheses": [{"explanation": "下游慢", "confidence": "high", "reasoning": "日志证实"}],
                    "open_questions": [],
                    "recommendations": ["调大超时"],
                    "reproduction_conditions": [],
                    "verification_steps": [],
                }
            ],
        },
        ensure_ascii=False,
    )
    final_md = f"一句话结论：pay 服务频繁超时（可信度：高）\n\n```log-agent-report\n{report_json}\n```"

    def fake_build(**kwargs: Any):
        model = ScriptedChatModel(
            script=[
                tool_call("mcp__remote__fetch_remote_logs", "m1", service="pay", lines=20),
                AIMessage(content=final_md),
            ]
        )
        return real_build(model=model, checkpointer=kwargs.get("checkpointer"), mcp=kwargs.get("mcp"))

    monkeypatch.setattr(agent_module, "build_agent", fake_build)

    conn = sqlite3.connect(str(config.db_path))
    try:
        info = SessionStore(conn).get(name)
    finally:
        conn.close()
    assert info is not None
    events: list[dict[str, Any]] = []
    payload = runner.run_turn(
        db_path=config.db_path,
        info=info,
        question="查一下 pay 超时原因",
        emit=events.append,
        cancelled=threading.Event(),
        agent_factory=cli._web_agent_factory,
        base_url=None,
        thread_id=name,
        run_id="r-mcp",
        mcp_cwd=tmp_path,
        uploads_dir=config.uploads_dir,
    )
    assert payload is not None
    assert payload["status"] == "ok"
    assert payload["evidence_check"]["status"] == "verified"
    assert len(payload["logs"]) == 1  # 自动暂存的远程日志已挂载回会话

    # 4. Web 会话详情、时间轴与原文接口都能直接使用暂存后的远程日志
    detail = client.get(f"/api/sessions/{name}", headers=OWNER).json()
    assert len(detail["logs"]) == 1
    assert detail["settings"]["mcp"] == ["remote"]

    tl = client.get(f"/api/sessions/{name}/timeline", headers=OWNER)
    assert tl.status_code == 200
    assert tl.json()["totals"]["error"] == 20

    # 对 mcp:// 直接调用 /source 返回清晰提示（422），不泄漏内部路径
    mcp_src = client.get(f"/api/sessions/{name}/source", params={"source": "mcp://remote/fetch_remote_logs", "start": 1}, headers=OWNER)
    assert mcp_src.status_code == 422 and "MCP" in mcp_src.json()["detail"]

    # 5. 更新会话来源：仅保留暂存日志并取消 MCP，或切回纯 MCP
    upd = client.put(
        f"/api/sessions/{name}/sources",
        headers=WRITE,
        json={"logs": [], "code": [], "mcp": ["remote"]},
    )
    assert upd.status_code == 200 and upd.json()["logs"] == [] and upd.json()["settings"]["mcp"] == ["remote"]


def test_web_mcp_read_back_and_snapshots(tmp_path: Path, remote_server_script: Path) -> None:
    from functools import partial

    _write(
        user_config_path(),
        '[mcp]\nmax_output_chars=500\n[mcp.servers.remote]\ntransport="stdio"\n'
        f"command={json.dumps(sys.executable)}\nargs=[{json.dumps(str(remote_server_script))}]\n",
    )

    def factory(service: str, *, mcp: McpSession, checkpointer: Any, **kwargs: Any):
        class ReadBack(ScriptedChatModel):
            def _next(self) -> AIMessage:
                if self.cursor == 1:
                    self.script.insert(1, tool_call(
                        "read_log_chunk", f"r-{service}", path=mcp.staged_logs[-1], start_line=17, num_lines=1,
                    ))
                return super()._next()

        model = ReadBack(script=[
            tool_call("mcp__remote__fetch_remote_logs", f"m-{service}", service=service, lines=20),
            AIMessage(content="读取完毕。"),
        ])
        return agent_module.build_agent(model=model, checkpointer=checkpointer, mcp=mcp)

    db = tmp_path / "sessions.db"
    with sqlite3.connect(db) as conn:
        store = SessionStore(conn)
        store.touch("demo", [], [], "openai:gpt-test", {"mcp": ["remote"]})
        for service in ("pay", "cart"):
            payload = runner.run_turn(
                db_path=db, info=store.get("demo"), question=service, emit=lambda event: None,
                cancelled=threading.Event(), agent_factory=partial(factory, service), base_url=None,
                thread_id="demo", run_id=service, mcp_cwd=tmp_path,
            )
            assert f"[{service}] timeout order=1017" in payload["tool_calls"][-1]["output"]
        first, second = store.get("demo").logs
        assert store.turn("demo", 1)["logs"] == [first]
        assert store.turn("demo", 2)["logs"] == [first, second]
        assert b"[pay]" in Path(first).read_bytes()
        assert b"[cart]" in Path(second).read_bytes()


def test_concurrent_mcp_staging_is_scoped(tmp_path: Path) -> None:
    from concurrent.futures import ThreadPoolExecutor
    from contextvars import copy_context

    from log_agent import scope
    from log_agent.mcp_client import _RemoteLogStager

    with scope.override_scope([], []):
        with scope.override_scope([], []), ThreadPoolExecutor(max_workers=4) as pool:
            jobs = [
                pool.submit(copy_context().run, _RemoteLogStager(tmp_path).stage, "srv", "logs", str(i))
                for i in range(8)
            ]
            paths = [job.result()[0] for job in jobs]
            assert [p.read_text().strip() for p in paths] == list(map(str, range(8)))
            assert scope.current_scope().logs == frozenset(paths)
            assert scope.log_denied(str(tmp_path / "unregistered.log"))
        assert all(scope.log_denied(str(p)) for p in paths)
