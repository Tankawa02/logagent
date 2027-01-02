"""Google Gemini（langchain-google-genai）提供商支持：配置、凭据、模型构造、探活、错误翻译与 CLI。"""

from __future__ import annotations

import os
import stat
import sys
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from langchain_core.messages import AIMessage
from typer.testing import CliRunner

from log_agent import cli, credentials, netguard, pricing, probe
from log_agent.agent import _resolve_chat_model
from log_agent.diagnostics import configuration_checks, safe_config_value
from log_agent.providers import (
    is_google_model,
    normalize_model_id,
    split_google_base_url,
    strip_provider,
)
from log_agent.web import workspace

from .conftest import ScriptedChatModel

GOOGLE_KEY = "AIzaSyTestKey0123456789abcdef"
OPENAI_KEY = "sk-test-0123456789abcdef"


@pytest.fixture(autouse=True)
def _clean_provider_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("OPENAI_API_KEY", "OPENAI_BASE_URL", "GOOGLE_API_KEY", "GEMINI_API_KEY", "GOOGLE_BASE_URL", "LOG_AGENT_MODEL"):
        monkeypatch.setenv(name, "x")
        monkeypatch.delenv(name)
    with workspace._models_lock:
        workspace._models_cache.clear()


@pytest.mark.parametrize(
    ("raw", "expected", "google", "bare"),
    [
        ("google_genai:gemini-2.5-pro", "google_genai:gemini-2.5-pro", True, "gemini-2.5-pro"),
        ("google:gemini-2.5-flash", "google_genai:gemini-2.5-flash", True, "gemini-2.5-flash"),
        ("gemini:models/gemini-2.5-pro", "google_genai:gemini-2.5-pro", True, "gemini-2.5-pro"),
        ("gemini-2.5-flash", "google_genai:gemini-2.5-flash", True, "gemini-2.5-flash"),
        ("models/gemini-2.0-flash", "google_genai:gemini-2.0-flash", True, "gemini-2.0-flash"),
        ("openai:gpt-4.1", "openai:gpt-4.1", False, "gpt-4.1"),
        ("gpt-4.1", "openai:gpt-4.1", False, "gpt-4.1"),
        ("anthropic:claude-sonnet-4", "anthropic:claude-sonnet-4", False, "claude-sonnet-4"),
    ],
)
def test_provider_normalization(raw: str, expected: str, google: bool, bare: str) -> None:
    assert normalize_model_id(raw) == expected
    assert is_google_model(raw) is google
    assert strip_provider(raw) == bare


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        (None, (None, None)),
        ("", (None, None)),
        ("   ", (None, None)),
        ("https://gw.example.com", ("https://gw.example.com", None)),
        ("https://gw.example.com/", ("https://gw.example.com", None)),
        ("https://gw.example.com/v1beta", ("https://gw.example.com", "v1beta")),
        ("https://gw.example.com/v1beta/", ("https://gw.example.com", "v1beta")),
        ("https://gw.example.com/gemini/v1", ("https://gw.example.com/gemini", "v1")),
        ("https://gw.example.com/gemini/v1alpha", ("https://gw.example.com/gemini", "v1alpha")),
        ("https://gw.example.com/gemini", ("https://gw.example.com/gemini", None)),
    ],
)
def test_split_google_base_url(raw: str | None, expected: tuple[str | None, str | None]) -> None:
    assert split_google_base_url(raw) == expected


def test_credentials_store_openai_and_google_independently() -> None:
    credentials.save_api_key(OPENAI_KEY)
    credentials.save_google_api_key(GOOGLE_KEY)
    credentials.set_mcp_secret("TOKEN_A", "secret-val")

    assert credentials.read_api_key() == OPENAI_KEY
    assert credentials.read_google_api_key() == GOOGLE_KEY
    assert credentials.read_mcp_secrets() == {"TOKEN_A": "secret-val"}
    if sys.platform != "win32":
        assert stat.S_IMODE(credentials.credentials_path().stat().st_mode) == 0o600

    # 清掉 OpenAI Key 时不应影响 Google Key 与 MCP 密钥
    credentials.save_api_key(None)
    assert credentials.read_api_key() is None
    assert credentials.read_google_api_key() == GOOGLE_KEY
    assert credentials.read_mcp_secrets() == {"TOKEN_A": "secret-val"}

    # 加载进环境变量
    credentials.load_into_environment()
    assert os.environ.get("OPENAI_API_KEY") is None
    assert os.environ.get("GOOGLE_API_KEY") == GOOGLE_KEY
    assert credentials.google_key_source() == "file"

    # 清除剩余凭据后自动删除凭据文件
    credentials.save_google_api_key(None)
    credentials.delete_mcp_secret("TOKEN_A")
    assert not credentials.credentials_path().exists()


