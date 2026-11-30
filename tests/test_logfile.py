from __future__ import annotations

import gzip
import os
from pathlib import Path

import pytest

from log_agent import logfile
from log_agent.logfile import INDEX_STEP, clip_line, detect_encoding, open_log

TEXT = "2026-06-09 10:00:00 ERROR 订单支付失败\n第二行 中文内容\n"


@pytest.mark.parametrize(
    ("data", "expected"),
    [
        (TEXT.encode("utf-8"), "utf-8"),
        (b"\xef\xbb\xbf" + TEXT.encode("utf-8"), "utf-8-sig"),
        (TEXT.encode("gbk"), "gb18030"),
        (TEXT.encode("utf-16"), "utf-16"),
        (b"", "utf-8"),
        (b"caf\xe9 \x81\xff", "latin-1"),
    ],
)
def test_detect_encoding(data: bytes, expected: str) -> None:
    assert detect_encoding(data) == expected


def test_detect_encoding_tolerates_cut_multibyte_char() -> None:
    data = ("中" * 100).encode("utf-8")[:-1]
    assert detect_encoding(data) == "utf-8"


@pytest.mark.parametrize("encoding", ["utf-8", "gbk", "utf-16"])
def test_reads_non_utf8_logs(tmp_path: Path, encoding: str) -> None:
    path = tmp_path / "x.log"
    path.write_bytes(TEXT.encode(encoding))
    lines = list(open_log(path).iter_lines(1))
    assert lines == [(1, "2026-06-09 10:00:00 ERROR 订单支付失败"), (2, "第二行 中文内容")]


def test_crlf_is_stripped(tmp_path: Path) -> None:
    path = tmp_path / "win.log"
    path.write_bytes(b"a\r\nb\r\n")
    assert [t for _, t in open_log(path).iter_lines()] == ["a", "b"]


def test_gzip_is_transparent(tmp_path: Path) -> None:
    path = tmp_path / "x.log.gz"
    with gzip.open(path, "wb") as f:
        f.write(TEXT.encode("utf-8"))
    log = open_log(path)
    assert log.gz
    assert [t for _, t in log.iter_lines(2)] == ["第二行 中文内容"]


def test_sparse_index_matches_linear_scan(tmp_path: Path) -> None:
    total = INDEX_STEP * 3 + 17
    path = tmp_path / "big.log"
    path.write_text("".join(f"line {i}\n" for i in range(1, total + 1)), encoding="utf-8")
    log = open_log(path)
    assert log.count_lines() == total
    assert len(log.checkpoints) == 4
    for start in (1, INDEX_STEP, INDEX_STEP + 1, INDEX_STEP * 2 + 5, total):
        assert next(log.iter_lines(start)) == (start, f"line {start}")


def test_cache_invalidates_when_file_changes(tmp_path: Path) -> None:
    path = tmp_path / "x.log"
    path.write_text("one\n", encoding="utf-8")
    first = open_log(path)
    assert open_log(path) is first
    path.write_text("one\ntwo\n", encoding="utf-8")
    os.utime(path, ns=(first.mtime_ns + 10**9, first.mtime_ns + 10**9))
    second = open_log(path)
    assert second is not first
    assert second.count_lines() == 2


def test_forced_encoding(tmp_path: Path) -> None:
    path = tmp_path / "x.log"
    path.write_bytes("中文".encode("gbk"))
    logfile.set_forced_encoding("gbk")
    assert open_log(path).encoding == "gbk"
    with pytest.raises(LookupError):
        logfile.set_forced_encoding("no-such-codec")


def test_missing_file_raises(tmp_path: Path) -> None:
    with pytest.raises(FileNotFoundError):
        open_log(tmp_path / "missing.log")


def test_clip_line() -> None:
    assert clip_line("abc", 5) == "abc"
    clipped = clip_line("x" * 20, 5)
    assert clipped.startswith("xxxxx …") and "20" in clipped


def test_set_forced_encoding_preserves_cache_and_lru_evicts(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    p1 = tmp_path / "a.log"
    p1.write_text("line1\n", encoding="utf-8")
    first = open_log(p1)
    first.scan_cache["sentinel"] = 123
    # 切换或重置强制编码不清空已有缓存项（缓存键已含编码）
    logfile.set_forced_encoding("utf-8")
    logfile.set_forced_encoding(None)
    assert open_log(p1) is first
    assert open_log(p1).scan_cache["sentinel"] == 123

    # LRU 上限淘汰最久未使用的文件
    monkeypatch.setattr(logfile, "MAX_CACHE", 2)
    logfile.clear_cache()
    files = [tmp_path / f"f{i}.log" for i in range(3)]
    for f in files:
        f.write_text("ok\n", encoding="utf-8")
    f0 = open_log(files[0])
    open_log(files[1])
    assert open_log(files[0]) is f0  # 刷新 f0 为最近使用
    open_log(files[2])  # 淘汰 f1，保留 f0 和 f2
    assert len(logfile._CACHE) == 2
    assert open_log(files[0]) is f0


def test_contains_ascii_bytes_handles_chunk_boundaries(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(logfile, "_PRESCAN_CHUNK_BYTES", 32)
    path = tmp_path / "boundary.log"
    # 故意让标记跨越 32 字节块边界
    path.write_bytes(b"a" * 24 + b"-----BEGIN PRIVATE KEY-----\nbody\n")
    assert open_log(path).contains_ascii_bytes(b"PRIVATE KEY-----") is True

    clean = tmp_path / "clean.log"
    clean.write_bytes(b"INFO normal line\n" * 10)
    assert open_log(clean).contains_ascii_bytes(b"PRIVATE KEY-----") is False


def test_iter_lines_matching_returns_hits_and_builds_index(tmp_path: Path) -> None:
    total = INDEX_STEP + 5
    path = tmp_path / "big.log"
    path.write_text("".join(f"line {i}{' TARGET' if i in (3, total) else ''}\n" for i in range(1, total + 1)), encoding="utf-8")
    log = open_log(path)
    hits = list(log.iter_lines_matching(1, b"TARGET"))
    assert hits == [(3, "line 3 TARGET"), (total, f"line {total} TARGET")]
    assert log.total_lines == total
    assert len(log.checkpoints) == 2

