from __future__ import annotations

import io
import stat
import subprocess
import zipfile
from contextlib import contextmanager

import httpx
import pytest

from log_agent import repositories as repos
from log_agent import repository_cache as cache
from log_agent.gittools import recent_changes

URL = "https://github.com/example/checkout"


@pytest.mark.parametrize(("url", "git", "zip_url"), [
    (URL, URL + ".git", "https://codeload.github.com/example/checkout/zip/HEAD"),
    ("git@github.com:example/checkout.git#release/v2", "ssh://git@github.com/example/checkout.git",
     "https://codeload.github.com/example/checkout/zip/release/v2"),
    ("ssh://git@gitlab.com/team/services/api.git#v1.2.0", "ssh://git@gitlab.com/team/services/api.git",
     "https://gitlab.com/api/v4/projects/team%2Fservices%2Fapi/repository/archive.zip?sha=v1.2.0"),
    ("https://gitlab.com/team/api/", "https://gitlab.com/team/api.git",
     "https://gitlab.com/api/v4/projects/team%2Fapi/repository/archive.zip"),
])
def test_repository_addresses(url, git, zip_url):
    repo = repos.parse_repository(url)
    assert repo.git_url == git
    assert repo.archive_url == zip_url


@pytest.mark.parametrize("url", [
    "https://github.com.example.com/user/repo", "http://github.com/team/api", "file:///tmp/repo",
    "https://127.0.0.1/team/api", "https://user:secret@github.com/example/checkout", "git@github.com:../repo",
    "ssh://git@github.com:2222/team/api", "https://gitlab.com/a/../api", "https://gitlab.com/team/api/-/tree/main",
    URL + "/tree/main", URL + "?token=secret", URL + "#../escape", URL + "#--upload-pack=bad",
    URL + "#main\n--help", URL + "#v1.lock", URL + "#", URL + "/%2e%2e", URL + "#a//b",
])
def test_rejects_unsupported_or_unsafe_input_before_network(url, tmp_path, monkeypatch):
    monkeypatch.setattr(repos, "_clone", lambda *_: pytest.fail("unexpected clone"))
    with pytest.raises(repos.RepositoryError) as exc:
        repos.import_repository(url, root=tmp_path)
    assert "secret" not in str(exc.value)
    assert not list(tmp_path.iterdir())


