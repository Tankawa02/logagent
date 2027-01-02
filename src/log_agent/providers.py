"""模型提供商解析与 Google Gemini（langchain-google-genai）辅助工具。

统一约定：
- OpenAI 兼容模型：`openai:<model>`（缺省前缀），使用 `OPENAI_API_KEY` + `base_url` / `OPENAI_BASE_URL`
- Google Gemini 模型：`google_genai:<model>`（同时兼容 `google:` / `gemini:` 简写与裸 `gemini-*` 模型名），
  使用 `GOOGLE_API_KEY`（回退 `GEMINI_API_KEY`）+ `google_base_url` / `GOOGLE_BASE_URL`
"""

from __future__ import annotations

import os
import re
import threading
from collections.abc import AsyncIterator, Iterator
from typing import Any

OPENAI_PROVIDER = "openai"
GOOGLE_PROVIDER = "google_genai"
GOOGLE_ALIASES = frozenset({"google_genai", "google", "gemini"})

OPENAI_API_KEY_ENV = "OPENAI_API_KEY"
GOOGLE_API_KEY_ENV = "GOOGLE_API_KEY"
GEMINI_API_KEY_ENV = "GEMINI_API_KEY"
OPENAI_BASE_URL_ENV = "OPENAI_BASE_URL"
GOOGLE_BASE_URL_ENV = "GOOGLE_BASE_URL"

_GOOGLE_API_VERSION_SUFFIX = re.compile(r"/(v1(?:alpha|beta)?)$", re.IGNORECASE)


def normalize_model_id(raw: str) -> str:
    """把模型名规范为 `<provider>:<model>`；兼容 `google:` / `gemini:` 简写与裸 `gemini-*`。"""
    text = (raw or "").strip()
    if not text:
        return ""
    if ":" in text:
        head, rest = text.split(":", 1)
        head_clean = head.strip().lower()
        rest_clean = rest.strip()
        if head_clean in GOOGLE_ALIASES:
            if rest_clean.startswith("models/"):
                rest_clean = rest_clean[len("models/"):]
            return f"{GOOGLE_PROVIDER}:{rest_clean}"
        return f"{head.strip()}:{rest_clean}"
    if text.lower().startswith("models/gemini"):
        return f"{GOOGLE_PROVIDER}:{text[len('models/'):]}"
    if text.lower().startswith("gemini"):
        return f"{GOOGLE_PROVIDER}:{text}"
    return f"{OPENAI_PROVIDER}:{text}"


def model_provider(model: str) -> str:
    normalized = normalize_model_id(model)
    if ":" not in normalized:
        return OPENAI_PROVIDER
    return normalized.split(":", 1)[0]


def is_google_model(model: str) -> bool:
    return model_provider(model) == GOOGLE_PROVIDER


def strip_provider(model: str) -> str:
    """去掉 provider 前缀，返回传给 SDK 的裸模型名（Google 同步去掉可选的 `models/` 前缀）。"""
    normalized = normalize_model_id(model)
    name = normalized.split(":", 1)[1] if ":" in normalized else normalized
    if is_google_model(normalized) and name.startswith("models/"):
        return name[len("models/"):]
    return name


def split_google_base_url(base_url: str | None) -> tuple[str | None, str | None]:
    """拆分 Google 代理地址与显式版本后缀，避免 google-genai SDK 拼出 `/v1beta/v1beta`。

    示例：
    - `None` / `""` -> `(None, None)`
    - `https://gw.example.com` -> `("https://gw.example.com", None)`
    - `https://gw.example.com/v1beta` -> `("https://gw.example.com", "v1beta")`
    - `https://gw.example.com/gemini/v1` -> `("https://gw.example.com/gemini", "v1")`
    """
    cleaned = (base_url or "").strip().rstrip("/")
    if not cleaned:
        return None, None
    match = _GOOGLE_API_VERSION_SUFFIX.search(cleaned)
    if match:
        root = cleaned[: match.start()].rstrip("/")
        if root:
            return root, match.group(1).lower()
    return cleaned, None


def openai_api_key_from_env() -> str:
    return os.environ.get(OPENAI_API_KEY_ENV, "").strip()


def google_api_key_from_env() -> str:
    return os.environ.get(GOOGLE_API_KEY_ENV, "").strip() or os.environ.get(GEMINI_API_KEY_ENV, "").strip()


def google_api_key_env_name() -> str | None:
    if os.environ.get(GOOGLE_API_KEY_ENV, "").strip():
        return GOOGLE_API_KEY_ENV
    if os.environ.get(GEMINI_API_KEY_ENV, "").strip():
        return GEMINI_API_KEY_ENV
    return None


def google_base_url_from_env() -> str | None:
    return os.environ.get(GOOGLE_BASE_URL_ENV, "").strip() or None


def has_provider_key(model: str) -> bool:
    if is_google_model(model):
        return bool(google_api_key_from_env())
    return bool(openai_api_key_from_env())


def has_any_api_key() -> bool:
    return bool(openai_api_key_from_env() or google_api_key_from_env())


# ---------------------------------------------------------------------------
# google-genai SSE 兼容补丁（WHATWG SSE 9.2.6 允许 `data:` 后不带空格）
# ---------------------------------------------------------------------------

