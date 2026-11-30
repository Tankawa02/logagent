from __future__ import annotations

import gzip
import io
import stat
import tarfile
import zipfile
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from log_agent.archives import ArchiveError, extract_archive, ingest_upload, is_archive_name
from log_agent.inputs import LogInputError, resolve_log_inputs
from log_agent.web.app import WebConfig, create_app

from .web_fixtures import SESSION, seed_session, spike_log

CSRF = {"X-Log-Agent-Request": "1"}


def _make_zip(path: Path, entries: dict[str, bytes], *, symlinks: dict[str, str] | None = None) -> Path:
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name, data in entries.items():
            zf.writestr(name, data)
        for name, target in (symlinks or {}).items():
            info = zipfile.ZipInfo(name)
            info.external_attr = (stat.S_IFLNK | 0o777) << 16
            zf.writestr(info, target.encode("utf-8"))
    return path


def _make_targz(path: Path, entries: dict[str, bytes], *, symlinks: dict[str, str] | None = None) -> Path:
    with tarfile.open(path, "w:gz") as tf:
        for name, data in entries.items():
            info = tarfile.TarInfo(name=name)
            info.size = len(data)
            tf.addfile(info, io.BytesIO(data))
        for name, target in (symlinks or {}).items():
            info = tarfile.TarInfo(name=name)
            info.type = tarfile.SYMTYPE
            info.linkname = target
            tf.addfile(info)
    return path


def test_is_archive_name_excludes_plain_gzip() -> None:
    assert is_archive_name("logs.zip")
    assert is_archive_name("bundle.TAR.GZ")
    assert is_archive_name("dump.tgz")
    assert is_archive_name("dump.tar.xz")
    assert not is_archive_name("app.log.gz")
    assert not is_archive_name("app.log")


def test_extract_zip_filters_binary_meta_links_and_caches(tmp_path: Path) -> None:
    gz_bytes = gzip.compress(b"2026-06-09 10:00:00 ERROR compressed failure\n")
    archive = _make_zip(
        tmp_path / "bundle.zip",
        {
            "svc-a/app.log": b"2026-06-09 10:00:00 ERROR boom\n",
            "svc-b/old.log.gz": gz_bytes,
            "empty.log": b"",
            "dump.bin": b"\x7fELF\x00\x01\x02binary",
            "__MACOSX/._app.log": b"junk",
            ".DS_Store": b"junk",
        },
        symlinks={"leak.log": "/etc/passwd"},
    )
    dest = tmp_path / "out"
    first = extract_archive(archive, dest_root=dest)
    assert not first.cached
    names = sorted(p.name for p in first.files)
    assert names == ["app.log", "old.log.gz"]
    assert first.skipped_binary == 1
    assert first.skipped_empty == 1
    assert first.skipped_links == 1
    assert first.skipped_meta == 2
    assert not (first.dest_dir / "leak.log").exists()

    second = extract_archive(archive, dest_root=dest)
    assert second.cached
    assert second.files == first.files


def test_extract_tar_gz_and_skip_symlinks(tmp_path: Path) -> None:
    archive = _make_targz(
        tmp_path / "logs.tar.gz",
        {
            "api/server.log": b"2026-06-09 10:00:00 INFO ok\n",
            "worker/job.log": b"2026-06-09 10:00:01 ERROR timeout\n",
        },
        symlinks={"api/current.log": "/etc/hosts"},
    )
    res = extract_archive(archive, dest_root=tmp_path / "out")
    assert sorted(p.name for p in res.files) == ["job.log", "server.log"]
    assert res.skipped_links == 1
    assert not (res.dest_dir / "api" / "current.log").exists()


@pytest.mark.parametrize("bad_name", ["../escape.log", "sub/../../escape.log", "/etc/passwd", "C:\\Windows\\win.ini"])
def test_zip_slip_rejected(tmp_path: Path, bad_name: str) -> None:
    archive = _make_zip(tmp_path / "evil.zip", {bad_name: b"pwned\n"})
    with pytest.raises(ArchiveError, match="拦截"):
        extract_archive(archive, dest_root=tmp_path / "out")


def test_tar_slip_rejected(tmp_path: Path) -> None:
    archive = _make_targz(tmp_path / "evil.tar.gz", {"../../escape.log": b"pwned\n"})
    with pytest.raises(ArchiveError, match="拦截"):
        extract_archive(archive, dest_root=tmp_path / "out")


