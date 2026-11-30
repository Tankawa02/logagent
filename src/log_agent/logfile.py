"""日志文件读取底座：编码探测、.gz 透明解压、稀疏行索引、超长行截断。

所有日志工具都通过 `open_log()` 拿到一个带缓存的 `LogFile`，避免每次调用都
从头探测编码、从第一行数到目标行。
"""

from __future__ import annotations

import codecs
import gzip
import io
import os
import threading
from collections import OrderedDict
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

# 每隔多少行记录一次字节偏移。1 万行一个点：GB 级日志索引也只有几百个整数。
INDEX_STEP = 10_000

# 单行返回给模型的最大字符数。超长 JSON / SQL 行会被截断，避免一行撑爆上下文。
# 业务日志里路由、降级原因这类关键字段常埋在长 JSON 的后半段，500 太容易截掉。
MAX_LINE_CHARS = 1000
# 搜索命中行本身是证据，给更大的额度，并以命中位置为中心截取。
HIT_LINE_CHARS = 2000

_SNIFF_BYTES = 64 * 1024

# 用户通过 --encoding 或 LOG_AGENT_ENCODING 强制指定时生效；Web 会话通过 ContextVar 隔离覆盖
_forced_encoding: str | None = os.environ.get("LOG_AGENT_ENCODING") or None
_UNSET: Any = object()
_forced_encoding_ctx: ContextVar[Any] = ContextVar("log_agent_forced_encoding", default=_UNSET)

# 分块二进制预检大小（用于私钥预检等快速跳过）
_PRESCAN_CHUNK_BYTES = 1024 * 1024


def forced_encoding() -> str | None:
    value = _forced_encoding_ctx.get()
    return _forced_encoding if value is _UNSET else value


def set_forced_encoding(encoding: str | None) -> None:
    global _forced_encoding
    if encoding:
        codecs.lookup(encoding)  # 非法编码名立刻报错，而不是等到读文件时
    _forced_encoding = encoding or None


@contextmanager
def override_forced_encoding(encoding: str | None) -> Iterator[None]:
    """在当前执行上下文中覆盖强制编码，不影响其他并发会话与全局默认值。"""
    if encoding:
        codecs.lookup(encoding)
    token = _forced_encoding_ctx.set(encoding or None)
    try:
        yield
    finally:
        _forced_encoding_ctx.reset(token)


def _is_gzip(path: Path) -> bool:
    try:
        with path.open("rb") as f:
            return f.read(2) == b"\x1f\x8b"
    except OSError:
        return False


def _open_binary(path: Path, gz: bool) -> io.BufferedIOBase:
    if gz:
        return gzip.open(path, "rb")  # type: ignore[return-value]
    return path.open("rb")


def detect_encoding(sample: bytes) -> str:
    """按 BOM → UTF-8 → GB18030 → latin-1 的顺序猜编码。

    GB18030 是 GBK 的超集，中文 Windows 上 Java/.NET 服务默认写出的日志就是它。
    PowerShell 5 的 `>` 重定向会写 UTF-16LE（带 BOM），这里也能识别。
    """
    if sample.startswith(codecs.BOM_UTF8):
        return "utf-8-sig"
    if sample.startswith(codecs.BOM_UTF16_LE) or sample.startswith(codecs.BOM_UTF16_BE):
        return "utf-16"
    if not sample:
        return "utf-8"

    # 采样可能在多字节字符中间截断，用增量解码器且 final=False 忽略尾部残缺
    for candidate in ("utf-8", "gb18030"):
        try:
            codecs.getincrementaldecoder(candidate)().decode(sample, final=False)
            return candidate
        except UnicodeDecodeError:
            continue
    return "latin-1"


