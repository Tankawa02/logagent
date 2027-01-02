"""在 Web 里续问一轮：复用 CLI 的 StreamRenderer，把过程翻译成 AG-UI 事件流推给浏览器。

为什么继承 StreamRenderer 而不是另写一套：
旁白 / 报告正文的判定、子代理工具统计、预算收尾、中断与接口错误处理、结构化报告解析和证据核对
都在 StreamRenderer.run 里，Web 和终端必须得出同一份 TurnResult，存进会话后两边看到的才一致。
这里只挂几个钩子：
- 模型流式输出 -> CUSTOM `log_agent.draft`（实时预览，旁白也在这里出现）
- 推理模型的思考过程 -> CUSTOM `log_agent.thinking`（只用于实时展示，存档走 trace）
- 工具开始 / 结束 -> CUSTOM `log_agent.tool_start` / `log_agent.tool_end`
- 工具刚返回 -> CUSTOM `log_agent.tool_returned`：`tool_end` 要等模型再次开口才结算，中间这段不能还显示成在跑
- 子代理内部开始一步 -> CUSTOM `log_agent.subtool`
- 报告正文落定（_flush_answer）-> TEXT_MESSAGE_*（前端 useChat 的助手消息）
- 本轮存档 -> CUSTOM `log_agent.turn`
工具调用故意不用 TOOL_CALL_* 事件：那会让 TanStack AI 认为是待客户端续接的工具调用并自动再发一次请求，
而这些工具在服务端已经执行完了。

不需要启动终端渲染（rich Live 刷新线程），直接以静默模式运行 StreamRenderer，不会往 serve 的终端里刷屏。
时区、时间窗口、编码、脱敏与访问范围通过 ContextVar 按会话隔离，同一会话串行，不同会话可并发分析。
"""

from __future__ import annotations

import re
import sqlite3
import threading
import time
import uuid
from collections.abc import Callable, Sequence
from contextlib import ExitStack
from dataclasses import asdict
from pathlib import Path
from typing import Any

from ..db import connect_db
from ..render import StreamRenderer, TurnResult
from ..render_tools import _tool_meta
from ..sessions import SessionInfo, SessionStore
from ..subtrace import SubCall

Emit = Callable[[dict[str, Any]], None]
AgentFactory = Callable[..., Any]

# 按会话串行：同一会话内同时只跑一轮（保护同一 thread_id 的 checkpoint 顺序），
# 不同会话通过 ContextVar 隔离各自的时区 / 时间窗口 / 编码 / 脱敏 / 访问范围，允许并发执行。
_SESSION_LOCKS_GUARD = threading.Lock()
_SESSION_LOCKS: dict[str, threading.Lock] = {}


def session_lock(name: str) -> threading.Lock:
    with _SESSION_LOCKS_GUARD:
        lock = _SESSION_LOCKS.get(name)
        if lock is None:
            lock = _SESSION_LOCKS[name] = threading.Lock()
        return lock


def discard_session_lock(name: str) -> None:
    with _SESSION_LOCKS_GUARD:
        lock = _SESSION_LOCKS.get(name)
        if lock is not None and not lock.locked():
            _SESSION_LOCKS.pop(name, None)


class TurnCancelled(KeyboardInterrupt):
    """用户点了停止：沿用 Ctrl+C 的中断路径，已输出的部分照常保存。"""


# 跑完的轮次再保留一会儿：浏览器刚好在结束前后切回来时，仍能重放完整过程而不是 404
LIVE_RUN_GRACE_SECONDS = 120


# 只有最近一段有用的实时文字：每次 reset 清空重来
_TRANSIENT_TEXT = ("log_agent.draft", "log_agent.thinking")


