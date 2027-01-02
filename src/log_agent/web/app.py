"""`log-agent serve` 的 FastAPI 应用。

两种访问身份：
- 本人：启动时生成访问令牌（像 Jupyter 一样打印在终端里），首次用 `?token=` 打开后换成 HttpOnly
  Cookie。能看全部会话、在网页里续问、创建 / 撤销分享链接。
- 分享链接：`/s/<token>` 只读访问单个会话（报告、时间线、证据原文、导出），始终脱敏，不能续问。

同一组只读接口挂在两个前缀下：`/api/sessions/{name}/...`（本人）和 `/api/share/{token}/...`（分享）。
"""

from __future__ import annotations

import asyncio
import json
import secrets
import sqlite3
import threading
import uuid
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any, Literal
from urllib.parse import quote

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse, Response, StreamingResponse
from pydantic import BaseModel, Field

from .. import __version__
from ..db import connect_db
from ..evidence import SourceResolver, parse_mcp_source
from ..redact import mask_private_keys, redact_log
from ..sessions import SessionInfo, SessionStore
from ..task_mode import TaskMode, code_context
from .shares import ShareStore
from .sources import ViewSourceResolver
from .workspace import CreateSessionRequest

STATIC_DIR = Path(__file__).parent / "static"
COOKIE = "log_agent_auth"
CSRF_HEADER = "x-log-agent-request"
SHARE_TTL_CHOICES = {None, 1, 24, 24 * 7, 24 * 30}
TRACE_LIMIT_MAX = 2000


@dataclass
class WebConfig:
    db_path: Path
    token: str | None
    agent_factory: Callable[..., Any] | None = None
    base_url: str | None = None
    google_base_url: str | None = None
    can_chat: bool = True
    public_url: str | None = None
    redact_owner: bool = True
    loopback: bool = True
    default_model: str = "openai:gpt-4.1"
    skill_dirs: tuple[str, ...] = ()
    skills_home: Path | None = None
    skills_cwd: Path | None = None
    memory_path: Path | None = None
    memory_mode: str = "suggest"
    # 经验库路径（None 时用 ~/.log-agent/experience.db）；是否注入 / 在线复盘由环境变量开关决定，设置页可改
    experience_path: Path | None = None
    # 经验精简用的收尾模型（测试注入）；None 时按当前默认模型和设置解析
    experience_models: Callable[[], list[Any]] | None = None
    # serve 启动时的配置快照（web/settings.py 的 SettingsContext）；为 None 时不提供设置页
    settings: Any = None
    # Web 上传文件与安全解压目录；为 None 时落在 db_path 同级的 uploads/ 下
    uploads_dir: Path | None = None


@dataclass
class Scope:
    name: str
    read_only: bool
    redact: bool


# ---------------------------------------------------------------------------
# 数据访问
# ---------------------------------------------------------------------------


@contextmanager
def _connect(config: WebConfig) -> Iterator[sqlite3.Connection]:
    if not config.db_path.exists():
        raise HTTPException(404, f"会话数据库不存在：{config.db_path}（先用 log-agent chat 产生会话）")
    conn = connect_db(config.db_path, check_same_thread=False)
    try:
        yield conn
    finally:
        conn.close()


def _redacted_copy(value: Any, enabled: bool, resolver: SourceResolver | None = None) -> Any:
    """Copy display text, retaining only validated source navigation identifiers."""
    if isinstance(value, str):
        return redact_log(value, enabled=True) if enabled else value
    if isinstance(value, dict):
        return {
            (redact_log(key, enabled=True) if enabled and isinstance(key, str) else key):
            item if (enabled and key == "source" and isinstance(item, str)
                          and ((resolver is not None and resolver.resolve(item) is not None)
                               or parse_mcp_source(item) is not None))
            else _redacted_copy(item, enabled, resolver)
            for key, item in value.items()
        }
    if isinstance(value, list):
        result = []
        i = 0
        while i < len(value):
            if enabled and isinstance(value[i], str):
                # PEM markers and body may span adjacent list items. Preserve each
                # item's original line count so the JSON shape remains unchanged.
                end = i + 1
                while end < len(value) and isinstance(value[end], str):
                    end += 1
                rows = mask_private_keys("\n".join(value[i:end])).split("\n")
                offset = 0
                for item in value[i:end]:
                    count = item.count("\n") + 1
                    result.append(redact_log("\n".join(rows[offset:offset + count]), enabled=True))
                    offset += count
                i = end
            else:
                result.append(_redacted_copy(value[i], enabled, resolver))
                i += 1
        return result
    return value


def _turn_brief(number: int, payload: dict[str, Any]) -> dict[str, Any]:
    analysis = payload.get("analysis") or {}
    check = payload.get("evidence_check") or {}
    return {
        "turn": number,
        "question": payload.get("question", ""),
        "generated_at": payload.get("generated_at"),
        "status": payload.get("status"),
        "summary": payload.get("summary"),
        "assessment": analysis.get("assessment") if payload.get("schema_version") else None,
        "confidence": analysis.get("confidence"),
        "evidence_status": check.get("status"),
        "issues": len(analysis.get("issues") or []),
    }


def _session_dict(info: SessionInfo) -> dict[str, Any]:
    # Keep the name-prefix fallback for legacy sessions without origin metadata.
    origin = "analyze" if info.settings.get("origin") == "analyze" or info.name.startswith("analyze-") else "chat"
    return {
        "name": info.name,
        "origin": origin,
        "title": info.title,
        "logs": [{"path": p, "name": Path(p).name, "exists": Path(p).is_file()} for p in info.logs],
        "code": [{"path": p, "name": Path(p).name, "exists": Path(p).is_dir()} for p in info.code],
        "model": info.model,
        "turns": info.turns,
        "total_tokens": info.total_tokens,
        "created_at": info.created_at,
        "updated_at": info.updated_at,
        "settings": {k: v for k, v in info.settings.items() if k != "pending_note"},
        # 来源 / 范围改过、但还没告知模型：页面据此提示「下一次提问生效」
        "pending_change": bool(info.settings.get("pending_note")),
    }