def test_git_snapshot_is_a_working_repo_and_versioned(monkeypatch, tmp_path):
    # 只替换网络传输，用本地 bundle 验证实际的检出、git 工具、同版复用和换版隔离。
    origin = tmp_path / "origin"
    origin.mkdir()
    bundle = tmp_path / "source.bundle"
    run = subprocess.run

    def git(*args):
        run(["git", *args], cwd=origin, capture_output=True, check=True)

    git("init", "-q", "-b", "release/v1")

    def commit(text):
        (origin / "service.py").write_text(text)
        git("add", "service.py")
        git("-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "-m", text)
        git("bundle", "create", str(bundle), "--all")

    def local_run(cmd, **kw):
        if "clone" in cmd:
            assert cmd[-2] == URL + ".git"
            assert cmd[cmd.index("--branch") + 1] == "release/v1"
            assert "--no-checkout" in cmd and "--no-recurse-submodules" in cmd
            assert kw["env"]["GIT_TERMINAL_PROMPT"] == "0" and kw["env"]["GIT_ALLOW_PROTOCOL"] == "https"
            cmd = [part for part in cmd if not part.startswith("--depth=")]
            cmd[-2] = str(bundle)
            kw["env"] = {**kw["env"], "GIT_ALLOW_PROTOCOL": "file"}
        return run(cmd, **kw)

    monkeypatch.setattr(subprocess, "run", local_run)
    monkeypatch.setattr(repos, "_download_zip", lambda *_: pytest.fail("unexpected ZIP fallback"))
    commit("one")
    url = URL + "#release/v1"
    one = repos.import_repository(url)
    assert one.method == "git" and recent_changes(str(one.path)).status == "ok"
    assert repos.import_repository(url) == one
    commit("two")
    two = repos.import_repository(url)
    assert (one.path / "service.py").read_text() == "one"
    assert (two.path / "service.py").read_text() == "two"
    assert not list(one.path.parent.glob(".import-*"))
    monkeypatch.setattr(repos, "MAX_EXTRACTED_TOTAL_BYTES", 2)
    with pytest.raises(repos.RepositoryError, match="过大"):
        repos.import_repository(url)


def _archive(name="checkout-main/service.py", content="print(1)"):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr(name, content)
        archive.writestr("checkout-main/__init__.py", b"")
        archive.writestr("checkout-main/.Git/config", b"ignored")
        link = zipfile.ZipInfo("checkout-main/link")
        link.external_attr = (stat.S_IFLNK | 0o777) << 16
        archive.writestr(link, "../../outside")
    return buffer.getvalue()


def _fallback(monkeypatch, data, status=200, *, ref="HEAD"):
    def unavailable(repo, dest):
        dest.mkdir()
        (dest / "partial").write_text("discard")
        raise FileNotFoundError("git not found")

    @contextmanager
    def stream(method, url, **kwargs):
        assert url == f"https://codeload.github.com/example/checkout/zip/{ref}"
        assert not kwargs["follow_redirects"] and "Authorization" not in kwargs["headers"]
        yield httpx.Response(status, request=httpx.Request(method, url), stream=httpx.ByteStream(data))

    monkeypatch.setattr(repos, "_clone", unavailable)
    monkeypatch.setattr(httpx, "stream", stream)


def test_zip_fallback_registers_only_the_unwrapped_source_tree(tmp_path, monkeypatch):
    _fallback(monkeypatch, _archive())
    source = repos.import_repository(URL, root=tmp_path)
    assert source.method == "zip"
    assert {p.name for p in source.path.iterdir()} == {"service.py", "__init__.py"}
    assert repos.import_repository(URL, root=tmp_path) == source
    assert [p for p in tmp_path.iterdir() if p.is_dir()] == [source.path]
    _fallback(monkeypatch, _archive(content="print(2)"))
    updated = repos.import_repository(URL, root=tmp_path)
    assert updated.path != source.path
    assert (source.path / "service.py").read_text() == "print(1)"


def test_switch_and_update_without_git(monkeypatch):
    _fallback(monkeypatch, _archive())
    original = repos.import_repository(URL)
    _fallback(monkeypatch, _archive(content="release 1"), ref="release/v2")
    switched = cache.sync_snapshot(original.path.name, "release/v2")
    assert cache.sync_snapshot(switched.path.name) == switched
    _fallback(monkeypatch, _archive(content="release 2"), ref="release/v2")
    updated = cache.sync_snapshot(switched.path.name)
    assert (switched.path / "service.py").read_text() == "release 1"
    assert (updated.path / "service.py").read_text() == "release 2"
    items = cache.list_snapshots()
    assert [item.ref for item in items] == ["release/v2", "release/v2", ""]
    assert all(item.method == "zip" for item in items)
    assert items[0].id == updated.path.name and items[0].current


@pytest.mark.parametrize(("data", "status", "error"), [
    (b"private", 404, "Git 凭据"), (b"", 302, "ZIP 下载均失败"),
    (b"not a zip", 200, "无法导入"), (_archive("../outside"), 200, "越界"),
])
def test_failed_import_leaves_no_files(monkeypatch, tmp_path, data, status, error):
    _fallback(monkeypatch, data, status)
    with pytest.raises(repos.RepositoryError, match=error):
        repos.import_repository(URL, root=tmp_path / "sources")
    assert not list((tmp_path / "sources").iterdir())
    assert not (tmp_path / "outside").exists()


@pytest.mark.parametrize("limit", ["MAX_UPLOAD_BYTES", "MAX_EXTRACTED_TOTAL_BYTES", "MAX_FILES"])
def test_zip_limits(monkeypatch, tmp_path, limit):
    _fallback(monkeypatch, _archive())
    monkeypatch.setattr(repos, limit, 1)
    with pytest.raises(repos.RepositoryError, match="超过"):
        repos.import_repository(URL, root=tmp_path)
    assert not list(tmp_path.iterdir())
