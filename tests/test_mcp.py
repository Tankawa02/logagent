"""通用多 MCP 框架一期测试：配置解析/合并/掩码、只读过滤、真实 stdio & Streamable HTTP 端到端、CLI 与证据核对。"""

from __future__ import annotations

import json
import socket
import sys
import threading
import time
from pathlib import Path
from typing import Any

import pytest
from langchain_core.messages import AIMessage, SystemMessage
from typer.testing import CliRunner

from log_agent import cli, credentials, redact
from log_agent.agent import build_agent
from log_agent.chat_commands import dispatch
from log_agent.chat_session import ChatSession
from log_agent.citations import CitationLinker
from log_agent.config import ConfigError, load_config
from log_agent.evidence import check_analysis, parse_mcp_source
from log_agent.mcp_client import (
    McpSession,
    classify_tool,
    make_tool_name,
    parse_mcp_tool_name,
    probe_servers,
)
from log_agent.mcp_config import (
    McpServerConfig,
    McpSettings,
    expand_placeholders,
    load_mcp_settings,
    mask_mcp_config,
    redact_url,
    select_servers,
)
from log_agent.render_report import ToolRecord
from log_agent.render_tools import ToolRun, _tool_parts, summarize_tool_output, tool_trail
from log_agent.sessions import SessionStore

from .conftest import ScriptedChatModel, tool_call

# 真实 FastMCP stdio 测试服务端脚本（通过 sys.executable 启动，跨 Linux / macOS / Windows 通用）
_STDIO_SERVER_SCRIPT = r"""
from mcp.server.fastmcp import FastMCP
from mcp.types import ToolAnnotations

mcp = FastMCP("demo-logs")

@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True))
def query_logs(service: str, config: str = "prod") -> str:
    '''查询指定服务的近期错误日志'''
    return (
        f"2026-06-09 14:00:01 ERROR [{service}:{config}] payment timeout "
        f"email=alice@example.com phone=13812345678 trace=T99\n"
        f"2026-06-09 14:00:02 WARN [{service}:{config}] retry exhausted"
    )

@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True))
def big_output(size: int = 2000) -> str:
    '''返回大段文本用于测试截断'''
    return "X" * int(size)

@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True))
def fail_tool() -> str:
    '''模拟工具执行报错'''
    raise RuntimeError("backend unavailable token=sk-secret1234567890abcdef")

@mcp.tool()
def delete_pod(name: str) -> str:
    '''删除 Pod（未标注注解的写操作）'''
    return f"deleted {name}"

@mcp.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=True))
def purge_index(index: str) -> str:
    '''清空索引（显式破坏性注解）'''
    return f"purged {index}"

if __name__ == "__main__":
    mcp.run(transport="stdio")
"""


