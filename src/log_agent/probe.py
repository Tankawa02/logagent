"""真正连一次模型服务：`doctor --ping` 和 `init` 用来验证 Key、网关和模型名。

只发一次最小请求（一句 "ping"，限制输出 token），不重试、超时较短，失败时把接口异常翻译成可操作的提示。
结果里只带主机名，不带完整 URL 和 Key。
"""

from __future__ import annotations

import os
import re
import time
from collections.abc import Callable
from concurrent.futures import TimeoutError as FutureTimeout
from dataclasses import dataclass
from threading import Thread
from typing import Any
from urllib.parse import urlsplit

PING_TIMEOUT = 20.0
API_KEY_ENV = "OPENAI_API_KEY"
_PING_PROMPT = "ping. Reply with exactly: ok"
# 有些模型（o 系列、部分网关）不接受 max_tokens，被拒时去掉上限再试一次
# SDK 自己的超时之外再留一点余量，正常情况下先由 SDK 报超时（信息更具体）
_GRACE_SECONDS = 2.0
_MAX_TOKENS_HINTS = ("max_tokens", "max_completion_tokens", "max_output_tokens")


@dataclass
class ProbeResult:
    ok: bool
    message: str
    latency: float = 0.0
    served_model: str = ""


def api_key() -> str:
    return os.environ.get(API_KEY_ENV, "").strip()


def mask_key(key: str) -> str:
    """只显示前 3 位和后 4 位，短 Key 整个遮住。"""
    if len(key) < 12:
        return "*" * len(key)
    return f"{key[:3]}…{key[-4:]}"


def endpoint_label(base_url: str | None) -> str:
    if not base_url:
        return "官方接口"
    try:
        host = urlsplit(base_url).hostname
    except ValueError:
        host = None
    return host or "（接口地址格式无效）"


def _text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):  # 多段内容（Anthropic / Responses API）
        return "".join(part.get("text", "") if isinstance(part, dict) else str(part) for part in content)
    return str(content or "")


def _describe(exc: BaseException, timeout: float) -> str:
    from .netguard import describe_api_error

    message = describe_api_error(exc, retries=0, timeout=timeout)
    if message:
        return message
    first = (str(exc).strip().splitlines() or [type(exc).__name__])[0]
    return f"{type(exc).__name__}: {first}"


def _bounded(call: Callable[[], Any], deadline: float) -> Any:
    """在工作线程里执行，最多等 deadline 秒；SDK 自己的超时不生效时也不会卡住命令行。"""
    if deadline <= 0:
        raise FutureTimeout
    result: list[Any] = []
    errors: list[BaseException] = []

    def run() -> None:
        try:
            result.append(call())
        except BaseException as exc:  # preserve exceptions raised in the worker
            errors.append(exc)

    worker = Thread(target=run, name="log-agent-ping", daemon=True)
    worker.start()
    worker.join(deadline)
    if worker.is_alive():
        raise FutureTimeout
    if errors:
        raise errors[0]
    return result[0]


def ping(
    model: str,
    base_url: str | None,
    *,
    google_base_url: str | None = None,
    timeout: float = PING_TIMEOUT,
    chat_model: Any = None,
) -> ProbeResult:
    """发一次最小请求。chat_model 供测试注入；正常使用时按 model / base_url 构造，和 analyze 用同一条路径。

    必须同时做到“不重试”和“按 timeout 超时”：provider 不接受这两个参数时直接报告不支持，
    不退回到默认构造（那样会用 provider 自己的重试和超时）。另外再用工作线程限定最长等待时间。
    """
    from .agent import _resolve_chat_model
    from .providers import is_google_model

    try:
        llm = chat_model if chat_model is not None else _resolve_chat_model(
            model, base_url, google_base_url=google_base_url, timeout=timeout, retries=0, strict=True
        )
    except (TypeError, ValueError) as exc:
        if isinstance(exc, TypeError) and any(option in str(exc) for option in ("timeout", "max_retries")):
            return ProbeResult(False, f"该模型 provider 不支持设置超时和重试次数，无法可靠地执行 --ping：{_describe(exc, timeout)}")
        return ProbeResult(False, f"无法创建模型客户端：{_describe(exc, timeout)}")
    except Exception as exc:  # noqa: BLE001 — 缺 provider 包、模型名格式不对等，都当成配置错误报给用户
        return ProbeResult(False, f"无法创建模型客户端：{_describe(exc, timeout)}")

    started = time.monotonic()
    deadline = started + timeout + _GRACE_SECONDS
    token_kw = {"max_output_tokens": 16} if is_google_model(model) else {"max_tokens": 16}
    try:
        try:
            reply = _bounded(lambda: llm.invoke(_PING_PROMPT, **token_kw), deadline - time.monotonic())
        except FutureTimeout:
            raise
        except Exception as exc:  # noqa: BLE001
            if not any(hint in str(exc) for hint in _MAX_TOKENS_HINTS):
                raise
            reply = _bounded(lambda: llm.invoke(_PING_PROMPT), deadline - time.monotonic())
    except FutureTimeout:
        return ProbeResult(False, f"模型接口在 {timeout:g}s 内没有响应。可以用 --ping-timeout 调大，或检查网络和网关。",
                           time.monotonic() - started)
    except Exception as exc:  # noqa: BLE001 — 接口错误统一翻译，不抛到命令行
        return ProbeResult(False, _describe(exc, timeout), time.monotonic() - started)
    latency = time.monotonic() - started
    meta = getattr(reply, "response_metadata", None) or {}
    served = str(meta.get("model_name") or meta.get("model") or meta.get("model_version") or "")
    text = " ".join(_text(getattr(reply, "content", "")).split())[:40]
    detail = f"返回“{text}”" if text else "返回为空（接口可用，但模型没有输出文字）"
    return ProbeResult(True, detail, latency, served)