def clip_line(text: str, limit: int = MAX_LINE_CHARS, focus: int | None = None) -> str:
    """截断超长行。给出 focus（命中位置）时，截取命中点附近的窗口，避免关键字段被截掉。"""
    if len(text) <= limit:
        return text
    if focus is None or focus < limit * 3 // 4:
        return f"{text[:limit]} …(本行共 {len(text)} 字，已截断)"
    start = max(0, focus - limit // 3)
    end = min(len(text), start + limit)
    start = max(0, end - limit)
    tail = " …" if end < len(text) else ""
    return f"… {text[start:end]}{tail}(本行共 {len(text)} 字，已截断，显示第 {start + 1}-{end} 字)"


@dataclass
class LogFile:
    path: Path
    gz: bool
    encoding: str
    size: int
    mtime_ns: int
    # checkpoints[k] = 第 k*INDEX_STEP+1 行的字节偏移（未压缩流中的偏移）
    checkpoints: list[int] = field(default_factory=lambda: [0])
    total_lines: int | None = None
    # 打开时显式指定的编码（--encoding / Web 会话设置）；None 表示自动探测
    forced: str | None = None
    lock: threading.Lock = field(default_factory=threading.Lock, repr=False)
    # 全文扫描类结果（如日志概览）的缓存。文件一变 open_log 就会换新对象，缓存随之失效。
    scan_cache: dict[Any, Any] = field(default_factory=dict, repr=False)
    # 串行化同一文件的全文扫描：并行子代理同时要概览时，后到的等前一个算完直接命中缓存。
    scan_lock: threading.Lock = field(default_factory=threading.Lock, repr=False)

    @property
    def byte_oriented(self) -> bool:
        # UTF-16 不能按 b"\n" 切行，只能走文本模式线性扫描
        return not self.encoding.startswith("utf-16")

    def _decode(self, raw: bytes) -> str:
        return raw.decode(self.encoding, errors="replace").rstrip("\r\n")

    def iter_lines(self, start_line: int = 1) -> Iterator[tuple[int, str]]:
        """从 start_line 开始逐行产出 (行号, 文本)，顺路补全稀疏索引。"""
        start_line = max(1, start_line)
        if not self.byte_oriented:
            yield from self._iter_text_mode(start_line)
            return

        with self.lock:
            slot = min((start_line - 1) // INDEX_STEP, len(self.checkpoints) - 1)
            offset = self.checkpoints[slot]
        lineno = slot * INDEX_STEP + 1

        with _open_binary(self.path, self.gz) as f:
            f.seek(offset)
            pos = offset
            for raw in f:
                if (lineno - 1) % INDEX_STEP == 0:
                    slot = (lineno - 1) // INDEX_STEP
                    with self.lock:
                        if slot == len(self.checkpoints):
                            self.checkpoints.append(pos)
                pos += len(raw)
                if lineno >= start_line:
                    yield lineno, self._decode(raw)
                lineno += 1
            with self.lock:
                self.total_lines = lineno - 1

    def _iter_text_mode(self, start_line: int) -> Iterator[tuple[int, str]]:
        with _open_binary(self.path, self.gz) as raw:
            text = io.TextIOWrapper(raw, encoding=self.encoding, errors="replace", newline=None)
            lineno = 0
            for lineno, line in enumerate(text, start=1):
                if lineno >= start_line:
                    yield lineno, line.rstrip("\r\n")
            self.total_lines = lineno

    def iter_lines_matching(self, start_line: int, needle: bytes) -> Iterator[tuple[int, str]]:
        """字节级预筛：只对包含 needle 的行解码并产出 (行号, 文本)，同时顺路补全稀疏索引。"""
        start_line = max(1, start_line)
        if not self.byte_oriented:
            yield from self._iter_text_mode(start_line)
            return

        with self.lock:
            slot = min((start_line - 1) // INDEX_STEP, len(self.checkpoints) - 1)
            offset = self.checkpoints[slot]
        lineno = slot * INDEX_STEP + 1

        with _open_binary(self.path, self.gz) as f:
            f.seek(offset)
            pos = offset
            for raw in f:
                if (lineno - 1) % INDEX_STEP == 0:
                    slot = (lineno - 1) // INDEX_STEP
                    with self.lock:
                        if slot == len(self.checkpoints):
                            self.checkpoints.append(pos)
                pos += len(raw)
                if lineno >= start_line and needle in raw:
                    yield lineno, self._decode(raw)
                lineno += 1
            with self.lock:
                self.total_lines = lineno - 1

    def contains_ascii_bytes(self, marker: bytes) -> bool:
        """快速分块检测原始字节流是否包含指定 ASCII 标记；UTF-16 等非字节流编码保守返回 True。"""
        if not marker or not self.byte_oriented:
            return True
        overlap = max(0, len(marker) - 1)
        tail = b""
        with _open_binary(self.path, self.gz) as f:
            while chunk := f.read(_PRESCAN_CHUNK_BYTES):
                if marker in (tail + chunk):
                    return True
                tail = chunk[-overlap:] if overlap else b""
        return False

    def count_lines(self) -> int:
        if self.total_lines is None:
            for _ in self.iter_lines(1):
                pass
        return self.total_lines or 0


MAX_CACHE = 64
_CACHE: OrderedDict[str, LogFile] = OrderedDict()
_CACHE_LOCK = threading.Lock()


def clear_cache() -> None:
    with _CACHE_LOCK:
        _CACHE.clear()


def open_log(path: str | os.PathLike[str], encoding: str | None = None, *, ignore_global: bool = False) -> LogFile:
    """拿到日志文件句柄（带缓存）。文件被改写（大小或修改时间变化）时自动失效重建。

    encoding 显式指定时优先于全局 --encoding，供 Web 界面按会话设置读取，不改动全局状态。
    ignore_global=True 且 encoding=None 时始终自动检测编码。

    Raises:
        FileNotFoundError: 文件不存在或不是普通文件。
    """
    p = Path(path).expanduser()
    if not p.is_file():
        raise FileNotFoundError(str(path))
    stat = p.stat()
    forced = encoding or (None if ignore_global else forced_encoding())
    if encoding:
        codecs.lookup(encoding)
    # 同一文件按不同强制编码打开时互不复用：行索引与扫描结果都依赖解码方式
    key = f"{p.resolve()}\0{forced or ''}"

    def fresh(cached: LogFile | None) -> bool:
        return bool(cached and cached.size == stat.st_size and cached.mtime_ns == stat.st_mtime_ns)

    with _CACHE_LOCK:
        cached = _CACHE.get(key)
        if fresh(cached):
            _CACHE.move_to_end(key)
            return cached

    gz = _is_gzip(p)
    if forced:
        detected = forced
    else:
        with _open_binary(p, gz) as f:
            detected = detect_encoding(f.read(_SNIFF_BYTES))

    log = LogFile(path=p, gz=gz, encoding=detected, size=stat.st_size, mtime_ns=stat.st_mtime_ns, forced=forced)
    with _CACHE_LOCK:
        # 并行子代理可能同时打开同一文件：谁先登记就用谁的，索引和扫描缓存才能共享
        cached = _CACHE.get(key)
        if fresh(cached):
            _CACHE.move_to_end(key)
            return cached
        _CACHE[key] = log
        _CACHE.move_to_end(key)
        while len(_CACHE) > MAX_CACHE:
            _CACHE.popitem(last=False)
    return log


def read_text_file(path: Path) -> str:
    """读取源码等小文本文件：同样走编码探测，避免 GBK 源码注释变乱码。

    --encoding 只针对日志，源码和日志常常不是同一种编码，所以这里始终自动探测。
    """
    data = path.read_bytes()
    encoding = detect_encoding(data[:_SNIFF_BYTES])
    return data.decode(encoding, errors="replace")