def test_credentials_load_respects_gemini_api_key_env(monkeypatch: pytest.MonkeyPatch) -> None:
    credentials.save_google_api_key(GOOGLE_KEY)
    monkeypatch.setenv("GEMINI_API_KEY", "AIza-from-gemini-env-123456")
    credentials.load_into_environment()
    # GEMINI_API_KEY 已存在时不覆盖 GOOGLE_API_KEY
    assert "GOOGLE_API_KEY" not in os.environ
    assert credentials.google_key_source() == "env"
    assert credentials.google_key_env_name() == "GEMINI_API_KEY"


def test_resolve_chat_model_builds_google_genai_with_custom_url_and_retries() -> None:
    from langchain_google_genai import ChatGoogleGenerativeAI

    llm = _resolve_chat_model(
        "google_genai:gemini-2.5-pro",
        base_url="https://openai.example.com/v1",
        google_base_url="https://gemini-gw.example.com/proxy/v1beta",
        api_key=GOOGLE_KEY,
        timeout=45.0,
        retries=3,
    )
    assert isinstance(llm, ChatGoogleGenerativeAI)
    assert llm.model == "gemini-2.5-pro"
    assert llm.base_url == "https://gemini-gw.example.com/proxy"
    assert llm.api_version == "v1beta"
    assert llm.timeout == 45.0
    assert llm.max_retries == 4  # 1 次首次请求 + 3 次重试

    # 确认发出的请求路径不会出现 /v1beta/v1beta 双拼
    req = llm.client._api_client._build_request("post", "models/gemini-2.5-pro:generateContent", {}, None)
    assert req.url == "https://gemini-gw.example.com/proxy/v1beta/models/gemini-2.5-pro:generateContent"

    # retries=0 映射为 attempts=1（不重试）
    no_retry = _resolve_chat_model("gemini:gemini-2.5-flash", None, api_key=GOOGLE_KEY, timeout=15.0, retries=0)
    assert isinstance(no_retry, ChatGoogleGenerativeAI)
    assert no_retry.model == "gemini-2.5-flash"
    assert no_retry.max_retries == 1


def test_probe_ping_google_uses_max_output_tokens_and_model_version() -> None:
    seen: list[dict[str, Any]] = []

    class FakeGoogleChat:
        def invoke(self, prompt: str, **kwargs: Any) -> AIMessage:
            seen.append(kwargs)
            return AIMessage(content="ok", response_metadata={"model_version": "gemini-2.5-pro-001"})

    result = probe.ping("google_genai:gemini-2.5-pro", None, chat_model=FakeGoogleChat())
    assert result.ok is True
    assert result.served_model == "gemini-2.5-pro-001"
    assert seen == [{"max_output_tokens": 16}]


def test_probe_list_google_models_filters_and_strips_prefix(monkeypatch: pytest.MonkeyPatch) -> None:
    import google.genai

    captured: dict[str, Any] = {}

    class FakeModels:
        def list(self):
            return [
                SimpleNamespace(name="models/gemini-2.5-pro", supported_actions=["generateContent"]),
                SimpleNamespace(name="models/gemini-2.5-flash", supported_actions=["generateContent", "countTokens"]),
                SimpleNamespace(name="models/text-embedding-004", supported_actions=["embedContent"]),
                SimpleNamespace(name="models/imagen-3.0-generate-002", supported_actions=["generateContent"]),
                SimpleNamespace(name="models/gemini-2.5-flash-tts", supported_actions=["generateContent"]),
            ]

    class FakeClient:
        def __init__(self, *, api_key: str, http_options: Any) -> None:
            captured["api_key"] = api_key
            captured["base_url"] = http_options.base_url
            captured["api_version"] = http_options.api_version
            self.models = FakeModels()

    monkeypatch.setattr(google.genai, "Client", FakeClient)
    monkeypatch.setenv("GOOGLE_API_KEY", GOOGLE_KEY)

    items = probe.list_google_models("https://gemini-gw.example.com/v1beta")
    assert items == ["gemini-2.5-flash", "gemini-2.5-pro"]
    assert captured == {
        "api_key": GOOGLE_KEY,
        "base_url": "https://gemini-gw.example.com",
        "api_version": "v1beta",
    }