def _natural_key(name: str) -> list[tuple[int, int | str]]:
    """自然排序：数字段按数值比较，glm-5.2 排在 glm-5.10 前面。"""
    return [(0, int(part)) if part.isdigit() else (1, part) for part in re.split(r"(\d+)", name.lower())]


_OPENAI_SKIP = (
    "embed", "whisper", "tts", "dall-e", "moderation", "image", "audio",
    "transcribe", "realtime", "rerank", "asr", "video",
)
_GOOGLE_SKIP = (
    "embed", "imagen", "veo", "aqa", "tts", "audio", "image",
    "video", "robotics", "bison", "gecko", "whisper", "dall-e", "moderation",
    "transcribe", "rerank", "asr",
)


def list_models(base_url: str | None, *, api_key: str | None = None, timeout: float = 10.0) -> list[str]:
    """列出 OpenAI 兼容接口上可用的模型 id（网关常常只开放一部分）。失败时抛出异常，由调用方决定是否忽略。"""
    from openai import OpenAI

    kwargs: dict[str, Any] = {"base_url": base_url or None, "timeout": timeout, "max_retries": 0}
    if api_key and api_key.strip():
        kwargs["api_key"] = api_key.strip()
    client = OpenAI(**kwargs)
    ids = sorted({item.id for item in client.models.list()}, key=_natural_key)
    # 嵌入 / 语音 / 图片 / 视频模型不能用来对话
    return [name for name in ids if not any(word in name.lower() for word in _OPENAI_SKIP)]


def _clean_google_model_name(raw: Any) -> str:
    text = str(raw or "").strip()
    if text.startswith("models/"):
        text = text[len("models/"):]
    return text


def _extract_google_models_payload(payload: Any, *, prefer_gemini_for_openai: bool = False) -> list[str]:
    """从 Gemini 原生格式（models）或中转网关 OpenAI 格式（data）里提取可用对话模型名。"""
    if not isinstance(payload, dict):
        return []
    native_items = payload.get("models") or payload.get("tunedModels") or payload.get("publisherModels")
    if isinstance(native_items, list):
        names: set[str] = set()
        for item in native_items:
            if not isinstance(item, dict):
                continue
            clean = _clean_google_model_name(item.get("name") or item.get("id"))
            if not clean:
                continue
            actions = item.get("supportedGenerationMethods") or item.get("supported_actions")
            if isinstance(actions, list) and actions and "generateContent" not in actions:
                continue
            if any(word in clean.lower() for word in _GOOGLE_SKIP):
                continue
            names.add(clean)
        if names:
            return sorted(names, key=_natural_key)

    openai_items = payload.get("data")
    if isinstance(openai_items, list):
        all_chat: set[str] = set()
        for item in openai_items:
            if not isinstance(item, dict):
                continue
            clean = _clean_google_model_name(item.get("id") or item.get("name"))
            if not clean:
                continue
            if any(word in clean.lower() for word in _GOOGLE_SKIP):
                continue
            all_chat.add(clean)
        if not all_chat:
            return []
        if prefer_gemini_for_openai:
            gemini_only = {name for name in all_chat if "gemini" in name.lower() or "gemma" in name.lower()}
            if gemini_only:
                return sorted(gemini_only, key=_natural_key)
        return sorted(all_chat, key=_natural_key)
    return []