class LiveRun:
    """一轮正在进行（或刚结束）的分析：和浏览器连接解耦。

    分析线程把每个 AG-UI 事件追加到 events 并推给当前所有订阅者。浏览器切到别的会话、
    刷新页面或断网都只是退订，分析照常跑完并存档；回来时 subscribe 先拿到已有事件重放，
    再接着收后续事件。只有显式的停止请求（cancelled）才会中断本轮。
    """

    def __init__(self, session: str, question: str, run_id: str, *, turn: int | None = None,
                 attachments: list[dict[str, Any]] | None = None) -> None:
        self.session = session
        self.question = question
        self.run_id = run_id
        # 只有文件名、类型和大小：切回来接上这一轮时，问题气泡下面照样列出附件
        self.attachments = attachments or []
        # 这一轮存档后会是第几轮：前端拿它和会话历史比对，已经存档的就不再重放，避免出现两遍
        self.turn = turn
        self.saved_turn: int | None = None
        self.started = time.time()
        self.finished_at: float | None = None
        self.cancelled = threading.Event()
        self.events: list[dict[str, Any]] = []
        self._finished = threading.Event()
        self._lock = threading.Lock()
        self._subscribers: list[tuple[Any, Any]] = []

    @property
    def done(self) -> bool:
        return self.finished_at is not None

    def wait(self, timeout: float) -> bool:
        return self._finished.wait(timeout)

    def emit(self, event: dict[str, Any]) -> None:
        with self._lock:
            self._store(event)
            subscribers = list(self._subscribers)
        self._push(subscribers, event)

    def _store(self, event: dict[str, Any]) -> None:
        """记下用于重放的事件，同时压缩体积：重放结果不变，但不会随输出的字数线性增长。

        - 同一条回答连续的文字增量合并成一条；
        - 草稿和思考（_TRANSIENT_TEXT）每次 reset 都会清空，之前的同名事件不再需要重放。
        """
        kind = event.get("type")
        if kind == "CUSTOM" and event.get("name") == "log_agent.turn":
            value = event.get("value") or {}
            if isinstance(value, dict) and isinstance(value.get("turn"), int):
                self.saved_turn = value["turn"]
        last = self.events[-1] if self.events else None
        if (kind == "TEXT_MESSAGE_CONTENT" and last is not None and last.get("type") == kind
                and last.get("messageId") == event.get("messageId")):
            # 推给订阅者的是原事件对象，这里只替换存档里的那一份，不能原地修改
            self.events[-1] = {**last, "delta": str(last.get("delta", "")) + str(event.get("delta", ""))}
            return
        name = event.get("name")
        if kind == "CUSTOM" and name in _TRANSIENT_TEXT:
            value = event.get("value") or {}
            if value.get("reset"):
                self.events = [e for e in self.events if not (e.get("type") == "CUSTOM" and e.get("name") == name)]
            elif (last is not None and last.get("type") == "CUSTOM" and last.get("name") == name
                    and "delta" in (last.get("value") or {}) and "delta" in value):
                merged = str(last["value"]["delta"]) + str(value["delta"])
                self.events[-1] = {**last, "value": {**last["value"], "delta": merged}}
                return
        self.events.append(event)

    def finish(self) -> None:
        with self._lock:
            self.finished_at = time.time()
            subscribers, self._subscribers = self._subscribers, []
        self._finished.set()
        self._push(subscribers, None)
        # 保留期一过就释放事件，不依赖之后还有没有人来查
        timer = threading.Timer(LIVE_RUN_GRACE_SECONDS, discard_live_run, args=(self.session, self))
        timer.daemon = True
        timer.start()

    def subscribe(self, loop: Any, queue: Any) -> list[dict[str, Any]]:
        """返回到目前为止的全部事件；若还没结束，之后的事件推到 queue（结束时推 None）。"""
        with self._lock:
            snapshot = list(self.events)
            if self.done:
                queue.put_nowait(None)
            else:
                self._subscribers.append((loop, queue))
        return snapshot

    def unsubscribe(self, queue: Any) -> None:
        with self._lock:
            self._subscribers = [(lp, q) for lp, q in self._subscribers if q is not queue]

    @staticmethod
    def _push(subscribers: list[tuple[Any, Any]], event: dict[str, Any] | None) -> None:
        for loop, queue in subscribers:
            try:
                loop.call_soon_threadsafe(queue.put_nowait, event)
            except RuntimeError:  # 订阅者所在的事件循环已关闭
                pass

    def describe(self) -> dict[str, Any]:
        return {"active": not self.done, "question": self.question, "run_id": self.run_id,
                "attachments": self.attachments, "turn": self.turn, "saved_turn": self.saved_turn,
                "started": self.started, "finished_at": self.finished_at}


