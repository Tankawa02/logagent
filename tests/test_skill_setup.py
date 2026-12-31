"""导入 skill 压缩包，检查并安装脚本依赖。"""

from __future__ import annotations

import io
import sys
import zipfile
from pathlib import Path

import pytest

pytest.importorskip("fastapi")
from fastapi.testclient import TestClient  # noqa: E402

from log_agent import skill_setup  # noqa: E402
from log_agent.log_skills import LogSkillSession, discover, venv_python  # noqa: E402
from log_agent.skills import SkillSource  # noqa: E402
from log_agent.web.app import WebConfig, create_app  # noqa: E402

TOKEN = "import-token"
WRITE = {"Authorization": f"Bearer {TOKEN}", "X-Log-Agent-Request": "1"}
MANUAL = "---\nname: sls-query\ndescription: 查询线上日志\n---\n运行 `python scripts/query.py`，需要环境变量 SLS_TOKEN。AUTH_FAILED 表示无权限。\n"
FILES = {
    "official/SKILL.md": MANUAL,
    "official/scripts/query.py": "from lib.client import fetch\nprint(fetch())\n",
    "official/scripts/lib/__init__.py": "",
    "official/scripts/lib/client.py": "def fetch():\n    return 'ERROR timeout'\n",
    "official/scripts/__pycache__/query.pyc": "x",
    "official/.git/config": "x",
}


def pack(files: dict[str, str]) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for name, text in files.items():
            archive.writestr(name, text)
    return buffer.getvalue()


@pytest.fixture
def env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr("log_agent.credentials.credentials_path", lambda: tmp_path / "credentials.toml")
    monkeypatch.delenv("SLS_TOKEN", raising=False)
    home = tmp_path / "skills"
    config = WebConfig(
        db_path=tmp_path / "sessions.db", token=TOKEN, skills_home=home, skills_cwd=tmp_path, memory_path=tmp_path / "memory.db",
    )
    return TestClient(create_app(config)), home


def upload(client: TestClient, files: dict[str, str], filename: str = "skill.zip", **params: str):
    return client.post(
        "/api/skills/import", params={"source": "user", "filename": filename, **params}, content=pack(files), headers=WRITE,
    )


def test_import_keeps_structure_and_runs(env, tmp_path: Path) -> None:
    client, home = env
    response = upload(client, FILES)
    assert response.status_code == 200, response.text
    assert response.json() == {"source": "user", "names": ["sls-query"]}
    folder = home / "sls-query"
    # 空的 __init__.py 要保留，缓存和版本库不带进来
    assert (folder / "scripts/lib/__init__.py").is_file()
    assert not (folder / ".git").exists() and not (folder / "scripts/__pycache__").exists()
    assert [p.name for p in home.iterdir()] == ["sls-query"]

    skills = discover([SkillSource(route="/skills/user/", label="用户级", directory=home)])
    result = LogSkillSession(list(skills.values())).run("sls-query", "scripts/query.py", [])
    assert "ERROR timeout" in str(result[0] if isinstance(result, tuple) else result)


def test_import_requires_owner_and_csrf(env) -> None:
    client, _ = env
    params = {"source": "user", "filename": "a.zip"}
    assert client.post("/api/skills/import", params=params, content=b"x").status_code in {401, 403}
    headers = {"Authorization": f"Bearer {TOKEN}"}
    assert client.post("/api/skills/import", params=params, content=b"x", headers=headers).status_code == 403


def test_reimport_asks_then_keeps_venv_and_dotenv(env) -> None:
    client, home = env
    upload(client, FILES)
    folder = home / "sls-query"
    (folder / ".venv").mkdir()
    (folder / ".env").write_text("A=1", encoding="utf-8")
    (folder / "old.txt").write_text("旧文件", encoding="utf-8")
    assert upload(client, FILES).status_code == 409
    assert (folder / "old.txt").is_file()
    assert upload(client, FILES, overwrite="true").status_code == 200
    assert not (folder / "old.txt").exists()
    assert (folder / ".venv").is_dir() and (folder / ".env").read_text(encoding="utf-8") == "A=1"


def test_import_multiple_and_dot_skill_suffix(env) -> None:
    client, _ = env
    files = {f"repo/skills/{n}/SKILL.md": f"---\nname: {n}\ndescription: d\n---\n" for n in ("b-one", "a-two")}
    assert upload(client, files, "pack.skill").json()["names"] == ["a-two", "b-one"]


