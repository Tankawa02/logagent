"""安全的压缩包解压与上传文件落盘（纯 Python、跨平台）。

支持的压缩包格式：`.zip`、`.tar`、`.tar.gz`、`.tgz`、`.tar.bz2`、`.tbz2`、`.tar.xz`、`.txz`。
单个 `.gz` 日志（如 `app.log.gz`）由 `logfile.py` 透明流式读取，不在这里预先解压。

安全边界：
- 防路径穿越（Zip Slip）：拒绝绝对路径、Windows 盘符、含 `..` 的成员路径，并二次校验解析后的真实路径在目标目录内；
- 防符号链接逃逸：不创建任何软链、硬链、FIFO 或设备节点，一律跳过并计数；
- 防压缩炸弹（Zip Bomb）：按实际解压字节流式计数（不信任归档头声明的 size），严格限制单文件大小、总解压体积、文件数与成员数；
- 过滤二进制：只保留文本和 `.gz` 日志，含 NUL 字节的二进制文件自动跳过。
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import stat
import tarfile
import uuid
import zipfile
import zlib
from dataclasses import dataclass
from pathlib import Path
from typing import Any

MAX_UPLOAD_BYTES = 64 * 1024 * 1024  # 单次上传上限 64 MB
MAX_EXTRACTED_FILE_BYTES = 100 * 1024 * 1024  # 压缩包内单文件解压上限 100 MB
MAX_EXTRACTED_TOTAL_BYTES = 200 * 1024 * 1024  # 单个压缩包总解压上限 200 MB
MAX_ARCHIVE_FILES = 100  # 最多提取的可分析文件数
MAX_ARCHIVE_MEMBERS = 2000  # 最多扫描的归档成员数（防空条目炸弹）
_CHUNK_BYTES = 64 * 1024
_SNIFF_BYTES = 8192

_ARCHIVE_SUFFIXES = (".zip", ".tar.gz", ".tgz", ".tar.bz2", ".tbz2", ".tar.xz", ".txz", ".tar")
_WINDOWS_DRIVE = re.compile(r"^[A-Za-z]:")
_MANIFEST = ".log-agent-archive.json"


class ArchiveError(ValueError):
    """压缩包格式非法、触发安全限制或不含可读文件。"""


@dataclass(frozen=True)
class ExtractResult:
    archive_name: str
    dest_dir: Path
    files: tuple[Path, ...]
    total_bytes: int
    skipped_binary: int = 0
    skipped_empty: int = 0
    skipped_links: int = 0
    skipped_meta: int = 0
    cached: bool = False


def is_archive_name(name: str) -> bool:
    """按文件名判断是否属于支持的多文件压缩包（单个 .gz 返回 False）。"""
    lower = name.strip().lower()
    return any(lower.endswith(suffix) for suffix in _ARCHIVE_SUFFIXES)


def is_archive(path: str | os.PathLike[str]) -> bool:
    p = Path(path)
    return is_archive_name(p.name)


def _safe_filename(name: str, fallback: str = "upload.log") -> str:
    clean = str(name or "").replace("\\", "/").rsplit("/", 1)[-1].strip()
    clean = re.sub(r"[\x00-\x1f\x7f]", "", clean)
    clean = re.sub(r'[<>:"|?*]', "_", clean)
    if clean in ("", ".", ".."):
        return fallback
    return clean[:160]


def _archive_stem(name: str) -> str:
    lower = name.lower()
    for suffix in _ARCHIVE_SUFFIXES:
        if lower.endswith(suffix):
            stem = name[: len(name) - len(suffix)]
            break
    else:
        stem = Path(name).stem
    stem = re.sub(r"[^A-Za-z0-9._-]+", "_", stem).strip("._-")
    return (stem or "archive")[:48]


def _file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        while chunk := fh.read(_CHUNK_BYTES):
            digest.update(chunk)
    return digest.hexdigest()


def _is_ignored_meta(parts: tuple[str, ...]) -> bool:
    if any(p == "__MACOSX" for p in parts):
        return True
    leaf = parts[-1]
    return leaf == ".DS_Store" or leaf.startswith("._") or leaf == _MANIFEST


def _clean_member_path(raw: str) -> Path | None:
    """校验并清洗归档成员相对路径；忽略系统元数据文件，遇到路径穿越抛出 ArchiveError。"""
    if not raw or "\x00" in raw or any(ord(ch) < 32 for ch in raw):
        raise ArchiveError(f"压缩包包含非法文件名：{raw!r}")
    normalized = raw.replace("\\", "/")
    if normalized.startswith("/") or _WINDOWS_DRIVE.match(normalized):
        raise ArchiveError(f"压缩包包含绝对路径（已拦截）：{raw}")
    while normalized.startswith("./"):
        normalized = normalized[2:]
    normalized = normalized.rstrip("/")
    if not normalized:
        return None
    parts = tuple(p for p in normalized.split("/") if p and p != ".")
    if not parts:
        return None
    if any(p == ".." for p in parts):
        raise ArchiveError(f"压缩包包含越界路径（已拦截）：{raw}")
    if _is_ignored_meta(parts):
        return None
    return Path(*parts)


def _is_gzip_head(head: bytes) -> bool:
    return head[:2] == b"\x1f\x8b"


def _is_binary_head(head: bytes) -> bool:
    return not _is_gzip_head(head) and b"\x00" in head


def _zip_is_special(info: zipfile.ZipInfo) -> bool:
    mode = info.external_attr >> 16
    if not mode:
        return False
    return stat.S_ISLNK(mode) or stat.S_ISFIFO(mode) or stat.S_ISCHR(mode) or stat.S_ISBLK(mode) or stat.S_ISSOCK(mode)


def _stream_copy(
    src,
    dest: Path,
    *,
    max_file_bytes: int,
    max_total_bytes: int,
    remaining_total: int,
    member_name: str,
) -> tuple[int, bytes]:
    """流式写出单个成员并统计真实字节数，返回 (written, head_8kb)。"""
    dest.parent.mkdir(parents=True, exist_ok=True)
    written = 0
    head = bytearray()
    with dest.open("wb") as out:
        while chunk := src.read(_CHUNK_BYTES):
            written += len(chunk)
            if written > max_file_bytes:
                raise ArchiveError(
                    f"压缩包内文件「{member_name}」解压后超过单文件上限（{max_file_bytes} 字节）"
                )
            if written > remaining_total:
                raise ArchiveError(
                    f"压缩包解压总大小超过上限（{max_total_bytes} 字节），已中止解压"
                )
            if len(head) < _SNIFF_BYTES:
                need = _SNIFF_BYTES - len(head)
                head.extend(chunk[:need])
            out.write(chunk)
    return written, bytes(head)


def _load_cached(final_dir: Path, archive_name: str) -> ExtractResult | None:
    manifest_path = final_dir / _MANIFEST
    if not manifest_path.is_file():
        return None
    try:
        data = json.loads(manifest_path.read_text(encoding="utf-8"))
        files = tuple((final_dir / rel).resolve() for rel in data["files"])
        base = final_dir.resolve()
        if not files or not all(f.is_file() and f.is_relative_to(base) for f in files):
            return None
        return ExtractResult(
            archive_name=archive_name,
            dest_dir=base,
            files=files,
            total_bytes=int(data.get("total_bytes", 0)),
            skipped_binary=int(data.get("skipped_binary", 0)),
            skipped_empty=int(data.get("skipped_empty", 0)),
            skipped_links=int(data.get("skipped_links", 0)),
            skipped_meta=int(data.get("skipped_meta", 0)),
            cached=True,
        )
    except (OSError, ValueError, KeyError, TypeError):
        return None


def _extract_into(
    archive_path: Path,
    work_dir: Path,
    *,
    archive_name: str,
    max_files: int,
    max_file_bytes: int,
    max_total_bytes: int,
    max_members: int,
    keep_all: bool = False,
    skip_dirs: frozenset[str] = frozenset(),
) -> tuple[list[str], int, int, int, int, int]:
    """keep_all 保留空文件和二进制文件（代码目录里的空 `__init__.py` 不能丢）；路径经过 skip_dirs 的成员跳过。"""
    base = work_dir.resolve()
    extracted_rels: list[str] = []
    total_bytes = 0
    skipped_binary = 0
    skipped_empty = 0
    skipped_links = 0
    skipped_meta = 0
    seen_targets: set[Path] = set()

    def handle_member(raw_name: str, opener) -> None:
        nonlocal total_bytes, skipped_binary, skipped_empty, skipped_meta
        rel = _clean_member_path(raw_name)
        if rel is None or (skip_dirs and any(p.rstrip(" .").casefold() in skip_dirs for p in rel.parts)):
            skipped_meta += 1
            return
        target = (base / rel).resolve()
        if not target.is_relative_to(base) or target == base:
            raise ArchiveError(f"压缩包包含越界路径（已拦截）：{raw_name}")
        if target in seen_targets:
            return
        if len(extracted_rels) >= max_files:
            raise ArchiveError(f"压缩包内可读文件数超过上限（最多 {max_files} 个）")
        with opener() as src:
            written, head = _stream_copy(
                src,
                target,
                max_file_bytes=max_file_bytes,
                max_total_bytes=max_total_bytes,
                remaining_total=max_total_bytes - total_bytes,
                member_name=raw_name,
            )
        if written == 0 and not keep_all:
            target.unlink(missing_ok=True)
            skipped_empty += 1
            return
        if not keep_all and _is_binary_head(head):
            target.unlink(missing_ok=True)
            skipped_binary += 1
            return
        seen_targets.add(target)
        total_bytes += written
        extracted_rels.append(rel.as_posix())

    lower = archive_name.lower()
    if lower.endswith(".zip"):
        try:
            with zipfile.ZipFile(archive_path, "r") as zf:
                infos = zf.infolist()
                if len(infos) > max_members:
                    raise ArchiveError(f"压缩包条目数超过上限（最多 {max_members} 条）")
                for info in infos:
                    if info.is_dir():
                        continue
                    if _zip_is_special(info):
                        skipped_links += 1
                        continue
                    handle_member(info.filename, lambda i=info: zf.open(i, "r"))
        except (zipfile.BadZipFile, RuntimeError, OSError, zlib.error, EOFError, UnicodeDecodeError) as exc:
            if isinstance(exc, ArchiveError):
                raise
            raise ArchiveError(f"无法解压 ZIP 文件「{archive_name}」：{exc}") from exc
    else:
        try:
            with tarfile.open(archive_path, "r:*") as tf:
                count = 0
                for member in tf:
                    count += 1
                    if count > max_members:
                        raise ArchiveError(f"压缩包条目数超过上限（最多 {max_members} 条）")
                    if member.isdir():
                        continue
                    if not member.isreg():
                        skipped_links += 1
                        continue

                    def _open_tar(m=member):
                        fh = tf.extractfile(m)
                        if fh is None:
                            raise ArchiveError(f"无法读取归档成员：{m.name}")
                        return fh

                    handle_member(member.name, _open_tar)
        except (tarfile.TarError, OSError) as exc:
            if isinstance(exc, ArchiveError):
                raise
            raise ArchiveError(f"无法解压归档文件「{archive_name}」：{exc}") from exc

    extracted_rels.sort()
    return extracted_rels, total_bytes, skipped_binary, skipped_empty, skipped_links, skipped_meta


def extract_archive(
    archive_path: str | os.PathLike[str],
    *,
    dest_root: Path | None = None,
    display_name: str | None = None,
    max_files: int = MAX_ARCHIVE_FILES,
    max_file_bytes: int = MAX_EXTRACTED_FILE_BYTES,
    max_total_bytes: int = MAX_EXTRACTED_TOTAL_BYTES,
    max_members: int = MAX_ARCHIVE_MEMBERS,
) -> ExtractResult:
    """安全解压压缩包到内容寻址目录，返回解压出的可读日志/文本文件路径列表。"""
    from .inputs import data_dir

    source = Path(archive_path).expanduser().resolve()
    if not source.is_file():
        raise ArchiveError(f"压缩包不存在：{archive_path}")
    archive_name = _safe_filename(display_name or source.name, "archive.zip")
    if not is_archive_name(archive_name):
        raise ArchiveError(f"不支持的压缩包格式：{archive_name}")

    root = (dest_root or (data_dir() / "archives")).expanduser().resolve()
    root.mkdir(parents=True, exist_ok=True)
    digest = _file_sha256(source)[:16]
    final_dir = root / f"{_archive_stem(archive_name)}-{digest}"

    cached = _load_cached(final_dir, archive_name)
    if cached is not None:
        return cached

    work_dir = root / f".tmp-{uuid.uuid4().hex[:12]}"
    work_dir.mkdir(parents=True, exist_ok=True)
    try:
        rels, total_bytes, skipped_binary, skipped_empty, skipped_links, skipped_meta = _extract_into(
            source,
            work_dir,
            archive_name=archive_name,
            max_files=max_files,
            max_file_bytes=max_file_bytes,
            max_total_bytes=max_total_bytes,
            max_members=max_members,
        )
        if not rels:
            notes = []
            if skipped_binary:
                notes.append(f"跳过 {skipped_binary} 个二进制文件")
            if skipped_empty:
                notes.append(f"跳过 {skipped_empty} 个空文件")
            if skipped_links:
                notes.append(f"跳过 {skipped_links} 个链接/特殊条目")
            extra = f"（{'，'.join(notes)}）" if notes else ""
            raise ArchiveError(f"压缩包「{archive_name}」里没有可读的日志或文本文件{extra}")
        manifest = {
            "archive_name": archive_name,
            "files": rels,
            "total_bytes": total_bytes,
            "skipped_binary": skipped_binary,
            "skipped_empty": skipped_empty,
            "skipped_links": skipped_links,
            "skipped_meta": skipped_meta,
        }
        (work_dir / _MANIFEST).write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
        try:
            if final_dir.exists():
                cached = _load_cached(final_dir, archive_name)
                if cached is not None:
                    shutil.rmtree(work_dir, ignore_errors=True)
                    return cached
                shutil.rmtree(final_dir, ignore_errors=True)
            work_dir.rename(final_dir)
        except OSError:
            cached = _load_cached(final_dir, archive_name)
            if cached is not None:
                shutil.rmtree(work_dir, ignore_errors=True)
                return cached
            raise
    except Exception:
        shutil.rmtree(work_dir, ignore_errors=True)
        raise

    resolved_base = final_dir.resolve()
    return ExtractResult(
        archive_name=archive_name,
        dest_dir=resolved_base,
        files=tuple((resolved_base / rel).resolve() for rel in rels),
        total_bytes=total_bytes,
        skipped_binary=skipped_binary,
        skipped_empty=skipped_empty,
        skipped_links=skipped_links,
        skipped_meta=skipped_meta,
        cached=False,
    )


def ingest_upload(filename: str, temp_path: Path, *, uploads_root: Path) -> dict[str, Any]:
    """接纳一个已落盘到临时路径的上传文件：压缩包安全解压，文本/.gz 日志按内容哈希落盘。"""
    safe_name = _safe_filename(filename, "upload.log")
    uploads_root = uploads_root.expanduser().resolve()
    uploads_root.mkdir(parents=True, exist_ok=True)
    size = temp_path.stat().st_size
    if size == 0:
        raise ArchiveError(f"「{safe_name}」是空文件")
    if size > MAX_UPLOAD_BYTES:
        raise ArchiveError(f"「{safe_name}」超过上传大小上限（{MAX_UPLOAD_BYTES // (1024 * 1024)} MB）")

    if is_archive_name(safe_name):
        res = extract_archive(temp_path, dest_root=uploads_root / "archives", display_name=safe_name)
        return {
            "archive": True,
            "name": safe_name,
            "files": [str(p) for p in res.files],
            "extracted": len(res.files),
            "skipped_binary": res.skipped_binary,
            "skipped_empty": res.skipped_empty,
            "skipped_links": res.skipped_links,
            "total_bytes": res.total_bytes,
        }

    with temp_path.open("rb") as fh:
        head = fh.read(_SNIFF_BYTES)
    if _is_binary_head(head):
        raise ArchiveError(f"「{safe_name}」看起来是二进制文件，仅支持日志/文本、.gz 以及 .zip / .tar.gz 压缩包")

    digest = _file_sha256(temp_path)[:16]
    files_dir = uploads_root / "files"
    files_dir.mkdir(parents=True, exist_ok=True)
    target = (files_dir / f"{digest}-{safe_name}").resolve()
    if not target.is_file():
        shutil.copyfile(temp_path, target)
    return {
        "archive": False,
        "name": safe_name,
        "files": [str(target)],
        "extracted": 1,
        "skipped_binary": 0,
        "skipped_empty": 0,
        "skipped_links": 0,
        "total_bytes": size,
    }