def test_probe_list_google_models_falls_back_to_http_on_v1_openai_proxy() -> None:
    """自定义中转网关 /v1beta/models 404 但 /v1/models 返回 OpenAI 格式时，兜底拉出 Gemini 模型并过滤非 Gemini 项。"""
    import json
    import threading
    from http.server import BaseHTTPRequestHandler, HTTPServer

    class ProxyHandler(BaseHTTPRequestHandler):
        def log_message(self, *args: Any) -> None:
            pass

        def do_GET(self) -> None:
            if self.path.startswith("/v1/models"):
                if self.headers.get("Authorization") != f"Bearer {GOOGLE_KEY}":
                    self.send_response(401)
                    self.end_headers()
                    return
                body = json.dumps({
                    "object": "list",
                    "data": [
                        {"id": "gpt-4.1"},
                        {"id": "gemini-2.5-pro"},
                        {"id": "models/gemini-2.5-flash"},
                        {"id": "gemini-embedding-001"},
                    ],
                }).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(404)
            self.end_headers()

    srv = HTTPServer(("127.0.0.1", 0), ProxyHandler)
    port = srv.server_address[1]
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    try:
        items = probe.list_google_models(f"http://127.0.0.1:{port}/v1beta", api_key=GOOGLE_KEY, timeout=5.0)
        assert items == ["gemini-2.5-flash", "gemini-2.5-pro"]
    finally:
        srv.shutdown()


def test_probe_list_google_models_falls_back_to_query_key_auth() -> None:
    """网关在 GET /v1beta/models 上只认 ?key= 查询参数时也能成功拉取列表。"""
    import json
    import threading
    from http.server import BaseHTTPRequestHandler, HTTPServer
    from urllib.parse import parse_qs, urlsplit

    class QueryKeyHandler(BaseHTTPRequestHandler):
        def log_message(self, *args: Any) -> None:
            pass

        def do_GET(self) -> None:
            parsed = urlsplit(self.path)
            qs = parse_qs(parsed.query)
            if parsed.path == "/v1beta/models" and qs.get("key") == [GOOGLE_KEY]:
                body = json.dumps({
                    "models": [
                        {"name": "models/gemini-2.5-pro", "supportedGenerationMethods": ["generateContent"]},
                        {"name": "models/text-embedding-004", "supportedGenerationMethods": ["embedContent"]},
                    ]
                }).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(401)
            self.end_headers()

    srv = HTTPServer(("127.0.0.1", 0), QueryKeyHandler)
    port = srv.server_address[1]
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    try:
        items = probe.list_google_models(f"http://127.0.0.1:{port}", api_key=GOOGLE_KEY, timeout=5.0)
        assert items == ["gemini-2.5-pro"]
    finally:
        srv.shutdown()


