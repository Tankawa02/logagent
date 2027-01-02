"""模型提供商解析与 Google Gemini（langchain-google-genai）辅助工具。

统一约定：
- OpenAI 兼容模型：`openai:<model>`（缺省前缀），使用 `OPENAI_API_KEY` + `base_url` / `OPENAI_BASE_URL`
- Google Gemini 模型：`google_genai:<model>`（同时兼容 `google:` / `gemini:` 简写与裸 `gemini-*` 模型名），
  使用 `GOOGLE_API_KEY`（回退 `GEMINI_API_KEY`）+ `google_base_url` / `GOOGLE_BASE_URL`
"""

from __future__ import annotations

import os
import re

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
