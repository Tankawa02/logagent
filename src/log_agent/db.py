"""SQLite 连接与表结构初始化辅助：统一启用 WAL、busy_timeout，并缓存已初始化状态。"""

from __future__ import annotations

import os
import sqlite3
import threading
from pathlib import Path

DEFAULT_TIMEOUT = 10.0
BUSY_TIMEOUT_MS = 10_000
_INIT_LOCK = threading.Lock()
# 缓存 (kind, filename, st_dev, st_ino, schema_version)；
# 仅针对磁盘文件（:memory: 不缓存），文件重建或表结构变化时自动失效。
_INITIALIZED: set[tuple[str, str, int, int, int]] = set()
_MAX_INIT_ENTRIES = 256


def db_filename(conn: sqlite3.Connection) -> str | None:
    try:
        rows = conn.execute("PRAGMA database_list").fetchall()
    except sqlite3.Error:
        return None
    for _, name, filename in rows:
        if name == "main":
            return filename or None
    return None


def configure_connection(conn: sqlite3.Connection, *, busy_timeout_ms: int = BUSY_TIMEOUT_MS) -> sqlite3.Connection:
    """为 SQLite 连接启用 busy_timeout 与 WAL（磁盘库），降低并发读写锁冲突。"""
    conn.execute(f"PRAGMA busy_timeout = {int(busy_timeout_ms)}")
    if db_filename(conn):
        try:
            conn.execute("PRAGMA journal_mode = WAL")
            conn.execute("PRAGMA synchronous = NORMAL")
        except sqlite3.OperationalError:
            # 只读数据库或不支持 WAL 的文件系统上退回默认日志模式
            pass
    return conn


def connect_db(
    path: str | Path,
    *,
    check_same_thread: bool = False,
    timeout: float = DEFAULT_TIMEOUT,
) -> sqlite3.Connection:
    conn = sqlite3.connect(str(path), check_same_thread=check_same_thread, timeout=timeout)
    return configure_connection(conn, busy_timeout_ms=int(timeout * 1000))


def _identity(conn: sqlite3.Connection, kind: str) -> tuple[str, str, int, int, int] | None:
    filename = db_filename(conn)
    if not filename:
        return None
    try:
        st = os.stat(filename)
        row = conn.execute("PRAGMA schema_version").fetchone()
    except (OSError, sqlite3.Error):
        return None
    if row is None:
        return None
    return (kind, filename, st.st_dev, st.st_ino, int(row[0]))


def is_schema_ready(conn: sqlite3.Connection, kind: str) -> bool:
    key = _identity(conn, kind)
    if key is None:
        return False
    with _INIT_LOCK:
        return key in _INITIALIZED


def mark_schema_ready(conn: sqlite3.Connection, kind: str) -> None:
    key = _identity(conn, kind)
    if key is None:
        return
    with _INIT_LOCK:
        if len(_INITIALIZED) >= _MAX_INIT_ENTRIES:
            _INITIALIZED.clear()
        _INITIALIZED.add(key)


def clear_schema_cache() -> None:
    with _INIT_LOCK:
        _INITIALIZED.clear()