@pytest.mark.parametrize(("files", "message"), [
    ({"x/readme.md": "x"}, "SKILL.md"),
    ({"x/SKILL.md": MANUAL, "../evil.py": "x"}, "越界路径"),
    ({"SKILL.md": "---\nname: ../evil\ndescription: d\n---\n"}, None),
])
def test_import_rejects_unusable_archives(env, tmp_path: Path, files: dict[str, str], message: str | None) -> None:
    client, home = env
    response = upload(client, files)
    if message is None:
        # name 不能当目录名时退回压缩包名，页面上会提示 name 不一致
        assert response.json()["names"] == ["skill"]
    else:
        assert response.status_code == 400 and message in response.json()["detail"]
        assert list(home.iterdir()) == []
    assert not (tmp_path / "evil.py").exists() and not (tmp_path / "evil").exists()


def test_setup_reports_missing_modules_and_env(env) -> None:
    client, _ = env
    script = """
import os, json
import yaml
import aliyun.log
import company_internal_sdk
from lib.client import fetch
try:
    import optional_speedup
except ImportError:
    optional_speedup = None
endpoint = os.environ["SLS_ENDPOINT"]
region = os.getenv("SLS_REGION", "cn-hangzhou")
key = os.environ.get("OPENAI_API_KEY")
"""
    upload(client, {**FILES, "official/scripts/query.py": script})
    setup = client.get("/api/skills/user/sls-query/setup", headers=WRITE).json()
    assert setup["missing_modules"] == [
        {"module": "aliyun", "package": "aliyun-log-python-sdk"}, {"module": "company_internal_sdk", "package": None},
    ]
    # yaml 在 log-agent 环境里已有，不算缺失，但新建 .venv 时要一起装
    assert setup["packages"] == ["PyYAML", "aliyun-log-python-sdk"]
    assert setup["can_install"] and setup["declared"] == []
    assert setup["missing_env"] == [
        {"name": "SLS_ENDPOINT", "required": True, "secret": False},
        {"name": "SLS_TOKEN", "required": True, "secret": True},
        {"name": "SLS_REGION", "required": False, "secret": False},
    ]
    client.put("/api/mcp/secrets/SLS_TOKEN", json={"value": "secret-value"}, headers=WRITE)
    names = {e["name"] for e in client.get("/api/skills/user/sls-query/setup", headers=WRITE).json()["missing_env"]}
    assert "SLS_TOKEN" not in names


def test_install_uses_own_venv(env, tmp_path: Path) -> None:
    client, home = env
    package = tmp_path / "pkg"
    package.mkdir()
    # 手工构造 wheel，测试不访问网络
    wheel = package / "demo_logsdk-1.0-py3-none-any.whl"
    with zipfile.ZipFile(wheel, "w") as archive:
        archive.writestr("demo_logsdk.py", "VALUE = 'from-sdk'\n")
        archive.writestr("demo_logsdk-1.0.dist-info/METADATA", "Metadata-Version: 2.1\nName: demo-logsdk\nVersion: 1.0\n")
        archive.writestr("demo_logsdk-1.0.dist-info/WHEEL", "Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n")
        archive.writestr("demo_logsdk-1.0.dist-info/RECORD", "")
    upload(client, {
        **FILES, "official/scripts/query.py": "import demo_logsdk\nprint(demo_logsdk.VALUE)\n",
        "official/requirements.txt": f"# sdk\n--no-index\n{wheel.as_posix()}\n",
    })
    assert client.get("/api/skills/user/sls-query/setup", headers=WRITE).json()["can_install"]
    response = client.post("/api/skills/user/sls-query/install", headers=WRITE)
    assert response.status_code == 200, response.text
    assert response.json()["missing_modules"] == []
    python = venv_python(home / "sls-query")
    assert python is not None and python != sys.executable


def test_failed_install_leaves_no_half_venv(env, monkeypatch: pytest.MonkeyPatch) -> None:
    client, home = env
    upload(client, {**FILES, "official/requirements.txt": "--no-index\nno-such-package-xyz\n"})
    seen: list[dict[str, str]] = []
    original = skill_setup._install_env
    monkeypatch.setenv("LOG_TOKEN", "do-not-leak")
    monkeypatch.setattr(skill_setup, "_install_env", lambda: seen.append(original()) or seen[-1])
    response = client.post("/api/skills/user/sls-query/install", headers=WRITE)
    assert response.status_code == 502 and "no-such-package-xyz" in response.json()["detail"]
    assert not (home / "sls-query" / ".venv").exists()
    assert seen and all("LOG_TOKEN" not in item for item in seen)