def test_zip_bomb_limits_enforced(tmp_path: Path) -> None:
    archive = _make_zip(tmp_path / "big.zip", {"a.log": b"A" * 5000, "b.log": b"B" * 5000})
    with pytest.raises(ArchiveError, match="单文件上限"):
        extract_archive(archive, dest_root=tmp_path / "out1", max_file_bytes=2000)
    with pytest.raises(ArchiveError, match="总大小超过上限"):
        extract_archive(archive, dest_root=tmp_path / "out2", max_total_bytes=6000)
    with pytest.raises(ArchiveError, match="文件数超过上限"):
        extract_archive(archive, dest_root=tmp_path / "out3", max_files=1)
    # 失败后不应残留临时目录
    for d in (tmp_path / "out1", tmp_path / "out2", tmp_path / "out3"):
        assert not list(d.glob(".tmp-*"))


def test_resolve_log_inputs_expands_archive(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("log_agent.inputs.data_dir", lambda: tmp_path / "data")
    archive = _make_zip(
        tmp_path / "cli-logs.zip",
        {"a.log": b"2026-06-09 10:00:00 INFO a\n", "b.log": b"2026-06-09 10:00:01 ERROR b\n"},
    )
    resolved = resolve_log_inputs([str(archive)])
    assert [Path(p).name for p in resolved] == ["a.log", "b.log"]
    assert all(Path(p).is_file() for p in resolved)

    bad = _make_zip(tmp_path / "only-bin.zip", {"img.bin": b"\x00\x01\x02\x03"})
    with pytest.raises(LogInputError, match="没有可读的日志或文本文件"):
        resolve_log_inputs([str(bad)])


def test_ingest_upload_rejects_binary(tmp_path: Path) -> None:
    bin_file = tmp_path / "raw.bin"
    bin_file.write_bytes(b"\x00\x01\x02\x03")
    with pytest.raises(ArchiveError, match="二进制"):
        ingest_upload("raw.bin", bin_file, uploads_root=tmp_path / "uploads")


def test_web_upload_endpoints_for_new_and_existing_session(tmp_path: Path) -> None:
    log = spike_log(tmp_path / "app.log")
    code = tmp_path / "repo"
    code.mkdir()
    db = tmp_path / "sessions.db"
    seed_session(db, log, code)
    app = create_app(WebConfig(db_path=db, token="secret", can_chat=True, uploads_dir=tmp_path / "uploads"))
    client = TestClient(app)
    headers = {"Authorization": "Bearer secret", **CSRF}

    # 未认证与缺少 CSRF 被拦截
    assert client.post("/api/uploads?filename=a.log", content=b"hello\n").status_code == 401
    assert client.post("/api/uploads?filename=a.log", content=b"hello\n", headers={"Authorization": "Bearer secret"}).status_code == 403

    # 上传 zip 到 /api/uploads
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("orders/err.log", "2026-06-09 10:05:00 ERROR order failed\n")
        zf.writestr("orders/ok.log", "2026-06-09 10:05:01 INFO ok\n")
        zf.writestr("orders/blob.bin", b"\x00\x01\x02")
    zip_bytes = buf.getvalue()

    resp = client.post("/api/uploads?filename=orders.zip", content=zip_bytes, headers=headers)
    assert resp.status_code == 200, resp.text
    payload = resp.json()
    assert payload["archive"] is True
    assert payload["extracted"] == 2
    assert payload["skipped_binary"] == 1
    assert sorted(Path(p).name for p in payload["files"]) == ["err.log", "ok.log"]

    # 上传到已有会话，自动登记进 logs 并设置 pending_note（seed_session 已有 1 轮）
    resp2 = client.post(f"/api/sessions/{SESSION}/uploads?filename=orders.zip", content=zip_bytes, headers=headers)
    assert resp2.status_code == 200, resp2.text
    data2 = resp2.json()
    assert data2["added"] == 2
    assert data2["session"]["pending_change"] is True
    session_logs = [item["name"] for item in data2["session"]["logs"]]
    assert "err.log" in session_logs and "ok.log" in session_logs

    # 上传后的日志文件立刻可以通过 /source 读取原文
    err_path = next(p for p in data2["upload"]["files"] if p.endswith("err.log"))
    src = client.get(f"/api/sessions/{SESSION}/source", params={"source": err_path, "start": 1}, headers={"Authorization": "Bearer secret"})
    assert src.status_code == 200
    assert "order failed" in src.json()["lines"][0]["text"]
