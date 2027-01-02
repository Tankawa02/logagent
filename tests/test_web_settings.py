"""网页设置页：改写用户级配置、保存 API Key、立即作用于运行中的服务。"""

from __future__ import annotations

import os
import stat
import sys
from pathlib import Path

import pytest

pytest.importorskip("fastapi")
from fastapi.testclient import TestClient  # noqa: E402

from log_agent import credentials  # noqa: E402
from log_agent.config import ConfigError, user_config_path  # noqa: E402
from log_agent.web.app import WebConfig, create_app  # noqa: E402
from log_agent.web.settings import SettingsContext, apply, update_toml_text  # noqa: E402

TOKEN = "settings-token"
OWNER = {"Authorization": f"Bearer {TOKEN}"}
WRITE = {**OWNER, "X-Log-Agent-Request": "1"}
KEY = "sk-test-0123456789abcdef"
GOOGLE_KEY = "AIzaSyTest0123456789abcdef"
_ENV = ("OPENAI_API_KEY", "OPENAI_BASE_URL", "GOOGLE_API_KEY", "GEMINI_API_KEY", "GOOGLE_BASE_URL",
        "LOG_AGENT_MODEL", "LOG_AGENT_TIMEOUT", "LOG_AGENT_MAX_RETRIES",
        "LOG_AGENT_TIMEZONE", "LOG_AGENT_SUBAGENT_MODEL", "LOG_AGENT_POST_MODEL", "LOG_AGENT_FALLBACK_MODELS")


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch: pytest.MonkeyPatch) -> None:
    # 先 set 再 del：让 monkeypatch 记住原状态，用例里 apply() 改过的环境变量结束后能还原
    for name in _ENV:
        monkeypatch.setenv(name, "x")
        monkeypatch.delenv(name)


def make_client(tmp_path: Path, **ctx) -> tuple[TestClient, WebConfig]:
    settings = SettingsContext(default_model="openai:gpt-4.1", cwd=tmp_path, **ctx)
    config = WebConfig(db_path=tmp_path / "sessions.db", token=TOKEN, agent_factory=lambda **_: None,
                       settings=settings)
    apply(settings, config)
    return TestClient(create_app(config)), config


def test_update_toml_keeps_comments_and_sections() -> None:
    text = '# 我的配置\nmodel = "openai:old"   # 旧模型\nmax-retries = 2\n\n[analyze]\nverbose = true\n'
    result = update_toml_text(text, {"model": "openai:new", "base_url": "https://gw.example.com/v1",
                                     "max_retries": None})
    assert result.startswith("# 我的配置\nmodel = \"openai:new\"\n")
    assert 'base_url = "https://gw.example.com/v1"' in result
    assert "max-retries" not in result
    assert result.index("base_url") < result.index("[analyze]")
    assert "[analyze]\nverbose = true" in result


def test_update_toml_rejects_broken_file() -> None:
    with pytest.raises(ConfigError):
        update_toml_text("model = \n", {"model": "x"})


def test_settings_require_owner_and_csrf(tmp_path: Path) -> None:
    client, _ = make_client(tmp_path)
    assert client.get("/api/settings").status_code == 401
    assert client.put("/api/settings", json={"values": {}}, headers=OWNER).status_code == 403
    assert client.post("/api/settings/test", json={}, headers=OWNER).status_code == 403


def test_save_key_and_config_applies_immediately(tmp_path: Path) -> None:
    client, config = make_client(tmp_path)
    assert client.get("/api/meta", headers=OWNER).json()["can_chat"] is False

    response = client.put("/api/settings", headers=WRITE, json={
        "values": {"base_url": "https://gw.example.com/v1", "model": "openai:qwen-max", "timeout": 90, "memory": "off"},
        "api_key": f"  {KEY}\n",
    })
    assert response.status_code == 200, response.text
    body = response.json()
    assert KEY not in response.text  # 完整 Key 永远不回传
    assert body["api_key"] == {"set": True, "masked": "sk-…cdef", "source": "file", "locked": False, "saved": True}
    assert body["fields"]["base_url"]["source"] == "user"

    assert credentials.read_api_key() == KEY
    if sys.platform != "win32":
        assert stat.S_IMODE(credentials.credentials_path().stat().st_mode) == 0o600
    saved = user_config_path().read_text(encoding="utf-8")
    assert 'base_url = "https://gw.example.com/v1"' in saved and KEY not in saved

    assert config.base_url == "https://gw.example.com/v1"
    assert config.default_model == "openai:qwen-max"
    assert config.memory_mode == "off"
    assert os.environ["LOG_AGENT_TIMEOUT"] == "90"
    assert client.get("/api/meta", headers=OWNER).json()["can_chat"] is True

    cleared = client.put("/api/settings", headers=WRITE, json={"clear_api_key": True, "values": {"base_url": None}})
    assert cleared.json()["api_key"]["set"] is False
    assert not credentials.credentials_path().exists()
    assert config.base_url is None and config.can_chat is False