_LIVE_LOCK = threading.Lock()
_LIVE_RUNS: dict[str, LiveRun] = {}
# 停止请求比提问请求先到（刚发出就点停止）时先记下 run_id，这一轮一登记就立刻按中断处理
_EARLY_STOPS: dict[str, float] = {}
EARLY_STOP_TTL_SECONDS = 300


def register_live_run(run: LiveRun) -> None:
    with _LIVE_LOCK:
        _LIVE_RUNS[run.session] = run
        if _EARLY_STOPS.pop(run.run_id, None) is not None:
            run.cancelled.set()


def get_live_run(session: str) -> LiveRun | None:
    with _LIVE_LOCK:
        return _LIVE_RUNS.get(session)


def active_session_names() -> set[str]:
    """返回当前仍有未结束分析轮次的会话名集合。"""
    with _LIVE_LOCK:
        return {name for name, run in _LIVE_RUNS.items() if not run.done}


def discard_live_run(session: str, run: LiveRun | None = None) -> None:
    """移除会话的 live run；给了 run 时只在它仍是当前登记的那一轮时才移除。"""
    with _LIVE_LOCK:
        if run is None or _LIVE_RUNS.get(session) is run:
            _LIVE_RUNS.pop(session, None)


def request_stop(session: str, run_id: str | None) -> dict[str, Any]:
    """停止指定的一轮。还没登记的 run_id 先记下，等它开始时直接按中断处理。"""
    with _LIVE_LOCK:
        live = _LIVE_RUNS.get(session)
        if live is not None and (run_id is None or live.run_id == run_id):
            if live.done:
                return {"stopped": False, "finished": True}
            live.cancelled.set()
            return {"stopped": True}
        if run_id is None:
            return {"stopped": False, "finished": True}
        now = time.time()
        for key in [k for k, t in _EARLY_STOPS.items() if now - t > EARLY_STOP_TTL_SECONDS]:
            del _EARLY_STOPS[key]
        _EARLY_STOPS[run_id] = now
        return {"stopped": True, "pending": True}


def _event(kind: str, **fields: Any) -> dict[str, Any]:
    return {"type": kind, "timestamp": int(time.time() * 1000), **fields}


def custom(name: str, value: Any) -> dict[str, Any]:
    return _event("CUSTOM", name=name, value=value)


_APPENDIX_START = re.compile(r"^```log-agent", re.MULTILINE)
_APPENDIX_LOOKBEHIND = len("```log-agent")


class _TextTap:
    """包住 message_stream：把每个增量转发给浏览器，并在这里响应取消。

    还看不出是不是报告正文时（可能只是工具调用前的一句旁白），增量作为草稿推给时间线；
    一旦判定为正文，就逐个增量直接推进助手消息，浏览器里是连续的打字机效果。
    终端那边 StreamRenderer 仍按完整的 Markdown 块固化，存档内容不受影响。
    """

    def __init__(self, inner: Any, renderer: WebStreamRenderer) -> None:
        self._inner = inner
        self._renderer = renderer

    @property
    def text(self):
        from ..render_report import looks_like_report

        renderer = self._renderer
        renderer.emit(custom("log_agent.draft", {"reset": True}))
        self._stream_thinking()
        buffer = ""
        appendix_seen = False
        for delta in self._inner.text:
            renderer.check_cancelled()
            if delta:
                scan_from = max(0, len(buffer) - _APPENDIX_LOOKBEHIND)
                buffer += delta
                if renderer.live_answer:
                    renderer.emit_answer(delta)
                    # 正文写完、开始写机器附录：附录在页面上是隐藏的，不提示的话看起来像已经结束。
                    # 只扫新增的尾部（多留一个围栏标记的长度，接住跨增量的情况），不必每个字都扫全文；
                    # 带 pos 的 search 里 ^ 仍只匹配真正的行首，语义不变
                    if not appendix_seen and _APPENDIX_START.search(buffer, scan_from):
                        appendix_seen = True
                        renderer.phase("structuring")
                elif looks_like_report(buffer):
                    renderer.live_answer = True
                    renderer.emit(custom("log_agent.draft", {"reset": True}))
                    renderer.emit_answer(buffer.lstrip(), new_block=True)
                else:
                    renderer.emit(custom("log_agent.draft", {"delta": delta}))
            yield delta

    def _stream_thinking(self) -> None:
        """正文开始之前逐个消费原始事件，把思考增量推给浏览器，也让这段时间能响应停止。

        流带回放缓冲：这里读过的事件不影响随后从头迭代 `.text`。
        """
        renderer = self._renderer
        renderer.reset_thinking()
        if not hasattr(type(self._inner), "__iter__"):
            return
        for event in self._inner:
            renderer.check_cancelled()
            block = event.get("delta") or event.get("content") or {}
            kind = block.get("type") if isinstance(block, dict) else None
            if kind == "reasoning-delta":
                renderer.emit_thinking(block.get("reasoning") or "")
            elif kind in ("text-delta", "text"):
                return

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)