_SSE_PATCH_LOCK = threading.Lock()
_SSE_PATCH_ATTR = "_log_agent_sse_compat"
_SSE_META_PREFIXES = ("event:", "id:", "retry:")


class _SseLineAccumulator:
    """按 WHATWG SSE 规范聚合并还原流式块，兼容 `data:{...}` 与 `data: {...}`。"""

    __slots__ = ("_chunk", "_balance", "_data_buffer")

    def __init__(self) -> None:
        self._chunk = ""
        self._balance = 0
        self._data_buffer: list[str] = []

    def feed(self, raw_line: str) -> str | None:
        line = raw_line.rstrip("\r")
        if not line:
            if self._data_buffer:
                payload = "\n".join(self._data_buffer)
                self._data_buffer.clear()
                return None if payload.strip() == "[DONE]" else payload
            return None

        if line.startswith("data:"):
            rest = line[5:]
            if rest.startswith(" "):
                rest = rest[1:]
            if rest.strip() == "[DONE]" and not self._data_buffer:
                return None
            self._data_buffer.append(rest)
            return None

        if self._balance == 0 and not self._chunk:
            if line.startswith(":") or line.startswith(_SSE_META_PREFIXES):
                return None

        for ch in line:
            if ch == "{":
                self._balance += 1
            elif ch == "}":
                self._balance -= 1

        self._chunk += line
        if self._balance == 0:
            payload = self._chunk
            self._chunk = ""
            return payload
        return None

    def flush(self) -> list[str]:
        out: list[str] = []
        if self._chunk:
            out.append(self._chunk)
            self._chunk = ""
        if self._data_buffer:
            payload = "\n".join(self._data_buffer)
            self._data_buffer.clear()
            if payload.strip() != "[DONE]":
                out.append(payload)
        return out


def install_google_sse_compat() -> None:
    """修复 google-genai HttpResponse 仅识别 `data: `（强制带空格）导致中转网关 `data:{}` 报错的问题。"""
    from google.genai import _api_client

    http_response_cls = _api_client.HttpResponse
    if getattr(http_response_cls, _SSE_PATCH_ATTR, False):
        return
    with _SSE_PATCH_LOCK:
        if getattr(http_response_cls, _SSE_PATCH_ATTR, False):
            return

        def _iter_response_stream(self: Any) -> Iterator[str]:
            requests_module = _api_client._common.loaded_requests()
            if not (
                isinstance(self.response_stream, _api_client._HTTPX_RESPONSE_TYPES)
                or (
                    requests_module is not None
                    and isinstance(self.response_stream, requests_module.Response)
                )
            ):
                raise TypeError(
                    "Expected self.response_stream to be an httpx.Response object, "
                    f"but got {type(self.response_stream).__name__}."
                )

            acc = _SseLineAccumulator()
            if isinstance(self.response_stream, _api_client._HTTPX_RESPONSE_TYPES):
                lines = self.response_stream.iter_lines()
            else:
                lines = self.response_stream.iter_lines(decode_unicode=True)
            for line in lines:
                emitted = acc.feed(line)
                if emitted is not None:
                    yield emitted
            yield from acc.flush()

        async def _aiter_response_stream(self: Any) -> AsyncIterator[str]:
            has_aiohttp = _api_client.has_aiohttp
            aiohttp = getattr(_api_client, "aiohttp", None)
            is_valid = isinstance(self.response_stream, _api_client._HTTPX_RESPONSE_TYPES) or (
                has_aiohttp and aiohttp is not None and isinstance(self.response_stream, aiohttp.ClientResponse)
            )
            if not is_valid:
                raise TypeError(
                    "Expected self.response_stream to be an httpx.Response or"
                    " aiohttp.ClientResponse object, but got"
                    f" {type(self.response_stream).__name__}."
                )

            acc = _SseLineAccumulator()
            if isinstance(self.response_stream, _api_client._HTTPX_RESPONSE_TYPES):
                response_stream: Any = self.response_stream
                try:
                    async for line in response_stream.aiter_lines():
                        emitted = acc.feed(line)
                        if emitted is not None:
                            yield emitted
                    for item in acc.flush():
                        yield item
                finally:
                    await response_stream.aclose()
            elif has_aiohttp and aiohttp is not None and isinstance(self.response_stream, aiohttp.ClientResponse):
                read_limit = getattr(_api_client, "READ_BUFFER_SIZE", None)
                try:
                    while True:
                        try:
                            if read_limit is not None:
                                line_bytes = await self.response_stream.content.readline(max_line_length=read_limit)
                            else:
                                line_bytes = await self.response_stream.content.readline()
                        except TypeError:
                            line_bytes = await self.response_stream.content.readline()
                        if not line_bytes:
                            break
                        emitted = acc.feed(line_bytes.decode("utf-8").rstrip("\r\n"))
                        if emitted is not None:
                            yield emitted
                    for item in acc.flush():
                        yield item
                finally:
                    self.response_stream.release()

        http_response_cls._iter_response_stream = _iter_response_stream
        http_response_cls._aiter_response_stream = _aiter_response_stream
        setattr(http_response_cls, _SSE_PATCH_ATTR, True)