def test_subagent_and_fallback_models_apply_to_new_agents(tmp_path: Path) -> None:
    client, _ = make_client(tmp_path)
    body = client.get("/api/settings", headers=OWNER).json()["fields"]
    assert body["subagent_model"]["effective"] is None and body["fallback_models"]["effective"] is None

    response = client.put("/api/settings", headers=WRITE, json={
        "values": {"subagent_model": "openai:gpt-4.1-mini", "fallback_models": "openai:a,  openai:b, openai:a"},
    })
    assert response.status_code == 200, response.text
    fields = response.json()["fields"]
    assert fields["subagent_model"]["value"] == "openai:gpt-4.1-mini"
    assert fields["fallback_models"]["value"] == "openai:a, openai:b"  # 去重，按逗号分隔显示

    saved = user_config_path().read_text(encoding="utf-8")
    assert 'subagent_model = "openai:gpt-4.1-mini"' in saved
    assert 'fallback_models = ["openai:a", "openai:b"]' in saved
    assert os.environ["LOG_AGENT_SUBAGENT_MODEL"] == "openai:gpt-4.1-mini"
    assert os.environ["LOG_AGENT_FALLBACK_MODELS"] == "openai:a,openai:b"

    client.put("/api/settings", headers=WRITE, json={"values": {"subagent_model": None, "fallback_models": ""}})
    assert "LOG_AGENT_SUBAGENT_MODEL" not in os.environ and "LOG_AGENT_FALLBACK_MODELS" not in os.environ
    assert "subagent_model" not in user_config_path().read_text(encoding="utf-8")


def test_post_model_saves_and_applies_to_finishing_calls(tmp_path: Path) -> None:
    client, _ = make_client(tmp_path)
    assert client.get("/api/settings", headers=OWNER).json()["fields"]["post_model"]["effective"] is None

    response = client.put("/api/settings", headers=WRITE, json={"values": {"post_model": "openai:flash"}})
    assert response.status_code == 200, response.text
    assert response.json()["fields"]["post_model"]["value"] == "openai:flash"
    assert 'post_model = "openai:flash"' in user_config_path().read_text(encoding="utf-8")
    # build_agent / resolve_post_models 每次新建时读这个环境变量，所以之后的收尾调用立即换成这个模型
    assert os.environ["LOG_AGENT_POST_MODEL"] == "openai:flash"

    client.put("/api/settings", headers=WRITE, json={"values": {"post_model": ""}})
    assert "LOG_AGENT_POST_MODEL" not in os.environ
    assert "post_model" not in user_config_path().read_text(encoding="utf-8")
    bad = client.put("/api/settings", headers=WRITE, json={"values": {"post_model": "bad model"}})
    assert bad.status_code == 400 and "收尾模型" in bad.json()["detail"]