def _shared_session_dict(info: SessionInfo) -> dict[str, Any]:
    """Only read-only UI metadata; source handles never contain owner-local directories."""
    return {
        "name": info.name,
        "origin": "analyze" if info.settings.get("origin") == "analyze" or info.name.startswith("analyze-") else "chat",
        "title": info.title,
        "logs": [{"path": f"log/{i}", "name": Path(p).name, "exists": Path(p).is_file()}
                 for i, p in enumerate(info.logs)],
        "code": [{"path": f"code/{i}", "name": Path(p).name} for i, p in enumerate(info.code)],
        "model": info.model,
        "turns": info.turns,
        "total_tokens": info.total_tokens,
        "created_at": info.created_at,
        "updated_at": info.updated_at,
        "settings": {key: info.settings[key] for key in ("mode", "comparison", "since", "until", "timezone", "baseline", "mcp", "log_skills")
                     if key in info.settings},
    }


def _shared_copy(value: Any, info: SessionInfo) -> Any:
    """Replace registered local paths and allowlist display settings in shared responses."""
    if isinstance(value, str):
        paths = [(p, f"{kind}/{i}") for kind, entries in (("log", info.logs), ("code", info.code))
                 for i, p in enumerate(entries)]
        for path, handle in sorted(paths, key=lambda pair: len(pair[0]), reverse=True):
            value = value.replace(path, handle)
        return value
    if isinstance(value, list):
        return [_shared_copy(item, info) for item in value]
    if isinstance(value, dict):
        result = {key: _shared_copy(
            {k: v for k, v in item.items() if k in {"mode", "comparison", "since", "until", "timezone", "baseline", "mcp", "log_skills"}}
            if key == "settings" and isinstance(item, dict) else item, info,
        ) for key, item in value.items()}
        # Browser source handles use URL separators, including on Windows hosts.
        source = result.get("source")
        if isinstance(source, str) and source.startswith("code/"):
            result["source"] = source.replace("\\", "/")
        return result
    return value


_LLM_DETAIL_KEYS = {"input_messages", "input_full", "input_count", "output_text", "reasoning", "tool_requests"}
_TOOL_DETAIL_KEYS = {"output", "output_chars", "call_id"}


def _without_trace_detail(payload: dict[str, Any]) -> dict[str, Any]:
    """分享链接只给结论：系统提示、模型思考和工具原文只留给所有者的 trace 页。"""
    result = dict(payload)
    if isinstance(result.get("llm_calls"), list):
        result["llm_calls"] = [{k: v for k, v in c.items() if k not in _LLM_DETAIL_KEYS} if isinstance(c, dict) else c
                               for c in result["llm_calls"]]
    if isinstance(result.get("tool_calls"), list):
        result["tool_calls"] = [{k: v for k, v in c.items() if k not in _TOOL_DETAIL_KEYS} if isinstance(c, dict) else c
                                for c in result["tool_calls"]]
    return result


def _shared_turn(payload: dict[str, Any], info: SessionInfo) -> dict[str, Any]:
    # 报告的 log/N、code/N 与当轮快照一致。当前路径也需遮蔽；合并只用于显示，绝不用于授权。
    logs, code = payload.get("logs"), payload.get("code")
    if isinstance(logs, list) and isinstance(code, list) and all(isinstance(p, str) and p for p in logs + code):
        info = replace(info, logs=logs + info.logs, code=code + info.code)
    visible = {k: v for k, v in payload.items() if k not in ("similar_cases", "follow_ups")}
    return _shared_copy(_without_trace_detail(visible), info)


def _load(conn: sqlite3.Connection, name: str) -> tuple[SessionStore, SessionInfo]:
    store = SessionStore(conn)
    info = store.get(name)
    if info is None:
        raise HTTPException(404, f"会话不存在：{name}")
    return store, info


def _tz(info: SessionInfo):
    from ..timefilter import parse_timezone

    try:
        return parse_timezone(info.settings.get("timezone") or "UTC")
    except ValueError:
        from datetime import UTC

        return UTC


# ---------------------------------------------------------------------------
# 应用
# ---------------------------------------------------------------------------


DELETE_STOP_TIMEOUT_SECONDS = 30.0


class StopRequest(BaseModel):
    run_id: str | None = None


class ShareRequest(BaseModel):
    ttl_hours: int | None = Field(default=24 * 7)


SESSION_TITLE_MAX = 80


class FeedbackRequest(BaseModel):
    rating: Literal["up", "down", "wrong"]
    comment: str = Field(default="", max_length=2000)


class SessionPatchRequest(BaseModel):
    title: str | None = None
    pinned: bool | None = None


class SessionSourcesRequest(BaseModel):
    mode: TaskMode | None = None
    logs: list[str] = Field(default_factory=list)
    code: list[str] = Field(default_factory=list)
    mcp: list[str] | None = None
    log_skills: list[str] | None = None
    since: str | None = None
    until: str | None = None
    baseline: str | None = None


RETRY_PREFIX = "请重新回答我上一个问题，重新核实证据，不要直接沿用上一次的结论。"
RETRY_EXTRA_MAX = 2000