def test_workspace_list_models_does_not_cache_failed_google_fetch(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", OPENAI_KEY)
    monkeypatch.setenv("GOOGLE_API_KEY", GOOGLE_KEY)
    monkeypatch.setattr(probe, "list_models", lambda url, **kw: ["gpt-4.1"])
    calls = {"google": 0}

    def flaky_google(url=None, **kw):
        calls["google"] += 1
        if calls["google"] == 1:
            raise RuntimeError("temporary gateway error")
        return ["gemini-2.5-pro"]

    monkeypatch.setattr(probe, "list_google_models", flaky_google)
    first = workspace.list_models("https://openai.example.com/v1", "openai:gpt-4.1", google_base_url="https://gw.example.com")
    assert first["models"] == ["openai:gpt-4.1"]

    # 失败结果不被缓存 5 分钟：下一次立刻重试并拿到 Google 模型
    second = workspace.list_models("https://openai.example.com/v1", "openai:gpt-4.1", google_base_url="https://gw.example.com")
    assert second["models"] == ["openai:gpt-4.1", "google_genai:gemini-2.5-pro"]
    assert calls["google"] == 2


def test_netguard_translates_google_genai_api_errors() -> None:
    from google.genai.errors import ClientError, ServerError

    err_401 = ClientError(401, {"error": {"message": "API key not valid"}}, None)
    msg_401 = netguard.describe_api_error(err_401)
    assert msg_401 and "认证失败" in msg_401 and "GOOGLE_API_KEY" in msg_401

    err_404 = ClientError(404, {"error": {"message": "model not found"}}, None)
    msg_404 = netguard.describe_api_error(err_404)
    assert msg_404 and "404" in msg_404

    err_429 = ClientError(429, {"error": {"message": "quota exceeded"}}, None)
    msg_429 = netguard.describe_api_error(err_429)
    assert msg_429 and "限流" in msg_429

    err_503 = ServerError(503, {"error": {"message": "overloaded"}}, None)
    msg_503 = netguard.describe_api_error(err_503)
    assert msg_503 and "服务端错误" in msg_503


def test_pricing_supports_gemini_models() -> None:
    p_pro = pricing.price_for("google_genai:gemini-2.5-pro")
    p_flash = pricing.price_for("gemini-2.5-flash")
    p_lite = pricing.price_for("google_genai:gemini-2.5-flash-lite")
    assert p_pro is not None and p_flash is not None and p_lite is not None
    assert p_pro.input > p_flash.input > p_lite.input


def test_workspace_list_models_merges_openai_and_google(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("GOOGLE_API_KEY", GOOGLE_KEY)
    monkeypatch.setattr(probe, "list_models", lambda *a, **kw: (_ for _ in ()).throw(AssertionError("should not call openai")))
    monkeypatch.setattr(probe, "list_google_models", lambda url=None, **kw: ["gemini-2.5-pro", "gemini-2.5-flash"])

    # 仅配置 Google Key 时不请求 OpenAI /models
    only_google = workspace.list_models(None, "google_genai:gemini-2.5-pro", google_base_url="https://gw.example.com")
    assert only_google["models"] == ["google_genai:gemini-2.5-pro", "google_genai:gemini-2.5-flash"]

    # 同时配置 OpenAI + Google Key 时合并返回
    monkeypatch.setenv("OPENAI_API_KEY", OPENAI_KEY)
    monkeypatch.setattr(probe, "list_models", lambda url, **kw: ["gpt-4.1"])
    both = workspace.list_models("https://openai.example.com/v1", "openai:gpt-4.1", google_base_url="https://gw.example.com")
    assert both["models"] == ["openai:gpt-4.1", "google_genai:gemini-2.5-pro", "google_genai:gemini-2.5-flash"]


def test_diagnostics_checks_google_key_and_masks_google_url(monkeypatch: pytest.MonkeyPatch) -> None:
    assert safe_config_value("google_base_url", "https://user:pass@gemini-gw.example.com/v1beta?key=secret") == (
        "https://gemini-gw.example.com/…"
    )

    missing = configuration_checks({"model": "google_genai:gemini-2.5-pro", "google_base_url": "https://gw.example.com"})
    assert any(not ok and "GOOGLE_API_KEY" in msg for ok, msg in missing)
    assert any(ok and "Google 模型接口地址格式有效" in msg for ok, msg in missing)

    monkeypatch.setenv("GEMINI_API_KEY", GOOGLE_KEY)
    present = configuration_checks({"model": "google_genai:gemini-2.5-pro"})
    assert any(ok and "GEMINI_API_KEY 已设置" in msg for ok, msg in present)


def test_cli_analyze_google_model_requires_google_key_only(
    sample_log: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from log_agent import agent as agent_module

    runner = CliRunner()
    # 缺少 GOOGLE_API_KEY 时给出 Google 专属提示
    missing = runner.invoke(cli.app, ["analyze", "-l", str(sample_log), "-m", "google_genai:gemini-2.5-pro", "--no-save"])
    assert missing.exit_code == 1
    assert "GOOGLE_API_KEY" in missing.output

    # 仅设置 GOOGLE_API_KEY（不设置 OPENAI_API_KEY）即可正常运行并传递 --google-base-url
    monkeypatch.setenv("GOOGLE_API_KEY", GOOGLE_KEY)
    captured: dict[str, Any] = {}
    real_build = agent_module.build_agent

    def fake_build(**kw: Any):
        captured.update(kw)
        return real_build(model=ScriptedChatModel(script=[AIMessage(content="### 结论\n\nGoogle 分析完成。")]))

    monkeypatch.setattr(agent_module, "build_agent", fake_build)
    out_file = tmp_path / "google-report.md"
    ok = runner.invoke(
        cli.app,
        [
            "analyze",
            "-l",
            str(sample_log),
            "-m",
            "google_genai:gemini-2.5-pro",
            "--google-base-url",
            "https://gemini-gw.example.com/v1beta",
            "-o",
            str(out_file),
            "--no-save",
        ],
    )
    assert ok.exit_code == 0, ok.output
    assert captured["model"] == "google_genai:gemini-2.5-pro"
    assert captured["google_base_url"] == "https://gemini-gw.example.com/v1beta"
    assert "Google 分析完成" in out_file.read_text(encoding="utf-8")


def test_google_sse_compat_handles_no_space_data_prefix_sync_and_async() -> None:
    """中转 API 返回不带空格的 `data:{}`、注释行 `: keep-alive` 与 `data:[DONE]` 时，同步/异步流式均正常解析。"""
    import asyncio
    import json
    import threading
    from http.server import BaseHTTPRequestHandler, HTTPServer

    chunk1 = {
        "candidates": [{"content": {"role": "model", "parts": [{"text": "你好"}]}, "index": 0}],
        "modelVersion": "gemini-2.5-pro",
    }
    chunk2 = {
        "candidates": [{"content": {"role": "model", "parts": [{"text": "，世界"}]}, "finishReason": "STOP", "index": 0}],
        "usageMetadata": {"promptTokenCount": 5, "candidatesTokenCount": 4, "totalTokenCount": 9},
        "modelVersion": "gemini-2.5-pro",
    }
    sse_body = (
        ": keep-alive\n\n"
        "event: message\n"
        f"data:{json.dumps(chunk1, ensure_ascii=False)}\n\n"
        f"data: {json.dumps(chunk2, ensure_ascii=False)}\n\n"
        "data:[DONE]\n\n"
    ).encode()

    class SseHandler(BaseHTTPRequestHandler):
        def log_message(self, *args: Any) -> None:
            pass

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length") or "0")
            if length:
                self.rfile.read(length)
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Content-Length", str(len(sse_body)))
            self.end_headers()
            self.wfile.write(sse_body)

    srv = HTTPServer(("127.0.0.1", 0), SseHandler)
    port = srv.server_address[1]
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    try:
        llm = _resolve_chat_model(
            "google_genai:gemini-2.5-pro",
            None,
            google_base_url=f"http://127.0.0.1:{port}/v1beta",
            api_key=GOOGLE_KEY,
            timeout=10.0,
            retries=0,
        )
        # 同步 stream()
        sync_text = "".join(str(c.content) for c in llm.stream("hi"))
        assert sync_text == "你好，世界"

        # 异步 astream()
        async def collect_async() -> str:
            parts: list[str] = []
            async for c in llm.astream("hi"):
                parts.append(str(c.content))
            return "".join(parts)

        assert asyncio.run(collect_async()) == "你好，世界"
    finally:
        srv.shutdown()


def test_sse_accumulator_preserves_multiline_json_error_responses() -> None:
    from log_agent.providers import _SseLineAccumulator

    acc = _SseLineAccumulator()
    lines = ["{", '  "error": {', '    "code": 400,', '    "message": "bad request"', "  }", "}"]
    emitted = [out for line in lines if (out := acc.feed(line)) is not None] + acc.flush()
    assert len(emitted) == 1
    assert '"code": 400' in emitted[0]