def test_subagent_model_env_is_locked(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("LOG_AGENT_SUBAGENT_MODEL", "openai:env-sub")
    client, _ = make_client(tmp_path, env_locked=frozenset({"LOG_AGENT_SUBAGENT_MODEL"}))
    client.put("/api/settings", headers=WRITE, json={"values": {"subagent_model": "openai:file-sub"}})
    field = client.get("/api/settings", headers=OWNER).json()["fields"]["subagent_model"]
    assert field["locked"] is True and field["effective"] == "openai:env-sub"
    assert os.environ["LOG_AGENT_SUBAGENT_MODEL"] == "openai:env-sub"


def test_env_values_are_locked(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OPENAI_BASE_URL", "https://user:secret@env.example.com/v1")
    monkeypatch.setenv("OPENAI_API_KEY", KEY)
    client, config = make_client(tmp_path, env_locked=frozenset({"OPENAI_BASE_URL"}), key_from_env=True)
    client.put("/api/settings", headers=WRITE, json={"values": {"base_url": "https://file.example.com/v1"}})

    body = client.get("/api/settings", headers=OWNER).json()
    field = body["fields"]["base_url"]
    assert field["locked"] is True and field["source"] == "env"
    assert "secret" not in field["effective"]  # 带凭据的地址只显示主机名
    assert body["api_key"]["locked"] is True
    assert config.base_url == "https://user:secret@env.example.com/v1"


@pytest.mark.parametrize(("values", "message"), [
    ({"base_url": "https://gw.example.com/v1?token=abc"}, "接口地址"),
    ({"timeout": 0}, "请求超时"),
    ({"max_retries": 2.5}, "重试次数"),
    ({"timezone": "Mars/Base"}, "默认时区"),
    ({"subagent_model": "bad model"}, "子代理模型"),
    ({"fallback_models": "a,b,c,d,e,f"}, "备用模型"),
    ({"fallback_models": 3}, "备用模型"),
    ({"unknown": 1}, "不支持"),
])
def test_invalid_values_are_rejected(tmp_path: Path, values: dict, message: str) -> None:
    client, _ = make_client(tmp_path)
    response = client.put("/api/settings", headers=WRITE, json={"values": values})
    assert response.status_code == 400 and message in response.json()["detail"]
    assert not user_config_path().exists()


def test_connection_test_without_key(tmp_path: Path) -> None:
    client, _ = make_client(tmp_path)
    result = client.post("/api/settings/test", headers=WRITE, json={}).json()
    assert result["ok"] is False and "API Key" in result["message"]


def test_google_key_and_base_url_enables_chat_independently(tmp_path: Path) -> None:
    client, config = make_client(tmp_path)
    assert client.get("/api/meta", headers=OWNER).json()["can_chat"] is False

    response = client.put("/api/settings", headers=WRITE, json={
        "values": {
            "google_base_url": "https://gemini-gw.example.com/v1beta",
            "model": "google_genai:gemini-2.5-pro",
        },
        "google_api_key": f"  {GOOGLE_KEY}\n",
    })
    assert response.status_code == 200, response.text
    body = response.json()
    assert GOOGLE_KEY not in response.text
    assert body["api_key"]["set"] is False
    assert body["google_api_key"] == {
        "set": True, "masked": "AIz…cdef", "source": "file", "locked": False, "saved": True, "env": None,
    }
    assert body["fields"]["google_base_url"]["source"] == "user"
    assert config.google_base_url == "https://gemini-gw.example.com/v1beta"
    assert os.environ["GOOGLE_BASE_URL"] == "https://gemini-gw.example.com/v1beta"
    assert os.environ["GOOGLE_API_KEY"] == GOOGLE_KEY
    assert config.default_model == "google_genai:gemini-2.5-pro"
    assert client.get("/api/meta", headers=OWNER).json()["can_chat"] is True

    # 清除 Google Key 与 URL
    cleared = client.put("/api/settings", headers=WRITE, json={
        "clear_google_api_key": True, "values": {"google_base_url": None},
    })
    assert cleared.status_code == 200
    assert cleared.json()["google_api_key"]["set"] is False
    assert config.google_base_url is None and config.can_chat is False
    assert "GOOGLE_BASE_URL" not in os.environ and "GOOGLE_API_KEY" not in os.environ


def test_google_env_values_are_locked_and_masked(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("GOOGLE_BASE_URL", "https://user:secret@gemini-env.example.com/v1beta")
    monkeypatch.setenv("GEMINI_API_KEY", GOOGLE_KEY)
    client, config = make_client(
        tmp_path,
        env_locked=frozenset({"GOOGLE_BASE_URL"}),
        google_key_from_env=True,
        google_key_env="GEMINI_API_KEY",
    )
    client.put("/api/settings", headers=WRITE, json={"values": {"google_base_url": "https://file.example.com"}})
    body = client.get("/api/settings", headers=OWNER).json()
    field = body["fields"]["google_base_url"]
    assert field["locked"] is True and field["source"] == "env"
    assert "secret" not in field["effective"]
    assert body["google_api_key"]["locked"] is True and body["google_api_key"]["env"] == "GEMINI_API_KEY"
    assert config.google_base_url == "https://user:secret@gemini-env.example.com/v1beta"


def test_google_connection_test_uses_unsaved_credentials(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from langchain_google_genai import ChatGoogleGenerativeAI

    from log_agent import probe

    client, _ = make_client(tmp_path)
    missing = client.post("/api/settings/test", headers=WRITE, json={"model": "google_genai:gemini-2.5-pro"}).json()
    assert missing["ok"] is False and "Google API Key" in missing["message"]

    captured: dict = {}

    def fake_ping(model, base_url, *, google_base_url=None, chat_model=None, **kw):
        captured["model"] = model
        captured["google_base_url"] = google_base_url
        captured["chat_model"] = chat_model
        return probe.ProbeResult(True, "返回“ok”", 0.42, "gemini-2.5-pro-001")

    monkeypatch.setattr(probe, "ping", fake_ping)
    res = client.post("/api/settings/test", headers=WRITE, json={
        "model": "google_genai:gemini-2.5-pro",
        "provider": "google_genai",
        "google_base_url": "https://gemini-gw.example.com/v1beta",
        "google_api_key": GOOGLE_KEY,
    })
    assert res.status_code == 200, res.text
    data = res.json()
    assert data["ok"] is True and data["endpoint"] == "gemini-gw.example.com" and data["served_model"] == "gemini-2.5-pro-001"
    assert isinstance(captured["chat_model"], ChatGoogleGenerativeAI)
    assert captured["chat_model"].base_url == "https://gemini-gw.example.com"
    assert captured["chat_model"].api_version == "v1beta"
    assert "GOOGLE_API_KEY" not in os.environ  # 未保存测试不污染进程环境


def test_invalid_google_base_url_is_rejected(tmp_path: Path) -> None:
    client, _ = make_client(tmp_path)
    response = client.put("/api/settings", headers=WRITE, json={"values": {"google_base_url": "https://gw.example.com?key=abc"}})
    assert response.status_code == 400 and "Google 接口地址" in response.json()["detail"]


def test_preview_models_uses_unsaved_google_credentials_without_mutating_env(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from log_agent import probe

    monkeypatch.setenv("OPENAI_API_KEY", KEY)
    client, _ = make_client(tmp_path, key_from_env=True)
    captured: dict = {}

    monkeypatch.setattr(probe, "list_models", lambda url, **kw: ["gpt-4.1"])

    def fake_google_models(url=None, *, api_key=None, **kw):
        captured["url"] = url
        captured["api_key"] = api_key
        return ["gemini-2.5-pro", "gemini-2.5-flash"]

    monkeypatch.setattr(probe, "list_google_models", fake_google_models)
    res = client.post("/api/settings/models", headers=WRITE, json={
        "google_base_url": "https://gemini-gw.example.com/v1beta",
        "google_api_key": GOOGLE_KEY,
    })
    assert res.status_code == 200, res.text
    data = res.json()
    assert data["models"] == ["openai:gpt-4.1", "google_genai:gemini-2.5-pro", "google_genai:gemini-2.5-flash"]
    assert data["counts"] == {"openai": 1, "google_genai": 2}
    assert captured == {"url": "https://gemini-gw.example.com/v1beta", "api_key": GOOGLE_KEY}
    assert "GOOGLE_API_KEY" not in os.environ


def test_create_session_validates_model_per_provider(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from log_agent.web import workspace

    log_file = tmp_path / "app.log"
    log_file.write_text("2026-01-01 00:00:00 ERROR boom\n", encoding="utf-8")
    monkeypatch.setenv("OPENAI_API_KEY", KEY)
    monkeypatch.setenv("GOOGLE_API_KEY", GOOGLE_KEY)
    client, _ = make_client(tmp_path, key_from_env=True, google_key_from_env=True)

    # 仅返回 OpenAI 列表（Google 列表为空）时：未知 OpenAI 仍拒绝，但手动输入的 Google 模型应放行
    monkeypatch.setattr(workspace, "list_models", lambda *a, **kw: {"default": "openai:gpt-4.1", "models": ["openai:gpt-4.1"]})
    bad_openai = client.post("/api/sessions", headers=WRITE, json={"logs": [str(log_file)], "model": "openai:no-such-model"})
    assert bad_openai.status_code == 400
    ok_google = client.post("/api/sessions", headers=WRITE, json={"logs": [str(log_file)], "model": "google_genai:gemini-2.5-pro"})
    assert ok_google.status_code == 200, ok_google.text
    assert ok_google.json()["model"] == "google_genai:gemini-2.5-pro"