class WebStreamRenderer(StreamRenderer):
    def __init__(self, emit: Emit, cancelled: threading.Event, *, linker=None, budget=None,
                 redact_owner: bool = True, follow_up_context: dict[str, Any] | None = None) -> None:
        super().__init__(verbose=False, linker=linker, budget=budget, silent=True)
        from .app import _redacted_copy

        # generate_follow_ups 要的 question / asked / has_code：发给 agent 的消息里拼了来源说明，不能直接当用户问题用
        self.follow_up_context = follow_up_context

        self.emit = lambda event: emit(_redacted_copy(event, redact_owner))
        self.cancelled = cancelled
        self.message_id = f"msg-{uuid.uuid4().hex[:12]}"
        self.message_open = False
        # 当前这次模型输出已经在逐字推给浏览器：_flush_answer 只做存档记账，不再重复推送
        self.live_answer = False
        self.sent_any = False
        self.current_phase = ""
        self._thinking_sent = False
        self._announced: set[str] = set()
        self.tracker.on_main_tool_finished = self._tool_returned
        self.tracker.on_subcall_started = self._subcall_started

    def reset_thinking(self) -> None:
        if self._thinking_sent:
            self._thinking_sent = False
            self.emit(custom("log_agent.thinking", {"reset": True}))

    def emit_thinking(self, delta: str) -> None:
        if delta:
            self._thinking_sent = True
            self.emit(custom("log_agent.thinking", {"delta": delta}))

    def _tool_returned(self, call_id: str) -> None:
        # 很快的工具可能在 tool_start 发出之前就返回了，那种情况由 _on_tool 补发
        if call_id not in self._announced:
            return
        began, ended = self.tracker.tool_timing(call_id)
        if began is not None and ended is not None:
            self.emit(custom("log_agent.tool_returned", {"id": call_id, "seconds": round(ended - began, 3)}))

    def _subcall_started(self, task_call_id: str, call: SubCall) -> None:
        self.emit(custom("log_agent.subtool", {
            "id": task_call_id, "name": call.name, "label": _tool_meta(call.name)[1], "args": call.args,
        }))

    def phase(self, name: str) -> None:
        """正文之后的收尾阶段（整理结构化报告 → 核对证据 → 保存），每个阶段只通知一次。"""
        if name == self.current_phase:
            return
        self.current_phase = name
        self.emit(custom("log_agent.phase", {"phase": name}))

    def _on_phase(self, name: str) -> None:
        self.phase(name)
        self.check_cancelled()

    def _suggest_follow_ups(self, post: Any, result: TurnResult) -> None:
        if self.follow_up_context is None or not result.report.strip():
            return
        from ..followups import generate_follow_ups

        self._on_phase("suggesting")
        try:
            result.follow_ups, calls = generate_follow_ups(
                post.models, report=result.report, analysis=result.analysis, **self.follow_up_context,
            )
        except Exception as exc:  # noqa: BLE001 — 追问是附加步骤，失败时页面退回按报告字段生成的追问
            calls = [{"purpose": "follow_ups", "error": f"{type(exc).__name__}: {exc}"[:300]}]
        self._absorb_post_calls(result, calls)

    def check_cancelled(self) -> None:
        if self.cancelled.is_set():
            raise TurnCancelled()

    def emit_answer(self, text: str, *, new_block: bool = False) -> None:
        if not text:
            return
        if not self.message_open:
            self.emit(_event("TEXT_MESSAGE_START", messageId=self.message_id, role="assistant"))
            self.message_open = True
        separator = "\n\n" if new_block and self.sent_any else ""
        self.emit(_event("TEXT_MESSAGE_CONTENT", messageId=self.message_id, delta=separator + text))
        self.sent_any = True

    def _on_message(self, message_stream: Any) -> None:
        self.check_cancelled()
        # 中断时保留 live_answer，让 run() 补存残段而不重复推送。
        super()._on_message(_TextTap(message_stream, self))
        self.live_answer = False
        self.emit(custom("log_agent.draft", {"reset": True}))

    def _on_tool(self, tool_stream: Any) -> None:
        self.check_cancelled()
        before = self.tool_count
        super()._on_tool(tool_stream)
        if self.tool_count > before:
            run = self.running[-1]
            self.emit(custom("log_agent.tool_start", {
                "id": run.call_id, "name": run.name, "label": run.label, "args": run.args, "note": run.note,
                "started_at": int(time.time() * 1000),
            }))
            self._announced.add(run.call_id)
            self._tool_returned(run.call_id)

    def _record(self, run, subagent: str = "", incomplete: bool = False) -> None:
        super()._record(run, subagent, incomplete=incomplete)
        record = asdict(self.records[-1])
        self.emit(custom("log_agent.tool_end", {"id": run.call_id, "label": run.label, **record}))

    def _flush_answer(self, text: str) -> None:
        before = len(self.answer_parts)
        super()._flush_answer(text)
        if len(self.answer_parts) == before or self.live_answer:
            return
        self.emit_answer(text, new_block=True)

    def close_message(self) -> None:
        if self.message_open:
            self.emit(_event("TEXT_MESSAGE_END", messageId=self.message_id))
            self.message_open = False