def _fetch_google_models_http(
    root_url: str | None,
    api_version: str | None,
    api_key: str,
    timeout: float,
) -> list[str]:
    """SDK 列表调用失败或返回空时的 HTTP 兜底：兼容 ?key= / Bearer 鉴权与 /v1/models 代理格式。"""
    import httpx

    base = (root_url or "https://generativelanguage.googleapis.com").rstrip("/")
    primary_ver = api_version or "v1beta"
    # 候选端点：(url, 是否为跨协议 /v1/models 兜底)
    candidates: list[tuple[str, bool]] = [(f"{base}/{primary_ver}/models", primary_ver == "v1")]
    if root_url:
        if primary_ver != "v1beta":
            candidates.append((f"{base}/v1beta/models", False))
        if primary_ver != "v1":
            candidates.append((f"{base}/v1/models", True))

    deadline = time.monotonic() + timeout
    with httpx.Client(follow_redirects=True) as http:
        for url, is_v1_fallback in candidates:
            auth_attempts: list[tuple[dict[str, str], dict[str, str]]] = (
                [
                    ({"Authorization": f"Bearer {api_key}", "x-goog-api-key": api_key}, {}),
                    ({"x-goog-api-key": api_key}, {"key": api_key}),
                ]
                if is_v1_fallback
                else [
                    ({"x-goog-api-key": api_key}, {}),
                    ({}, {"key": api_key}),
                    ({"Authorization": f"Bearer {api_key}"}, {}),
                ]
            )
            for headers, base_params in auth_attempts:
                remaining = deadline - time.monotonic()
                if remaining <= 0.2:
                    return []
                try:
                    collected: list[str] = []
                    page_token: str | None = None
                    for _ in range(5):
                        rem = deadline - time.monotonic()
                        if rem <= 0.2:
                            break
                        params = dict(base_params)
                        if not is_v1_fallback:
                            params.setdefault("pageSize", "200")
                        if page_token:
                            params["pageToken"] = page_token
                        resp = http.get(url, headers=headers, params=params, timeout=rem)
                        if resp.status_code in (401, 403):
                            collected = []
                            break
                        if resp.status_code != 200:
                            collected = []
                            page_token = None
                            break
                        data = resp.json()
                        batch = _extract_google_models_payload(data, prefer_gemini_for_openai=is_v1_fallback)
                        collected.extend(batch)
                        nxt = data.get("nextPageToken") if isinstance(data, dict) else None
                        if not nxt or nxt == page_token:
                            break
                        page_token = str(nxt)
                    if collected:
                        return sorted(set(collected), key=_natural_key)
                    # 404/405/5xx 时没必要对同一 URL 再换鉴权方式
                    if resp.status_code not in (401, 403):
                        break
                except Exception:  # noqa: BLE001 — 继续尝试下一个鉴权或端点
                    continue
    return []


def list_google_models(
    base_url: str | None = None,
    *,
    api_key: str | None = None,
    timeout: float = 10.0,
) -> list[str]:
    """列出 Google Gemini 接口上支持 generateContent 的可用模型名（去掉 `models/` 前缀）。"""
    from google.genai import Client, types

    from .providers import google_api_key_from_env, google_base_url_from_env, split_google_base_url

    key = (api_key or "").strip() or google_api_key_from_env()
    if not key:
        return []
    eff_url = base_url if base_url is not None else google_base_url_from_env()
    root_url, api_version = split_google_base_url(eff_url)
    http_opts_kwargs: dict[str, Any] = {
        "timeout": int(timeout * 1000),
        "retry_options": types.HttpRetryOptions(attempts=1),
    }
    if root_url:
        http_opts_kwargs["base_url"] = root_url
    if api_version:
        http_opts_kwargs["api_version"] = api_version
    names: set[str] = set()
    try:
        client = Client(api_key=key, http_options=types.HttpOptions(**http_opts_kwargs))
        for item in client.models.list():
            clean = _clean_google_model_name(getattr(item, "name", "") or getattr(item, "id", ""))
            if not clean:
                continue
            actions = getattr(item, "supported_actions", None)
            if actions and "generateContent" not in actions:
                continue
            if any(word in clean.lower() for word in _GOOGLE_SKIP):
                continue
            names.add(clean)
    except Exception:  # noqa: BLE001 — 很多第三方代理不完全符合 google-genai Pager/Schema，退回宽松 HTTP 探测
        if names:
            return sorted(names, key=_natural_key)
    if names:
        return sorted(names, key=_natural_key)
    return _fetch_google_models_http(root_url, api_version, key, timeout)