def create_app(config: WebConfig) -> FastAPI:
    app = FastAPI(title="log-agent", version=__version__, docs_url=None, redoc_url=None, openapi_url=None)

    @app.middleware("http")
    async def security_headers(request: Request, call_next):
        response = await call_next(request)
        # 分享链接的 token 在 URL 里：不让它经 Referer 泄露给页面上的外部链接
        response.headers.setdefault("Referrer-Policy", "no-referrer")
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers.setdefault("X-Frame-Options", "DENY")
        response.headers.setdefault(
            "Content-Security-Policy",
            "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
            "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
        )
        return response

    # ---- 身份 --------------------------------------------------------------

    def is_owner(request: Request) -> bool:
        if config.token is None:
            return True
        supplied = request.cookies.get(COOKIE) or ""
        auth = request.headers.get("authorization", "")
        if auth.lower().startswith("bearer "):
            supplied = auth[7:].strip()
        return bool(supplied) and secrets.compare_digest(supplied, config.token)

    def require_owner(request: Request) -> None:
        if not is_owner(request):
            raise HTTPException(401, "需要访问令牌：请使用 log-agent serve 启动时打印的链接打开")
        # 写操作要求自定义请求头：跨站表单 / 简单请求带不上它，配合 SameSite Cookie 防 CSRF
        if request.method not in {"GET", "HEAD"} and request.headers.get(CSRF_HEADER) != "1":
            raise HTTPException(403, f"缺少请求头 {CSRF_HEADER}")

    def owner_scope(name: str, _: None = Depends(require_owner)) -> Scope:
        return Scope(name=name, read_only=False, redact=config.redact_owner)

    def share_scope(token: str) -> Scope:
        with _connect(config) as conn:
            name = ShareStore(conn).resolve(token)
        if name is None:
            raise HTTPException(404, "分享链接无效、已过期或已被撤销")
        return Scope(name=name, read_only=True, redact=True)

    # ---- 元信息与会话列表（仅本人）-----------------------------------------

    @app.get("/api/meta")
    def meta(request: Request) -> dict[str, Any]:
        owner = is_owner(request)
        return {
            "version": __version__,
            "authenticated": owner,
            "can_chat": owner and config.can_chat and config.agent_factory is not None,
            "share_base": _share_base(request),
            "loopback": config.loopback and not config.public_url,
            "db": str(config.db_path) if owner else None,
            "default_model": config.default_model if owner else None,
        }

    # ---- 新建分析：浏览本机文件、列出模型、登记会话（仅本人）-----------------

    @app.get("/api/fs/list", dependencies=[Depends(require_owner)])
    def fs_list(
        path: str = "",
        hidden: bool = False,
        q: str = "",
        dirs: bool = False,
        sort: Literal["name", "mtime"] = "name",
    ) -> dict[str, Any]:
        from .workspace import list_directory

        return list_directory(path or None, show_hidden=hidden, query=q, dirs_only=dirs, sort=sort)

    @app.get("/api/fs/glob", dependencies=[Depends(require_owner)])
    def fs_glob(pattern: str) -> dict[str, Any]:
        from .workspace import expand_pattern

        return expand_pattern(pattern)

    @app.get("/api/fs/places", dependencies=[Depends(require_owner)])
    def fs_places() -> list[dict[str, str]]:
        from .workspace import places

        if not config.db_path.exists():
            return places(None)
        with _connect(config) as conn:
            return places(conn)

    @app.get("/api/models", dependencies=[Depends(require_owner)])
    def models() -> dict[str, Any]:
        from .workspace import list_models

        if not config.can_chat:
            return {"default": config.default_model, "models": []}
        if config.google_base_url is not None:
            return list_models(config.base_url, config.default_model, google_base_url=config.google_base_url)
        return list_models(config.base_url, config.default_model)

    uploads_root = (config.uploads_dir or (config.db_path.parent / "uploads")).expanduser().resolve()

    from . import project_api, repository_api

    project_api.register(app, require_owner=require_owner, config=config, skill_sources=_skill_sources)

    repository_api.register(app, require_owner=require_owner, db_path=config.db_path, read_only=config.agent_factory is None)

    async def _receive_upload(request: Request, filename: str) -> dict[str, Any]:
        from ..archives import ArchiveError, ingest_upload
        from .uploads import received_file

        async with received_file(request, uploads_root / ".staging") as temp_path:
            try:
                return ingest_upload(filename, temp_path, uploads_root=uploads_root)
            except ArchiveError as exc:
                raise HTTPException(400, str(exc)) from exc

    @app.post("/api/uploads", dependencies=[Depends(require_owner)])
    async def upload_log_file(request: Request, filename: str = "upload.log") -> dict[str, Any]:
        """上传本地日志文件或压缩包（.zip / .tar.gz / .tgz / .gz），安全解压并落盘返回可用日志路径。"""
        return await _receive_upload(request, filename)

    @app.post("/api/sessions/{name}/uploads")
    async def upload_session_log(
        request: Request,
        filename: str = "upload.log",
        scope: Scope = Depends(owner_scope),
    ) -> dict[str, Any]:
        """向已有会话上传日志文件或压缩包：安全解压落盘并自动追加到该会话的日志来源。"""
        from ..cli_context import _build_context_message
        from ..compare import parse_range
        from ..sessions import describe_source_change
        from .runner import get_live_run

        live = get_live_run(scope.name)
        if live is not None and not live.done:
            raise HTTPException(409, "分析正在进行，请等这一轮结束后再上传日志文件")
        with _connect(config) as conn:
            _, info = _load(conn, scope.name)
            if TaskMode.from_settings(info.settings) != TaskMode.DIAGNOSE:
                raise HTTPException(400, f"{TaskMode.from_settings(info.settings).label}不支持上传日志")

        result = await _receive_upload(request, filename)
        with _connect(config) as conn:
            store, info = _load(conn, scope.name)
            existing = set(info.logs)
            added = [p for p in result["files"] if p not in existing]
            logs = [*info.logs, *added]
            settings = dict(info.settings)
            if added and info.turns:
                baseline = parse_range(settings["baseline"]) if settings.get("baseline") else None
                note = describe_source_change(info, logs, info.code)
                note += ("\n" if note else "") + "用户新上传了日志文件，以下为最新来源，请结合新日志排查：\n"
                note += _build_context_message(logs, info.code, "继续排查", baseline)
                settings["pending_note"] = note
            if added:
                store.touch(scope.name, logs, info.code, info.model, settings)
            updated = store.get(scope.name)
        return {"upload": result, "added": len(added), "session": _session_dict(updated)}

    @app.post("/api/sessions", dependencies=[Depends(require_owner)])
    def create_session(body: CreateSessionRequest) -> dict[str, Any]:
        from ..chat_session import new_session_name
        from .workspace import validate_request

        if config.agent_factory is None or not config.can_chat:
            raise HTTPException(503, "当前服务不能新建分析：还没有 API Key（可在「设置」页填写），或启动时用了 --read-only")
        from ..providers import model_provider, normalize_model_id

        mcp_cwd = config.settings.cwd if config.settings is not None else None
        if body.project_id is not None:
            from ..projects import project_store

            with project_store(config.db_path) as projects:
                project = projects.get(body.project_id)
            keys = ("code",) if body.mode != TaskMode.DIAGNOSE else ("code", "logs", "mcp", "log_skills")
            body = body.model_copy(update={k: project[k] for k in keys if k not in body.model_fields_set})
        logs, code, settings = validate_request(body, cwd=mcp_cwd, skill_sources=_skill_sources(config))
        if body.project_id:
            settings["project_id"] = body.project_id
        model = normalize_model_id((body.model or "").strip() or config.default_model)
        if body.model and body.model.strip():
            from .workspace import list_models

            # 拿不到对应 provider 的模型列表（例如代理未开放 /models）时无从校验，按用户填写的放行
            known = (
                list_models(config.base_url, config.default_model, google_base_url=config.google_base_url)["models"]
                if config.google_base_url is not None
                else list_models(config.base_url, config.default_model)["models"]
            )
            target_provider = model_provider(model)
            known_same_provider = [m for m in known if model_provider(m) == target_provider]
            if known_same_provider and model not in known_same_provider:
                raise HTTPException(400, f"模型列表里没有「{body.model.strip()}」，请从下拉列表中选择")
        config.db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = connect_db(config.db_path, check_same_thread=False)
        try:
            store = SessionStore(conn)
            name = new_session_name(store)
            store.touch(name, logs, code, model, settings)
            info = store.get(name)
        finally:
            conn.close()
        return _session_dict(info)

    @app.get("/api/sessions", dependencies=[Depends(require_owner)])
    def list_sessions(q: str = "") -> list[dict[str, Any]]:
        if not config.db_path.exists():
            return []
        with _connect(config) as conn:
            store = SessionStore(conn)
            items = store.search(q) if q.strip() else store.list()
            briefs = store.last_turn_briefs()
            pinned = store.pinned_names()
            costs = store.session_costs()
        return [
            {
                **_session_dict(info),
                "cost_usd": costs.get(info.name),
                "pinned": info.name in pinned,
                "last": {"turn": info.turns, **briefs[info.name]} if info.name in briefs else None,
            }
            for info in items
        ]

    @app.patch("/api/sessions/{name}")
    def patch_session(body: SessionPatchRequest, scope: Scope = Depends(owner_scope)) -> dict[str, Any]:
        """重命名 / 置顶；只改侧栏展示用的元数据，不影响对话内容。"""
        title = None
        if body.title is not None:
            title = " ".join(body.title.split())
            if not title:
                raise HTTPException(400, "标题不能为空")
            if len(title) > SESSION_TITLE_MAX:
                raise HTTPException(400, f"标题最长 {SESSION_TITLE_MAX} 个字")
        with _connect(config) as conn:
            store = SessionStore(conn)
            if store.get(scope.name) is None:
                raise HTTPException(404, "会话不存在")
            if title is not None:
                store.rename(scope.name, title)
            if body.pinned is not None:
                store.set_pinned(scope.name, body.pinned)
            info = store.get(scope.name)
            pinned = scope.name in store.pinned_names()
        return {**_session_dict(info), "pinned": pinned}

    @app.put("/api/sessions/{name}/sources")
    def update_sources(body: SessionSourcesRequest, scope: Scope = Depends(owner_scope)) -> dict[str, Any]:
        """会话中途调整日志 / 源码 / 时间窗口 / 基线（对应 CLI 的 /add-log、/window 等）；下一次提问生效。"""
        from ..cli_context import _build_context_message
        from ..compare import parse_range
        from ..sessions import describe_source_change
        from .runner import get_live_run
        from .workspace import CreateSessionRequest, validate_request

        live = get_live_run(scope.name)
        if live is not None and not live.done:
            raise HTTPException(409, "分析正在进行，请等这一轮结束后再调整设置")
        with _connect(config) as conn:
            store, info = _load(conn, scope.name)
            current = info.settings
            mode = TaskMode.from_settings(current)
            if body.mode is not None and body.mode != mode:
                raise HTTPException(400, "切换任务模式请新建会话")
            if mode == TaskMode.IMPACT:
                raise HTTPException(400, "变更分析固定仓库和版本，切换范围请新建会话")
            next_mcp = list(current.get("mcp") or []) if body.mcp is None else list(body.mcp)
            next_skills = list(current.get("log_skills") or []) if body.log_skills is None else list(body.log_skills)
            mcp_cwd = config.settings.cwd if config.settings is not None else None
            logs, code, checked = validate_request(
                CreateSessionRequest(
                    mode=mode, logs=body.logs, code=body.code, mcp=next_mcp, log_skills=next_skills,
                    since=body.since, until=body.until, baseline=body.baseline,
                    timezone=current.get("timezone"), encoding=current.get("encoding"),
                ),
                cwd=mcp_cwd, skill_sources=_skill_sources(config),
            )
            settings = {**current, **{k: checked[k] for k in ("since", "until", "baseline")}}
            checked_mcp = checked.get("mcp") or []
            if checked_mcp:
                settings["mcp"] = checked_mcp
            else:
                settings.pop("mcp", None)
            prev_mcp = list(current.get("mcp") or [])
            checked_skills = checked.get("log_skills") or []
            if checked_skills:
                settings["log_skills"] = checked_skills
            else:
                settings.pop("log_skills", None)
            prev_skills = list(current.get("log_skills") or [])
            changed_sources = (
                logs != info.logs or code != info.code or checked_mcp != prev_mcp or checked_skills != prev_skills
            )
            changed_window = any(current.get(k) != settings[k] for k in ("since", "until", "baseline"))
            if not changed_sources and not changed_window:
                return _session_dict(info)
            # 没提问过的会话第一轮本来就会带上完整的来源说明，不用额外提醒
            if info.turns and mode == TaskMode.CODE:
                settings["pending_note"] = "源码范围已更新。\n" + code_context(code)
            elif info.turns:
                baseline = parse_range(settings["baseline"]) if settings.get("baseline") else None
                note = describe_source_change(info, logs, code)
                if checked_mcp != prev_mcp:
                    mcp_line = (
                        f"已挂载的 MCP 服务已更新为：{'、'.join(checked_mcp)}"
                        if checked_mcp
                        else "已取消挂载所有 MCP 服务。"
                    )
                    note = f"{note}\n{mcp_line}" if note else mcp_line
                if checked_skills != prev_skills:
                    skill_line = (
                        f"用来查日志的 skill 已更新为：{'、'.join(checked_skills)}，请先阅读手册再查询。"
                        if checked_skills
                        else "不再使用 skill 查日志。"
                    )
                    note = f"{note}\n{skill_line}" if note else skill_line
                note += ("\n" if note else "") + "分析设置已更新，请以下列来源和范围重新核实，之前的范围和基线不再适用：\n"
                note += _build_context_message(logs, code, "继续排查", baseline)
                note += f"\n范围：{settings['since'] or '开头'} → {settings['until'] or '结尾'}；基线：{settings['baseline'] or '未设置'}。"
                settings["pending_note"] = note
            store.touch(scope.name, logs, code, info.model, settings)
            updated = store.get(scope.name)
        return _session_dict(updated)

    @app.get("/api/trace", dependencies=[Depends(require_owner)])
    def trace(limit: int = 200, session: str = "") -> list[dict[str, Any]]:
        """每轮对话的运行概况：模型、耗时、tokens、工具调用；不含报告正文。"""
        if not config.db_path.exists():
            return []
        with _connect(config) as conn:
            rows = SessionStore(conn).trace_summaries(max(1, min(limit, TRACE_LIMIT_MAX)), session or None)
        items = []
        for row in rows:
            tools = [t for t in row["tools"] if isinstance(t, list) and len(t) == 4]
            counts: dict[str, int] = {}
            for name, _, _, _ in tools:
                counts[str(name or "?")] = counts.get(str(name or "?"), 0) + 1
            legacy = row["provenance"] == "legacy_unknown"
            elapsed = row["elapsed_seconds"]
            # 旧版恢复的轮次没有保存耗时 / 用量：返回 null，前端算平均值时跳过，而不是当成 0
            measured = not legacy and isinstance(elapsed, (int, float))
            items.append({
                "session": row["session"],
                "title": row["title"],
                "turn": row["turn"],
                "question": row["question"] or "",
                "model": row["model"] or "",
                "status": row["status"] or "ok",
                "error": row["error"],
                "generated_at": row["generated_at"],
                "elapsed_seconds": elapsed if measured else None,
                "usage": (
                    {"input": row["input"] or 0, "output": row["output"] or 0, "total": row["total"] or 0,
                     "cache_read": row["cache_read"] or 0}
                    if measured else None
                ),
                "cost_usd": row["cost_usd"] if measured else None,
                "tool_count": len(tools),
                "failed_tools": sum(1 for t in tools if t[2]),
                "incomplete_tools": sum(1 for t in tools if t[3]),
                "tool_seconds": round(sum(float(t[1] or 0) for t in tools), 3),
                "tools": counts,
                "llm_calls": row["llm_calls"],
                "budget_hit": bool(row["budget_hit"]),
                "legacy": legacy,
            })
        return _redacted_copy(items, config.redact_owner)

    @app.delete("/api/sessions/{name}")
    def delete_session(scope: Scope = Depends(owner_scope)) -> dict[str, Any]:
        from .runner import discard_live_run, discard_session_lock, get_live_run

        # 正在跑的那一轮要先停下并收尾，否则它会一直占着会话锁，最后还往已删除的会话里存档
        live = get_live_run(scope.name)
        if live is not None and not live.done:
            live.cancelled.set()
            if not live.wait(DELETE_STOP_TIMEOUT_SECONDS):
                raise HTTPException(409, "这个会话的分析正在收尾，请稍后再删除")
        with _connect(config) as conn:
            deleted = SessionStore(conn).delete(scope.name)
        discard_live_run(scope.name, live)
        discard_session_lock(scope.name)
        return {"deleted": deleted}

    # ---- 分享链接管理（仅本人）---------------------------------------------

    def _share_base(request: Request) -> str:
        return (config.public_url or str(request.base_url)).rstrip("/") + "/s/"

    @app.get("/api/sessions/{name}/memory")
    def session_memory(scope: Scope = Depends(owner_scope)) -> dict[str, Any]:
        from .manage import session_memory as describe

        with _connect(config) as conn:
            _, info = _load(conn, scope.name)
        return describe(config.memory_path, config.memory_mode, info)

    @app.get("/api/sessions/{name}/shares")
    def list_shares(scope: Scope = Depends(owner_scope)) -> list[dict[str, Any]]:
        with _connect(config) as conn:
            _load(conn, scope.name)
            return [s.to_dict() for s in ShareStore(conn).list(scope.name)]

    @app.post("/api/sessions/{name}/shares")
    def create_share(body: ShareRequest, request: Request, scope: Scope = Depends(owner_scope)) -> dict[str, Any]:
        if body.ttl_hours not in SHARE_TTL_CHOICES:
            raise HTTPException(400, "有效期只能是 1 小时、1 天、7 天、30 天或永久")
        with _connect(config) as conn:
            _load(conn, scope.name)
            share, token = ShareStore(conn).create(scope.name, body.ttl_hours)
        return {**share.to_dict(), "token": token, "url": _share_base(request) + token}

    @app.delete("/api/sessions/{name}/shares/{share_id}")
    def revoke_share(share_id: str, scope: Scope = Depends(owner_scope)) -> dict[str, Any]:
        with _connect(config) as conn:
            if not ShareStore(conn).revoke(scope.name, share_id):
                raise HTTPException(404, "分享链接不存在")
        return {"revoked": share_id}

    # ---- 回答反馈：有用 / 没用 / 根因不对（附纠正）---------------------------

    @app.put("/api/sessions/{name}/turns/{number}/feedback")
    def put_feedback(number: int, body: FeedbackRequest, scope: Scope = Depends(owner_scope)) -> dict[str, Any]:
        with _connect(config) as conn:
            store, _ = _load(conn, scope.name)
            if not store.set_feedback(scope.name, number, body.rating, body.comment):
                raise HTTPException(404, f"第 {number} 轮不存在或未保存报告")
            return {"turn": number, "feedback": store.feedback(scope.name).get(number)}

    @app.delete("/api/sessions/{name}/turns/{number}/feedback")
    def delete_feedback(number: int, scope: Scope = Depends(owner_scope)) -> dict[str, Any]:
        with _connect(config) as conn:
            store, _ = _load(conn, scope.name)
            store.clear_feedback(scope.name, number)
        return {"turn": number, "feedback": None}

    @app.get("/api/sessions/{name}/turns/{number}/eval-case")
    def eval_case(number: int, scope: Scope = Depends(owner_scope)) -> Response:
        """把这一轮导出为评测案例 case.toml（见 evals.py），用于回归评测。"""
        from ..evals import case_from_turn

        with _connect(config) as conn:
            store, _ = _load(conn, scope.name)
            payload = store.turn(scope.name, number)
            feedback = store.feedback(scope.name).get(number)
        if payload is None:
            raise HTTPException(404, f"第 {number} 轮不存在或未保存报告")
        filename = f"{scope.name}-{number}.case.toml"
        return Response(case_from_turn(payload, feedback), media_type="application/toml; charset=utf-8",
                        headers={"Content-Disposition": f"attachment; filename*=UTF-8''{quote(filename)}"})

    @app.get("/api/feedback", dependencies=[Depends(require_owner)])
    def list_feedback() -> list[dict[str, Any]]:
        if not config.db_path.exists():
            return []
        with _connect(config) as conn:
            return _redacted_copy(SessionStore(conn).feedback_summary(), config.redact_owner)

    # ---- 只读接口：本人与分享链接共用 ---------------------------------------

    owner_router = APIRouter(prefix="/api/sessions/{name}")
    share_router = APIRouter(prefix="/api/share/{token}")
    for router, dep in ((owner_router, owner_scope), (share_router, share_scope)):
        _register_read_routes(router, dep, config)
    app.include_router(owner_router)
    app.include_router(share_router)

    # ---- 续问（仅本人）-----------------------------------------------------

    @app.post("/api/sessions/{name}/chat")
    async def chat(request: Request, scope: Scope = Depends(owner_scope)):
        if config.agent_factory is None or not config.can_chat:
            raise HTTPException(503, "当前服务不能续问：缺少 API Key（OPENAI_API_KEY / GOOGLE_API_KEY），或启动时用了 --read-only")
        try:
            body = await request.json()
        except ValueError as exc:
            raise HTTPException(400, "请求体不是 JSON") from exc
        from .attachments import DEFAULT_QUESTION, AttachmentError, parse_attachments

        question = _question_from(body)
        forwarded = body.get("forwardedProps") if isinstance(body, dict) else None
        raw_attachments = (body.get("attachments") if isinstance(body, dict) else None) or (
            forwarded.get("attachments") if isinstance(forwarded, dict) else None)
        try:
            attachments = parse_attachments(raw_attachments)
        except AttachmentError as exc:
            raise HTTPException(400, str(exc)) from exc
        if not question and attachments:
            question = DEFAULT_QUESTION
        if not question:
            raise HTTPException(400, "问题不能为空")
        with _connect(config) as conn:
            _, info = _load(conn, scope.name)
        missing = [p for p in info.logs if not Path(p).is_file()]
        if missing:
            raise HTTPException(409, f"会话使用的日志已不存在：{missing[0]}")
        missing_code = [p for p in info.code if not Path(p).is_dir()]
        if missing_code and TaskMode.from_settings(info.settings) == TaskMode.IMPACT:
            raise HTTPException(409, "原仓库不可用，请恢复仓库与对应的 Git 历史，或新建变更分析会话")
        if missing_code:
            raise HTTPException(409, "会话使用的源码快照已被清理或不存在，请先在来源设置里重新选择版本或移除该源码目录")
        if TaskMode.from_settings(info.settings) != TaskMode.DIAGNOSE:
            if not info.code:
                raise HTTPException(409, "当前会话没有可用的源码目录，请先在来源设置中添加源码")
        elif not info.logs and not info.settings.get("mcp") and not info.settings.get("log_skills"):
            raise HTTPException(409, "当前会话没有可用的日志来源，请先在来源设置中添加日志文件、MCP 服务或日志查询 skill")
        return _start_turn(config, info, question, body, attachments)

    @app.get("/api/sessions/{name}/chat/live")
    def chat_live(scope: Scope = Depends(owner_scope)) -> dict[str, Any]:
        """这个会话有没有正在进行（或刚结束）的一轮：页面切回来时据此重新接上。"""
        from .runner import get_live_run

        live = get_live_run(scope.name)
        if live is None:
            return {"active": False}
        return _redacted_copy(live.describe(), config.redact_owner)

    @app.get("/api/sessions/{name}/chat/stream")
    def chat_stream(scope: Scope = Depends(owner_scope)) -> StreamingResponse:
        from .runner import get_live_run

        live = get_live_run(scope.name)
        if live is None:
            raise HTTPException(404, "这个会话没有正在进行的分析")
        return _live_stream(live)

    @app.post("/api/sessions/{name}/chat/stop")
    def chat_stop(body: StopRequest | None = None, scope: Scope = Depends(owner_scope)) -> dict[str, Any]:
        from .runner import request_stop

        run_id = (body.run_id or "").strip()[:128] if body else ""
        return request_stop(scope.name, run_id or None)

    # ---- Skill 与记忆管理（仅本人）-----------------------------------------

    from . import manage

    manage.register(
        app,
        require_owner=require_owner,
        skill_dirs=config.skill_dirs,
        skills_home=config.skills_home,
        skills_cwd=config.skills_cwd,
        memory_path=config.memory_path,
        session_projects=lambda: manage.projects_from_sessions(config.db_path),
        mcp_servers=lambda: _mcp_server_names(config),
        staging_dir=uploads_root / ".staging",
    )

    from . import experience_api

    def experience_models() -> list[Any]:
        if config.experience_models is not None:
            return config.experience_models()
        if not config.can_chat:
            return []
        from ..agent import resolve_post_models
        from ..providers import normalize_model_id

        model = normalize_model_id(config.default_model)
        return resolve_post_models(model, config.base_url, google_base_url=config.google_base_url)

    experience_api.register(app, require_owner=require_owner, experience_path=config.experience_path,
                            post_models=experience_models)

    from . import settings as settings_routes

    settings_routes.register(app, require_owner=require_owner, config=config)

    from . import mcp_api

    mcp_api.register(app, require_owner=require_owner, config=config)

    # ---- 前端页面 ----------------------------------------------------------

    @app.get("/s/{token}")
    def share_page(token: str) -> Response:
        return _index()

    @app.get("/{path:path}", include_in_schema=False)
    def spa(path: str, request: Request) -> Response:
        if path.startswith("api/"):
            raise HTTPException(404, "接口不存在")
        token = request.query_params.get("token")
        if token is not None and config.token is not None:
            # 一次性把 URL 里的令牌换成 Cookie，再重定向掉，避免令牌留在地址栏和浏览历史里
            target = "/" + path
            if not secrets.compare_digest(token, config.token):
                return HTMLResponse(_message_page("访问令牌不正确", "请使用 log-agent serve 启动时打印的完整链接。"), 401)
            response = RedirectResponse(target or "/", status_code=303)
            forwarded_proto = request.headers.get("x-forwarded-proto", "").split(",")[0].strip().lower()
            secure = (
                bool(config.public_url and config.public_url.lower().startswith("https://"))
                or request.url.scheme == "https"
                or forwarded_proto == "https"
            )
            response.set_cookie(COOKIE, token, httponly=True, samesite="strict", secure=secure, path="/")
            return response
        asset = (STATIC_DIR / path).resolve()
        if path and asset.is_file() and asset.is_relative_to(STATIC_DIR.resolve()):
            headers = {"Cache-Control": "public, max-age=31536000, immutable"} if path.startswith("assets/") else None
            return FileResponse(asset, headers=headers)
        return _index()

    @app.exception_handler(HTTPException)
    async def http_error(request: Request, exc: HTTPException):
        return JSONResponse({"detail": exc.detail}, status_code=exc.status_code, headers=exc.headers)

    return app