def session_no_redact(store: SessionStore, name: str) -> bool:
    """会话最初是否关闭了脱敏：chat 把它记在每轮快照的 settings 里，续问时沿用。"""
    last = store.last_turn(name) or {}
    info = store.get(name)
    return bool((info.settings if info else {}).get("no_redact", (last.get("settings") or {}).get("no_redact")))


def _open_memory(memory_path: Path | None, mode: str, info: SessionInfo):
    """和 CLI 共用同一个记忆库与项目归属；记忆库打不开时本轮不用记忆，不影响分析。"""
    from ..memory import MemorySession, MemoryStore, default_memory_path, normalize_mode, project_key

    # serve 启动时已校验；这里兜底时宁可关闭，也不在用户想关掉记忆时悄悄打开
    mode = normalize_mode(mode) or "off"
    if mode == "off":
        return None
    try:
        store = MemoryStore(memory_path or default_memory_path())
    except (sqlite3.Error, OSError):
        return None
    return MemorySession(store=store, mode=mode, project=project_key(info.code), session=info.name)


def run_turn(
    *,
    db_path: Path,
    info: SessionInfo,
    question: str,
    emit: Emit,
    cancelled: threading.Event,
    agent_factory: AgentFactory,
    base_url: str | None,
    thread_id: str,
    run_id: str,
    google_base_url: str | None = None,
    redact_owner: bool = True,
    memory_path: Path | None = None,
    memory_mode: str = "suggest",
    prefix: str = "",
    experience_path: Path | None = None,
    attachments: list[Any] | None = None,
    mcp_cwd: Path | None = None,
    uploads_dir: Path | None = None,
    skill_sources: Sequence[Any] = (),
) -> dict[str, Any] | None:
    """执行一轮续问并存进会话；返回本轮报告快照。调用方负责持有该会话的 session_lock。"""
    from langgraph.checkpoint.sqlite import SqliteSaver

    from .. import logfile, redact, scope, timefilter
    from ..budget import TokenBudget, parse_budget
    from ..citations import CitationLinker
    from ..cli_context import _build_context_message, _run_config
    from ..compare import parse_range
    from ..experience import open_session as open_experience
    from ..export import build_payload
    from ..task_mode import TaskMode, code_message
    from .app import _redacted_copy
    from .attachments import build_content, describe

    settings = dict(info.settings)
    mode = TaskMode.from_settings(settings)
    code_only = mode != TaskMode.DIAGNOSE
    pending_note = settings.pop("pending_note", None)
    attachments = attachments or []
    similar: list[dict[str, Any]] = []
    original_emit = emit

    def emit(event):
        original_emit(_redacted_copy(event, redact_owner))

    emit(_event("RUN_STARTED", threadId=thread_id, runId=run_id))
    conn = connect_db(db_path, check_same_thread=False)
    memory = None
    experience = None
    try:
        store = SessionStore(conn)
        no_redact = session_no_redact(store, info.name)

        def save(result: TurnResult, effective_logs: list[str]) -> dict[str, Any]:
            payload = build_payload(
                result, question=question, logs=effective_logs, code=info.code, model=info.model,
                settings={**settings, "no_redact": no_redact},
            )
            if similar:
                payload["similar_cases"] = similar
            if attachments:
                payload["attachments"] = describe(attachments)
            store.record_turn(info.name, question, result.usage.get("total", 0), payload)
            if pending_note and result.ok:
                latest = store.get(info.name)
                if latest is not None and latest.settings.get("pending_note") == pending_note:
                    store.touch(info.name, latest.logs, latest.code, latest.model,
                                {k: v for k, v in latest.settings.items() if k != "pending_note"})
            updated = store.get(info.name)
            emit(custom("log_agent.turn", {
                "turn": updated.turns if updated else None,
                "status": payload["status"],
                "error": payload["error"],
                "summary": payload["summary"],
                "structured_status": payload["structured_status"],
            }))
            if result.error:
                emit(_event("RUN_ERROR", threadId=thread_id, runId=run_id, message=result.error))
            else:
                emit(_event("RUN_FINISHED", threadId=thread_id, runId=run_id, finishReason="stop"))
            return payload

        # 先到的停止请求也要形成可追溯的轮次；不连接 MCP、不启动模型，不消费待发送的来源更改。
        if cancelled.is_set():
            return save(TurnResult(interrupted=True, task_mode=mode), list(info.logs))
        with ExitStack() as stack:
            stack.enter_context(timefilter.override_timezone(settings.get("timezone") or "UTC"))
            stack.enter_context(logfile.override_forced_encoding(settings.get("encoding") or None))
            stack.enter_context(timefilter.override_window(settings.get("since") or None, settings.get("until") or None))
            stack.enter_context(redact.override_enabled(not no_redact))
            stack.enter_context(scope.override_scope(info.logs, info.code))

            baseline = parse_range(settings["baseline"]) if settings.get("baseline") else None
            budget = TokenBudget(parse_budget(str(settings["budget"]))) if settings.get("budget") else None
            max_steps = int(settings.get("max_steps") or 120)
            config = _run_config(max_steps, info.name)

            memory = _open_memory(memory_path, memory_mode, info)
            experience = None if code_only else open_experience(info.code, info.name, path=experience_path)
            if experience is not None:
                current = store.get(info.name)
                experience.turn = (current.turns if current else info.turns) + 1

            safe_name = re.sub(r"[^A-Za-z0-9._-]+", "_", info.name).strip("_") or "session"
            staging_root = (uploads_dir or (db_path.parent / "uploads")).expanduser().resolve()
            skill_session = None
            requested_skills = None if code_only else settings.get("log_skills")
            if isinstance(requested_skills, list) and requested_skills:
                from ..log_skills import LogSkillSession, discover, select

                skill_session = LogSkillSession(
                    select(discover(skill_sources), requested_skills),
                    staging_dir=staging_root / "skills" / safe_name,
                    cancelled=cancelled,
                )
            can_run_skill = skill_session is not None and skill_session.runnable

            mcp_session = None
            requested_mcp = None if code_only else settings.get("mcp")
            if isinstance(requested_mcp, list) and requested_mcp:
                from ..config import ConfigError, load_config
                from ..mcp_client import McpSession
                from ..mcp_config import load_mcp_settings, select_servers

                try:
                    mcp_settings = load_mcp_settings(load_config(mcp_cwd).shared.get("mcp"))
                    selected_mcp = select_servers(mcp_settings, requested_mcp)
                except ConfigError as exc:
                    raise RuntimeError(f"MCP 配置无效：{exc}") from exc
                if selected_mcp:
                    mcp_session = stack.enter_context(
                        McpSession.open(
                            selected_mcp,
                            settings=mcp_settings,
                            staging_dir=staging_root / "mcp" / safe_name,
                        )
                    )
                    if not info.logs and not can_run_skill and (not mcp_session.connected_servers or not mcp_session.tools):
                        reasons = "；".join(f"{f.name}: {f.error}" for f in mcp_session.failed_servers)
                        raise RuntimeError(
                            "没有本地日志文件，也没有能直接查询的 skill，且所有 MCP 服务均未能提供可用工具"
                            + (f"（{reasons}）" if reasons else "")
                        )

            if cancelled.is_set():
                return save(TurnResult(interrupted=True, task_mode=mode), list(info.logs))
            checkpointer = SqliteSaver(conn)
            factory_kwargs: dict[str, Any] = {
                "model": info.model,
                "checkpointer": checkpointer,
                "base_url": settings.get("base_url") or base_url,
                "budget": budget,
                "memory": memory,
                "experience": experience,
            }
            eff_google_url = settings.get("google_base_url") or google_base_url
            if eff_google_url is not None:
                factory_kwargs["google_base_url"] = eff_google_url
            if mcp_session is not None:
                factory_kwargs["mcp"] = mcp_session
            if skill_session is not None:
                factory_kwargs["log_skills"] = skill_session
            if code_only:
                factory_kwargs["task_mode"] = mode
            agent = agent_factory(**factory_kwargs)
            try:
                first_turn = checkpointer.get(config) is None
            except Exception:
                first_turn = True
            message = question
            if mode == TaskMode.IMPACT:
                from ..impact import impact_message

                message = impact_message(info.code, settings["comparison"], question, first=first_turn)
            elif first_turn and code_only:
                message = code_message(info.code, question)
            elif first_turn:
                message = _build_context_message(info.logs, info.code, question, baseline)
                from ..cases import first_turn_hint

                hint, similar = first_turn_hint(conn, info.logs, info.code, info.name)
                message += hint
                if similar:
                    emit(custom("log_agent.similar_cases", {"cases": similar}))
            # 会话中途在网页上改了来源 / 范围：和 CLI 的 source_note 一样，在下一条消息前告知模型
            if pending_note and not first_turn:
                message = f"{pending_note}\n\n{message}"
            if prefix:
                message = f"{prefix}\n\n{message}"
            # 文本附件按上面已应用的会话脱敏设置处理；有图片时变成多模态内容块
            content = build_content(message, attachments)

            renderer = WebStreamRenderer(
                original_emit, cancelled, linker=CitationLinker(info.logs, info.code, mode="off"), budget=budget,
                redact_owner=redact_owner,
                follow_up_context={
                    "question": question,
                    "asked": [brief["question"] for brief in store.turn_briefs(info.name) if brief["question"]],
                    "has_code": bool(info.code),
                },
            )
            result = renderer.run(agent, {"messages": [{"role": "user", "content": content}]}, config=config)
            renderer.close_message()
            renderer.phase("saving")
            if cancelled.is_set():
                result.interrupted = True
            if memory is not None and not result.interrupted:
                # 候选登记进记忆库；对话页收到事件后重新拉取本会话待确认的候选，直接在对话里请用户确认
                try:
                    immediate = memory.finish_turn(question)
                    pending = len(memory.session_due())
                except sqlite3.Error:
                    immediate, pending = [], 0
                emit(custom("log_agent.memory", {"immediate": len(immediate), "pending": pending}))

            effective_logs = list(info.logs)
            added_staged = [
                path
                for source in (mcp_session, skill_session) if source is not None
                for path in source.staged_logs if path not in effective_logs
            ]
            if added_staged:
                effective_logs.extend(added_staged)
                latest_for_logs = store.get(info.name)
                if latest_for_logs is not None:
                    merged_logs = list(dict.fromkeys([*latest_for_logs.logs, *added_staged]))
                    store.touch(info.name, merged_logs, latest_for_logs.code, latest_for_logs.model, latest_for_logs.settings)

            return save(result, effective_logs)
    finally:
        if memory is not None:
            memory.store.close()
        if experience is not None:
            experience.store.close()
        conn.close()