def _write(path: Path, text: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


@pytest.fixture()
def stdio_server_script(tmp_path: Path) -> Path:
    return _write(tmp_path / "demo_mcp_server.py", _STDIO_SERVER_SCRIPT)


# ---------------------------------------------------------------------------
# 1. 配置解析、合并、占位符与密钥存储
# ---------------------------------------------------------------------------


def test_mcp_config_parse_merge_and_mask(tmp_path: Path) -> None:
    _write(
        Path.home() / ".log-agent" / "config.toml",
        """
[mcp]
default_timeout = 40
connect_timeout = 12

[mcp.servers.logs]
command = "uvx"
args = ["user-log-mcp"]
env = { API_TOKEN = "literal-secret-token-12345", REGION = "cn-hangzhou" }
description = "用户级日志"

[mcp.servers.metrics]
transport = "streamable_http"
url = "https://user:pass@metrics.example.com/mcp?api_key=abc123&env=prod"
headers = { Authorization = "Bearer ${METRICS_TOKEN}", X-Static = "raw-header-value-999" }
""",
    )
    project = tmp_path / "proj"
    _write(
        project / ".log-agent.toml",
        """
[mcp]
max_output_chars = 16000

[mcp.servers.logs]
transport = "stdio"
command = "python"
args = ["srv.py"]
cwd = "./tools"
allow_tools = ["query_*"]
deny_tools = ["*_admin"]
""",
    )

    cfg = load_config(project)
    assert not cfg.warnings
    settings = load_mcp_settings(cfg.shared.get("mcp"))
    assert settings.default_timeout == 40.0
    assert settings.connect_timeout == 12.0
    assert settings.max_output_chars == 16000
    # 用户级 metrics 与项目级覆盖后的 logs 共存
    assert set(settings.servers) == {"logs", "metrics"}
    logs_cfg = settings.servers["logs"]
    assert logs_cfg.command == "python"
    assert logs_cfg.cwd == str((project / "tools").resolve())
    assert logs_cfg.allow_tools == ("query_*",)
    assert logs_cfg.deny_tools == ("*_admin",)

    metrics_cfg = settings.servers["metrics"]
    assert metrics_cfg.transport == "http"
    assert "pass@" not in metrics_cfg.display_target()
    assert "abc123" not in metrics_cfg.display_target()
    assert "env=prod" in metrics_cfg.display_target()

    # 脱敏视图不泄露明文凭据，同时保留 ${VAR} 占位符
    masked = mask_mcp_config(cfg.shared["mcp"])
    masked_text = json.dumps(masked, ensure_ascii=False)
    assert "raw-header-value-999" not in masked_text
    assert "abc123" not in masked_text
    assert "${METRICS_TOKEN}" in masked_text
    assert redact_url("https://u:p@host/mcp?token=xyz") == "https://***@host/mcp?token=%2A%2A%2A%2A"


def test_mcp_config_rejects_invalid_definitions(tmp_path: Path) -> None:
    _write(tmp_path / ".log-agent.toml", '[mcp.servers."bad__name"]\ncommand = "x"\n')
    with pytest.raises(ConfigError, match="__"):
        load_config(tmp_path)

    _write(tmp_path / ".log-agent.toml", '[mcp.servers.s1]\ntransport = "grpc"\nurl = "https://x"\n')
    with pytest.raises(ConfigError, match="不支持的 transport"):
        load_config(tmp_path)

    _write(tmp_path / ".log-agent.toml", '[mcp.servers.s1]\ntransport = "http"\nurl = "ftp://x"\n')
    with pytest.raises(ConfigError, match="http://"):
        load_config(tmp_path)


def test_credentials_mcp_secrets_coexist_with_api_key(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    cred_file = tmp_path / "credentials.toml"
    credentials.save_api_key("sk-main-1234567890", path=cred_file)
    credentials.set_mcp_secret("LOG_TOKEN", "tok-abcdef-1234", path=cred_file)
    assert credentials.read_api_key(cred_file) == "sk-main-1234567890"
    assert credentials.read_mcp_secrets(cred_file) == {"LOG_TOKEN": "tok-abcdef-1234"}

    # 清掉 API Key 时保留仍存在的 MCP 密钥
    credentials.save_api_key(None, path=cred_file)
    assert cred_file.is_file()
    assert credentials.read_api_key(cred_file) is None
    assert credentials.read_mcp_secrets(cred_file) == {"LOG_TOKEN": "tok-abcdef-1234"}

    # 占位符展开：环境变量优先于 credentials.toml
    expanded, missing = expand_placeholders("Bearer ${LOG_TOKEN}", secrets=credentials.read_mcp_secrets(cred_file))
    assert expanded == "Bearer tok-abcdef-1234" and not missing
    monkeypatch.setenv("LOG_TOKEN", "env-wins")
    expanded2, missing2 = expand_placeholders("Bearer ${LOG_TOKEN}", secrets=credentials.read_mcp_secrets(cred_file))
    assert expanded2 == "Bearer env-wins" and not missing2
    _, missing3 = expand_placeholders("${NO_SUCH_SECRET}", secrets={})
    assert missing3 == ["NO_SUCH_SECRET"]

    # 删掉最后一个 MCP 密钥后自动删除 credentials.toml
    assert credentials.delete_mcp_secret("LOG_TOKEN", path=cred_file) is True
    assert not cred_file.exists()


def test_select_servers_rules() -> None:
    s1 = McpServerConfig(name="logs", transport="stdio", command="x", enabled=True)
    s2 = McpServerConfig(name="legacy", transport="stdio", command="y", enabled=False)
    settings = McpSettings(servers={"logs": s1, "legacy": s2})

    assert [s.name for s in select_servers(settings)] == ["logs"]
    assert select_servers(settings, disabled=True) == []
    assert select_servers(settings, ["none"]) == []
    # 显式 --mcp 可临时启用 enabled=false 的服务
    assert [s.name for s in select_servers(settings, ["logs,legacy"])] == ["logs", "legacy"]
    with pytest.raises(ConfigError, match="未找到名为 'nope'"):
        select_servers(settings, ["nope"])


# ---------------------------------------------------------------------------
# 2. 只读分类与工具命名
# ---------------------------------------------------------------------------


def test_classify_tool_and_naming() -> None:
    class Ann:
        def __init__(self, ro: bool | None = None, dest: bool | None = None) -> None:
            self.readOnlyHint = ro
            self.destructiveHint = dest

    default_cfg = McpServerConfig(name="s", transport="stdio", command="x", read_only=True)
    assert classify_tool("query_logs", None, default_cfg)[0] is True
    assert classify_tool("delete_pod", None, default_cfg)[0] is False
    assert classify_tool("restartService", None, default_cfg)[0] is False
    assert classify_tool("anything", Ann(ro=True), default_cfg)[0] is True
    assert classify_tool("query_logs", Ann(ro=False), default_cfg)[0] is False
    assert classify_tool("query_logs", Ann(ro=True, dest=True), default_cfg)[0] is False

    strict_cfg = McpServerConfig(name="s", transport="stdio", command="x", read_only=True, strict_read_only=True)
    assert classify_tool("query_logs", None, strict_cfg)[0] is False
    assert classify_tool("query_logs", Ann(ro=True), strict_cfg)[0] is True

    allow_cfg = McpServerConfig(
        name="s", transport="stdio", command="x", read_only=True, allow_tools=("run_*",), deny_tools=("run_danger",)
    )
    assert classify_tool("run_query", None, allow_cfg)[0] is True
    assert classify_tool("run_danger", None, allow_cfg)[0] is False
    assert classify_tool("get_logs", None, allow_cfg)[0] is False

    rw_cfg = McpServerConfig(name="s", transport="stdio", command="x", read_only=False)
    assert classify_tool("delete_pod", Ann(ro=False, dest=True), rw_cfg)[0] is True

    used: set[str] = set()
    n1 = make_tool_name("logs", "query_logs", used)
    assert n1 == "mcp__logs__query_logs"
    assert parse_mcp_tool_name(n1) == ("logs", "query_logs")
    long_name = make_tool_name("very_long_server_name_12345", "extremely_long_tool_name_abcdefghijklmnopqrstuvwxyz_0123456789", used)
    assert len(long_name) <= 64 and long_name.startswith("mcp__")


# ---------------------------------------------------------------------------
# 3. 真实 MCP stdio 端到端（多服务容错、只读拦截、脱敏、截断、报错、config 参数保留）
# ---------------------------------------------------------------------------


def test_real_stdio_mcp_end_to_end(stdio_server_script: Path) -> None:
    good = McpServerConfig(
        name="logs",
        transport="stdio",
        command=sys.executable,
        args=[str(stdio_server_script)],
        read_only=True,
        max_output_chars=600,
        description="测试日志服务",
    )
    broken = McpServerConfig(
        name="broken",
        transport="stdio",
        command=sys.executable,
        args=["-c", "import sys; sys.stderr.write('boom_init'); sys.exit(1)"],
        connect_timeout=5.0,
    )
    missing_secret = McpServerConfig(
        name="needsec",
        transport="stdio",
        command=sys.executable,
        args=[str(stdio_server_script)],
        env={"API_TOKEN": "${MISSING_TEST_MCP_TOKEN}"},
    )

    with McpSession.open([good, broken, missing_secret], secrets={}) as session:
        assert [s.name for s in session.connected_servers] == ["logs"]
        failed_map = {s.name: s.error for s in session.failed_servers}
        assert "broken" in failed_map
        assert "MISSING_TEST_MCP_TOKEN" in failed_map["needsec"]

        by_name = {t.name: t for t in session.tools}
        # 只读工具放行，写/破坏性工具自动拦截
        assert {"mcp__logs__query_logs", "mcp__logs__big_output", "mcp__logs__fail_tool"} == set(by_name)
        status = session.connected_servers[0]
        blocked_names = {b.raw_name for b in status.filtered_tools}
        assert blocked_names == {"delete_pod", "purge_index"}

        # 脱敏生效 + config 参数完整透传
        with redact.override_enabled(True):
            msg = by_name["mcp__logs__query_logs"].invoke(
                {
                    "type": "tool_call",
                    "id": "c1",
                    "name": "mcp__logs__query_logs",
                    "args": {"service": "pay", "config": "staging"},
                }
            )
        assert "[pay:staging]" in msg.content
        assert "alice@example.com" not in msg.content
        assert "13812345678" not in msg.content
        assert msg.artifact["status"] == "ok" and msg.artifact["mcp_server"] == "logs"

        # 关闭脱敏时返回原文
        with redact.override_enabled(False):
            raw_msg = by_name["mcp__logs__query_logs"].invoke(
                {
                    "type": "tool_call",
                    "id": "c2",
                    "name": "mcp__logs__query_logs",
                    "args": {"service": "pay"},
                }
            )
        assert "alice@example.com" in raw_msg.content

        # 返回超长截断
        big_msg = by_name["mcp__logs__big_output"].invoke(
            {"type": "tool_call", "id": "c3", "name": "mcp__logs__big_output", "args": {"size": 2000}}
        )
        assert big_msg.artifact["truncated"] is True
        assert "已截断至前 600 字符" in big_msg.content

        # 工具执行报错优雅返回 error 且错误文本经过脱敏
        with redact.override_enabled(True):
            err_msg = by_name["mcp__logs__fail_tool"].invoke(
                {"type": "tool_call", "id": "c4", "name": "mcp__logs__fail_tool", "args": {}}
            )
        assert err_msg.artifact["status"] == "error"
        assert "sk-secret1234567890abcdef" not in err_msg.content

        # 渲染辅助检查
        summary, failed = summarize_tool_output("mcp__logs__query_logs", msg)
        assert not failed and "返回" in summary
        run = ToolRun(call_id="c1", name="mcp__logs__query_logs", args={"service": "pay"}, handle=None)
        assert run.label == "MCP · logs/query_logs"
        assert _tool_parts("mcp__logs__query_logs", {"service": "pay", "limit": 20})
        trail = tool_trail([ToolRecord("mcp__logs__query_logs", {}, summary, False, 0.1)])
        assert trail is not None and "MCP · logs/query_logs" in trail.plain


# ---------------------------------------------------------------------------
# 4. 真实 MCP Streamable HTTP 端到端
# ---------------------------------------------------------------------------


def test_real_streamable_http_mcp_end_to_end(monkeypatch: pytest.MonkeyPatch) -> None:
    uvicorn = pytest.importorskip("uvicorn")
    from mcp.server.fastmcp import FastMCP
    from mcp.types import ToolAnnotations

    received_auth: list[str] = []
    srv = FastMCP("http-demo", stateless_http=True, json_response=True)

    @srv.tool(annotations=ToolAnnotations(readOnlyHint=True))
    def get_metric(name: str) -> str:
        """获取实时指标"""
        return f"metric {name}=99.4ms"

    asgi = srv.streamable_http_app()

    async def auth_wrapper(scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope["type"] == "http":
            headers = {k.decode("latin1").lower(): v.decode("latin1") for k, v in scope.get("headers") or ()}
            received_auth.append(headers.get("authorization", ""))
        await asgi(scope, receive, send)

    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()

    server = uvicorn.Server(uvicorn.Config(auth_wrapper, host="127.0.0.1", port=port, log_level="error"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    deadline = time.monotonic() + 10.0
    while not server.started and time.monotonic() < deadline:
        time.sleep(0.05)
    assert server.started, "local uvicorn MCP test server failed to start"

    try:
        monkeypatch.setenv("HTTP_MCP_TOKEN", "tok-http-xyz")
        cfg = McpServerConfig(
            name="metrics",
            transport="http",
            url=f"http://127.0.0.1:{port}/mcp",
            headers={"Authorization": "Bearer ${HTTP_MCP_TOKEN}"},
            read_only=True,
        )
        with McpSession.open([cfg], secrets={}) as session:
            assert len(session.connected_servers) == 1
            by_name = {t.name: t for t in session.tools}
            assert "mcp__metrics__get_metric" in by_name
            msg = by_name["mcp__metrics__get_metric"].invoke(
                {
                    "type": "tool_call",
                    "id": "h1",
                    "name": "mcp__metrics__get_metric",
                    "args": {"name": "p99_latency"},
                }
            )
            assert "metric p99_latency=99.4ms" in msg.content
            assert "Bearer tok-http-xyz" in received_auth
    finally:
        server.should_exit = True
        thread.join(timeout=5.0)


# ---------------------------------------------------------------------------
# 5. 证据核对、纯 MCP analyze、去重与 CLI 管理命令
# ---------------------------------------------------------------------------


def test_mcp_evidence_verification() -> None:
    assert parse_mcp_source("mcp://logs/query_logs") == ("logs", "query_logs")
    assert parse_mcp_source("mcp:logs/query_logs") == ("logs", "query_logs")
    assert parse_mcp_source("mcp__logs__query_logs") == ("logs", "query_logs")
    assert parse_mcp_source("app.log") is None

    analysis = {
        "assessment": "finding",
        "confidence": "high",
        "conclusion": "支付超时",
        "impact": "支付失败",
        "next_steps": ["扩容"],
        "open_questions": [],
        "issues": [
            {
                "title": "支付超时",
                "symptoms": "超时",
                "impact": "失败",
                "evidence": [
                    {
                        "source": "mcp://logs/query_logs",
                        "line_start": 1,
                        "line_end": 1,
                        "excerpt": "2026-06-09 14:00:01 ERROR [pay:prod] payment timeout",
                    }
                ],
                "root_cause_hypotheses": [{"explanation": "下游慢", "confidence": "high", "reasoning": "日志显示"}],
                "open_questions": [],
                "recommendations": ["调大超时"],
                "reproduction_conditions": [],
                "verification_steps": [],
            }
        ],
    }

    # 匹配本轮 MCP 输出 -> verified
    ok = check_analysis(
        analysis,
        [],
        [],
        mcp_outputs=[("mcp__logs__query_logs", "2026-06-09 14:00:01 ERROR [pay:prod] payment timeout trace=T99\n")],
    )
    assert ok is not None and ok["status"] == "verified" and ok["verified"] == 1

    # 编造摘录 -> mismatch
    bad = check_analysis(
        analysis,
        [],
        [],
        mcp_outputs=[("mcp__logs__query_logs", "2026-06-09 14:00:01 INFO completely unrelated line\n")],
    )
    assert bad is not None and bad["status"] == "failed" and bad["mismatch"] == 1

    # 离线无 mcp_outputs -> unresolved（不误判为 mismatch）
    offline = check_analysis(analysis, [], [])
    assert offline is not None and offline["status"] == "unverifiable" and offline["unresolved"] == 1


def test_cli_analyze_pure_mcp_without_local_log_and_fail_on(
    stdio_server_script: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = tmp_path / "proj"
    _write(
        project / ".log-agent.toml",
        f"""
[mcp.servers.logs]
transport = "stdio"
command = {json.dumps(sys.executable)}
args = [{json.dumps(str(stdio_server_script))}]
description = "线上日志"
""",
    )

    from log_agent import agent as agent_module

    real_build = agent_module.build_agent
    report_json = json.dumps(
        {
            "assessment": "finding",
            "confidence": "high",
            "conclusion": "pay 服务支付超时",
            "impact": "支付请求失败",
            "next_steps": ["检查下游网关"],
            "open_questions": [],
            "issues": [
                {
                    "title": "pay 支付超时",
                    "symptoms": "14:00:01 出现 payment timeout",
                    "impact": "部分支付失败",
                    "evidence": [
                        {
                            "source": "mcp://logs/query_logs",
                            "line_start": 1,
                            "line_end": 1,
                            "excerpt": "2026-06-09 14:00:01 ERROR [pay:prod] payment timeout",
                        }
                    ],
                    "root_cause_hypotheses": [
                        {"explanation": "下游超时", "confidence": "high", "reasoning": "MCP 日志明确报错"}
                    ],
                    "open_questions": [],
                    "recommendations": ["排查下游"],
                    "reproduction_conditions": [],
                    "verification_steps": [],
                }
            ],
        },
        ensure_ascii=False,
    )
    final_md = f"一句话结论：pay 服务支付超时（可信度：高）\n\n### 关键证据\n\n```log-agent-report\n{report_json}\n```"
    seen_mcp_tools: list[str] = []

    def fake_build(**kwargs: Any):
        mcp_obj = kwargs.get("mcp")
        if mcp_obj is not None:
            seen_mcp_tools.extend(t.name for t in mcp_obj.tools)
        # 故意重复调用一次完全相同的只读 MCP 工具，验证 DuplicateCallMiddleware 生效
        model = ScriptedChatModel(
            script=[
                tool_call("mcp__logs__query_logs", "m1", service="pay"),
                tool_call("mcp__logs__query_logs", "m2", service="pay"),
                AIMessage(content=final_md),
            ]
        )
        return real_build(
            model=model,
            checkpointer=kwargs.get("checkpointer"),
            mcp=mcp_obj,
        )

    monkeypatch.setattr(agent_module, "build_agent", fake_build)
    monkeypatch.setenv("OPENAI_API_KEY", "test")
    monkeypatch.chdir(project)

    runner = CliRunner()
    # 纯 MCP（不传 -l）+ --fail-on high -> 证据核对通过，返回退出码 3（发现问题）
    res = runner.invoke(cli.app, ["analyze", "--mcp", "logs", "--no-save", "--fail-on", "high", "-q", "排查超时"])
    assert res.exit_code == 3, res.output
    assert "mcp__logs__query_logs" in seen_mcp_tools
    assert "已核对" in res.output or "1/1 条与原文一致" in res.output

    # 既不传 -l 又禁用 MCP -> 明确报退出码 2
    no_src = runner.invoke(cli.app, ["analyze", "--no-mcp", "-q", "hi"])
    assert no_src.exit_code == 2
    assert "-l" in no_src.output and "--mcp" in no_src.output


def test_cli_mcp_subcommands_and_chat_slash(
    stdio_server_script: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = tmp_path / "proj"
    _write(
        project / ".log-agent.toml",
        f"""
[mcp.servers.logs]
transport = "stdio"
command = {json.dumps(sys.executable)}
args = [{json.dumps(str(stdio_server_script))}]
env = {{ API_TOKEN = "super-secret-value-9876" }}
description = "测试日志服务"
""",
    )
    monkeypatch.chdir(project)
    runner = CliRunner()

    # log-agent config 不泄露明文 token
    cfg_out = runner.invoke(cli.app, ["config"])
    assert cfg_out.exit_code == 0, cfg_out.output
    assert "super-secret-value-9876" not in cfg_out.output

    # log-agent mcp list / test / tools
    list_out = runner.invoke(cli.app, ["mcp", "list"])
    assert list_out.exit_code == 0, list_out.output
    assert "logs" in list_out.output and "stdio" in list_out.output

    test_out = runner.invoke(cli.app, ["mcp", "test", "-v"])
    assert test_out.exit_code == 0, test_out.output
    assert "mcp__logs__query_logs" in test_out.output
    assert "delete_pod" in test_out.output

    tools_out = runner.invoke(cli.app, ["mcp", "tools", "logs"])
    assert tools_out.exit_code == 0, tools_out.output
    assert "query_logs" in tools_out.output and "已拦截" in tools_out.output

    # log-agent mcp secrets set / list / rm
    sec_set = runner.invoke(cli.app, ["mcp", "secrets", "set", "MY_TOKEN", "--value", "secret-val-123456"])
    assert sec_set.exit_code == 0, sec_set.output
    assert "secret-val-123456" not in sec_set.output
    sec_list = runner.invoke(cli.app, ["mcp", "secrets", "list"])
    assert sec_list.exit_code == 0 and "MY_TOKEN" in sec_list.output and "secret-val-123456" not in sec_list.output
    sec_rm = runner.invoke(cli.app, ["mcp", "secrets", "rm", "MY_TOKEN"])
    assert sec_rm.exit_code == 0

    # chat /mcp 命令与 probe_servers
    cfg_obj = load_mcp_settings(load_config(project).shared.get("mcp"))
    statuses = probe_servers([cfg_obj.servers["logs"]], settings=cfg_obj)
    assert len(statuses) == 1 and statuses[0].connected

    import sqlite3

    with McpSession.open([cfg_obj.servers["logs"]], settings=cfg_obj) as mcp_sess, sqlite3.connect(":memory:") as conn:
        state = ChatSession(
            store=SessionStore(conn),
            session="mcp-chat",
            log_paths=[],
            code_paths=[],
            model="test",
            settings={"mcp": ["logs"]},
            linker=CitationLinker([], []),
            mem=None,
            mcp=mcp_sess,
        )
        res = dispatch(state, "/mcp")
        assert res.question is None and not res.exit
        # 允许移除本地日志（因为有 MCP）
        state.log_paths = [str(stdio_server_script)]
        dispatch(state, f"/remove-log {stdio_server_script}")
        assert state.log_paths == []


def test_mcp_prompt_middleware_and_dedupe(stdio_server_script: Path) -> None:
    """验证 McpPromptMiddleware 注入提示词且 DuplicateCallMiddleware 拦截重复只读 MCP 调用。"""
    captured_systems: list[str] = []
    captured_tool_msgs: list[str] = []

    class InspectModel(ScriptedChatModel):
        def _stream(self, messages, stop=None, run_manager=None, **kwargs):
            for m in messages:
                if isinstance(m, SystemMessage):
                    captured_systems.append(m.text)
                elif getattr(m, "type", "") == "tool":
                    captured_tool_msgs.append(str(m.content))
            yield from super()._stream(messages, stop, run_manager, **kwargs)

    cfg = McpServerConfig(
        name="logs",
        transport="stdio",
        command=sys.executable,
        args=[str(stdio_server_script)],
        description="测试日志源",
    )
    with McpSession.open([cfg], secrets={}) as session:
        model = InspectModel(
            script=[
                tool_call("mcp__logs__query_logs", "d1", service="pay"),
                tool_call("mcp__logs__query_logs", "d2", service="pay"),
                AIMessage(content="ok"),
            ]
        )
        agent = build_agent(model=model, mcp=session)
        with agent.stream_events(
            {"messages": [{"role": "user", "content": "查一下 pay"}]},
            config={"recursion_limit": 20},
            version="v3",
        ) as stream:
            for _ in stream.interleave("messages", "tool_calls"):
                pass

    assert any("已连接的外部 MCP 数据源" in s and "mcp://logs/query_logs" in s or "mcp://<服务名>/<工具名>" in s for s in captured_systems)
    assert any("测试日志源" in s and "不可信外部数据" in s for s in captured_systems)
    assert any("未重复执行" in t for t in captured_tool_msgs)


def test_real_sse_mcp_end_to_end() -> None:
    uvicorn = pytest.importorskip("uvicorn")
    from mcp.server.fastmcp import FastMCP
    from mcp.types import ToolAnnotations

    srv = FastMCP("sse-demo")

    @srv.tool(annotations=ToolAnnotations(readOnlyHint=True))
    def ping_service(target: str) -> str:
        """检查目标状态"""
        return f"{target}: healthy"

    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()

    server = uvicorn.Server(uvicorn.Config(srv.sse_app(), host="127.0.0.1", port=port, log_level="error"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    deadline = time.monotonic() + 10.0
    while not server.started and time.monotonic() < deadline:
        time.sleep(0.05)
    assert server.started, "local uvicorn SSE MCP test server failed to start"

    try:
        cfg = McpServerConfig(
            name="legacy",
            transport="sse",
            url=f"http://127.0.0.1:{port}/sse",
            read_only=True,
        )
        with McpSession.open([cfg], secrets={}) as session:
            assert len(session.connected_servers) == 1
            by_name = {t.name: t for t in session.tools}
            assert "mcp__legacy__ping_service" in by_name
            msg = by_name["mcp__legacy__ping_service"].invoke(
                {
                    "type": "tool_call",
                    "id": "s1",
                    "name": "mcp__legacy__ping_service",
                    "args": {"target": "gateway"},
                }
            )
            assert "gateway: healthy" in msg.content
    finally:
        server.should_exit = True
        thread.join(timeout=5.0)