def _register_read_routes(router: APIRouter, dep, config: WebConfig) -> None:
    from ..export import to_markdown
    from ..report import ReportView, report_body
    from .sources import SourceError, read_context
    from .timeline import build_timeline

    @router.get("")
    def session_detail(scope: Scope = Depends(dep)) -> dict[str, Any]:
        with _connect(config) as conn:
            store, info = _load(conn, scope.name)
            # 对话页在历史问题下列出当时上传的附件（只有文件名、类型和大小）；只用 SQLite json_extract 读摘要，不反序列化报告全文与完整 trace
            turns = store.turn_briefs(scope.name)
            feedback = {} if scope.read_only else store.feedback(scope.name)
        for brief in turns:
            brief["feedback"] = feedback.get(brief["turn"])
        result = {**(_shared_session_dict(info) if scope.read_only else _session_dict(info)),
                  "read_only": scope.read_only, "turn_list": turns}
        if scope.read_only:
            result = _shared_copy(result, info)
        return _redacted_copy(result, scope.redact)

    @router.get("/turns/{number}")
    def turn(number: int, scope: Scope = Depends(dep)) -> dict[str, Any]:
        with _connect(config) as conn:
            store, info = _load(conn, scope.name)
            payload = store.turn(scope.name, number)
        if payload is None:
            raise HTTPException(404, f"第 {number} 轮不存在或未保存报告")
        payload = {**payload, "settings": {k: v for k, v in payload.get("settings", {}).items() if k not in ("base_url", "google_base_url")}}
        if scope.read_only:
            # 历史案例指向分享对象看不到的其他会话
            payload = _shared_turn(payload, info)
        payload = _redacted_copy(payload, scope.redact, ViewSourceResolver(info.logs, info.code))
        if not payload.get("schema_version"):
            payload = {**payload, "analysis": None, "structured_status": "missing"}
        return {"turn": number, **payload}

    @router.get("/timeline")
    def timeline(buckets: int = 120, scope: Scope = Depends(dep)) -> dict[str, Any]:
        with _connect(config) as conn:
            _, info = _load(conn, scope.name)
        result = build_timeline(
            info.logs, _tz(info), target_buckets=buckets,
            encoding=info.settings.get("encoding") or None, redact=scope.redact,
        )
        return _shared_copy(result, info) if scope.read_only else result

    @router.get("/source")
    def source(source: str, start: int, end: int | None = None, before: int = 20, after: int = 20,
               turn: int | None = None, scope: Scope = Depends(dep)) -> dict[str, Any]:
        with _connect(config) as conn:
            store, info = _load(conn, scope.name)
            payload = store.turn(scope.name, turn) if turn is not None else None
        ref = source
        comparison = info.settings.get("comparison")
        if comparison is not None and turn is not None:
            if not payload or payload.get("code") != info.code or payload.get("settings", {}).get("comparison") != comparison:
                raise HTTPException(409, "该轮版本已变更或不可用")
        elif turn is not None:
            if payload is None:
                raise HTTPException(404, "该轮不存在或未保存报告")
            target = ViewSourceResolver(payload.get("logs") or [], payload.get("code") or []).resolve(source)
            if not target or ViewSourceResolver(info.logs, info.code).resolve(str(target[1])) != target:
                raise HTTPException(409, "该轮引用的来源已变更或不可用，无法查看原文")
            ref = str(target[1])
        try:
            result = read_context(
                info.logs, info.code, ref, start, end, before=before, after=after, comparison=comparison,
                redact=scope.redact, encoding=info.settings.get("encoding") or None,
            )
            result["source"] = source
            if scope.read_only:
                result.pop("path", None)
                if source in info.logs:
                    result["source"] = f"log/{info.logs.index(source)}"
            return _shared_copy(result, info) if scope.read_only else result
        except SourceError as exc:
            message = _shared_copy(str(exc), info) if scope.read_only else str(exc)
            raise HTTPException(exc.status, redact_log(message, enabled=scope.redact)) from exc

    @router.get("/export")
    def export(turn: int, format: str = "markdown", view: str = "detailed", scope: Scope = Depends(dep)) -> Response:
        try:
            ReportView(view)
        except ValueError as exc:
            raise HTTPException(400, "view 只能是 brief / detailed / ticket") from exc
        with _connect(config) as conn:
            store, info = _load(conn, scope.name)
            payload = store.turn(scope.name, turn)
        if payload is None:
            raise HTTPException(404, f"第 {turn} 轮不存在或未保存报告")
        payload = {**payload, "settings": {k: v for k, v in payload.get("settings", {}).items() if k not in ("base_url", "google_base_url")}}
        if scope.read_only:
            payload = _shared_turn(payload, info)
        payload = _redacted_copy(payload, scope.redact, ViewSourceResolver(info.logs, info.code))
        if not payload.get("schema_version"):
            payload = {**payload, "schema_version": 2, "analysis": None, "structured_status": "missing", "finding": None}
        stem = f"{info.name}-turn{turn}"
        if format == "json":
            content = json.dumps({**payload, "view": view, "rendered_report": report_body(payload, view)},
                                 ensure_ascii=False, indent=2)
            filename, media = f"{stem}.json", "application/json"
        elif format == "markdown":
            content, filename, media = to_markdown(payload, view), f"{stem}.md", "text/markdown"
        else:
            raise HTTPException(400, "format 只能是 markdown / json")
        disposition = f"attachment; filename*=UTF-8''{quote(filename)}"
        return Response(content, media_type=f"{media}; charset=utf-8", headers={"Content-Disposition": disposition})


def _question_from(body: Any) -> str:
    """兼容 AG-UI RunAgentInput（TanStack AI 的 fetchServerSentEvents）和简单的 {"question": ...}。"""
    if not isinstance(body, dict):
        return ""
    if isinstance(body.get("question"), str):
        return body["question"].strip()
    for message in reversed(body.get("messages") or []):
        if not isinstance(message, dict) or message.get("role") != "user":
            continue
        content = message.get("content")
        if isinstance(content, str):
            return content.strip()
        parts = content if isinstance(content, list) else message.get("parts") or []
        texts = [p.get("content") or p.get("text") or "" for p in parts if isinstance(p, dict) and p.get("type") == "text"]
        return "\n".join(t for t in texts if t).strip()
    return ""


def _skill_sources(config: WebConfig) -> list[Any]:
    from .manage import skill_sources

    return skill_sources(config.skill_dirs, config.skills_home, config.skills_cwd)


def _mcp_server_names(config: WebConfig) -> list[str]:
    from ..config import ConfigError, load_config
    from ..mcp_config import load_mcp_settings

    try:
        settings = load_mcp_settings(load_config(config.settings.cwd if config.settings is not None else None).shared.get("mcp"))
    except ConfigError:
        return []
    return list(settings.servers)


def _start_turn(config: WebConfig, info: SessionInfo, question: str, body: dict[str, Any],
                attachments: list[Any] | None = None) -> StreamingResponse:
    from .attachments import describe
    from .runner import LiveRun, custom, register_live_run, run_turn, session_lock

    lock = session_lock(info.name)
    if not lock.acquire(blocking=False):
        raise HTTPException(409, "这个会话已有一轮分析正在进行，请等它结束后再追问")
    thread_id = str(body.get("threadId") or info.name)
    run_id = str(body.get("runId") or f"run-{uuid.uuid4().hex[:12]}")[:128]
    # 重答：存档里的问题保持原样，只在发给模型的消息前加上「重新核实」和用户的补充要求
    prefix = ""
    forwarded = body.get("forwardedProps")
    retry = body.get("retry") or (forwarded.get("retry") if isinstance(forwarded, dict) else None)
    if isinstance(retry, dict):
        extra = str(retry.get("extra") or "").strip()[:RETRY_EXTRA_MAX]
        prefix = RETRY_PREFIX + (f"\n补充要求：{extra}" if extra else "")
    attachments = attachments or []
    live = LiveRun(info.name, question, run_id, turn=info.turns + 1, attachments=describe(attachments))
    register_live_run(live)
    emit = live.emit

    def work() -> None:
        try:
            run_turn(
                db_path=config.db_path, info=info, question=question, emit=emit, cancelled=live.cancelled,
                agent_factory=config.agent_factory, base_url=config.base_url, google_base_url=config.google_base_url,
                thread_id=thread_id, run_id=run_id,
                redact_owner=config.redact_owner, memory_path=config.memory_path, memory_mode=config.memory_mode,
                prefix=prefix, experience_path=config.experience_path, attachments=attachments,
                mcp_cwd=config.settings.cwd if config.settings is not None else None,
                uploads_dir=config.uploads_dir, skill_sources=_skill_sources(config),
            )
        except Exception as exc:  # noqa: BLE001 — 任何失败都要以 RUN_ERROR 告知浏览器，而不是让流悄悄断开
            from ..redact import redact_log

            emit(custom("log_agent.error", {"message": redact_log(f"{type(exc).__name__}: {exc}", enabled=config.redact_owner)}))
            emit({"type": "RUN_ERROR", "threadId": thread_id, "runId": run_id,
                  "message": redact_log(f"{type(exc).__name__}: {exc}", enabled=config.redact_owner)})
        finally:
            # 先标记结束再放锁：任何能开始下一轮的人看到的都是已结束的状态
            live.finish()
            lock.release()

    threading.Thread(target=work, name=f"log-agent-turn-{info.name}", daemon=True).start()
    return _live_stream(live)


def _live_stream(live: Any) -> StreamingResponse:
    """把一轮分析以 SSE 推给浏览器：先重放已有事件，再跟随后续事件直到本轮结束。

    浏览器断开（切到别的会话、刷新、关页面）只是退订，不会中断分析；要中断得调用 stop 接口。
    """

    async def stream():
        loop = asyncio.get_running_loop()
        queue: asyncio.Queue[dict[str, Any] | None] = asyncio.Queue()
        backlog = live.subscribe(loop, queue)
        try:
            for event in backlog:
                yield f"data: {json.dumps(event, ensure_ascii=False, default=str)}\n\n"
            while True:
                try:
                    event = await asyncio.wait_for(queue.get(), timeout=15)
                except TimeoutError:
                    yield ": keep-alive\n\n"  # 长时间跑工具时防止代理 / 浏览器判定连接空闲
                    continue
                if event is None:
                    break
                yield f"data: {json.dumps(event, ensure_ascii=False, default=str)}\n\n"
        finally:
            live.unsubscribe(queue)

    return StreamingResponse(stream(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


def _index() -> Response:
    index = STATIC_DIR / "index.html"
    if not index.is_file():
        return HTMLResponse(_message_page(
            "前端尚未构建",
            "当前安装缺少 Web 前端资源。源码运行时请先执行：cd web && npm ci && npm run build",
        ), 503)
    return FileResponse(index, headers={"Cache-Control": "no-cache"})


def _message_page(title: str, body: str) -> str:
    from html import escape

    return (f"<!doctype html><meta charset='utf-8'><title>{escape(title)}</title>"
            f"<body style='font-family:system-ui;padding:3rem;color:#333'><h2>{escape(title)}</h2>"
            f"<p>{escape(body)}</p></body>")
