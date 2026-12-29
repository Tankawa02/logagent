"""通过 LangChain 回调追踪子代理内部的工具调用与 token 用量。

`stream_events` 只推送主代理这一层的消息和工具调用；子代理在 `task` 工具内部
`invoke`，它的事件不会出现在主流里。但子代理继承了父级 config，回调会一路传下去，
所以用回调顺着 run 树往上找到所属的 `task`，就能把子代理的每一步挂到对应的委派行下面。
"""

from __future__ import annotations

import threading
import time
from collections import defaultdict
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any
from uuid import UUID

from langchain_core.callbacks import BaseCallbackHandler

from .usage import add_usage, empty_usage, usage_from_metadata

_MAX_ANCESTRY = 256


@dataclass
class SubCall:
    """子代理里的一次工具调用。字段与主流的工具句柄对齐，渲染层可以直接复用。"""

    name: str
    args: dict[str, Any]
    started: float = field(default_factory=time.perf_counter)
    ended: float | None = None
    output: Any = None
    error: str | None = None

    @property
    def completed(self) -> bool:
        return self.ended is not None


def _usage_of(response: Any) -> list[tuple[str, dict[str, int]]]:
    """每个 generation 的（接口回报的模型名, 用量）。"""
    found = []
    for batch in getattr(response, "generations", None) or []:
        for generation in batch:
            message = getattr(generation, "message", None)
            metadata = getattr(message, "response_metadata", None) or {}
            model = str(metadata.get("model_name") or metadata.get("model") or "")
            found.append((model, usage_from_metadata(getattr(message, "usage_metadata", None))))
    return found


class SubagentTracker(BaseCallbackHandler):
    """线程安全：并行的多个子代理会在不同线程里触发回调。"""

    raise_error = False

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._parent: dict[UUID, UUID | None] = {}
        self._task_runs: dict[UUID, str] = {}
        self._calls: dict[UUID, SubCall] = {}
        self._children: dict[str, list[SubCall]] = defaultdict(list)
        self._usage = empty_usage()
        self._usage_by_model: dict[str, dict[str, int]] = {}
        self._model_calls = 0
        self._main_inputs: list[list[Any]] = []
        self._tool_outputs: dict[str, Any] = {}
        self._main_runs: dict[UUID, str] = {}
        self._main_times: dict[str, tuple[float, float | None]] = {}
        # 实时进度钩子，在工具所在的线程里、锁外调用
        self.on_main_tool_finished: Callable[[str], None] | None = None
        self.on_subcall_started: Callable[[str, SubCall], None] | None = None

    # ---- 查询（渲染线程调用）----------------------------------------------

    def tool_timing(self, tool_call_id: str) -> tuple[float | None, float | None]:
        """主代理工具真实的（开始, 结束）时刻。

        新版 langgraph 的流式句柄不带结束时间，并行工具只能等到下一条消息才统一结算，
        直接用结算时刻会让同一批工具显示成一样的耗时，所以以回调记下的时刻为准。
        """
        with self._lock:
            return self._main_times.get(tool_call_id, (None, None))

    def children(self, task_call_id: str) -> list[SubCall]:
        with self._lock:
            return list(self._children.get(task_call_id, ()))

    @property
    def usage(self) -> dict[str, int]:
        with self._lock:
            return dict(self._usage)

    @property
    def usage_by_model(self) -> dict[str, dict[str, int]]:
        with self._lock:
            return {model: dict(usage) for model, usage in self._usage_by_model.items()}

    @property
    def tool_count(self) -> int:
        with self._lock:
            return sum(len(calls) for calls in self._children.values())

    @property
    def model_calls(self) -> int:
        with self._lock:
            return self._model_calls

    # ---- run 树 -----------------------------------------------------------

    def _remember(self, run_id: UUID, parent_run_id: UUID | None) -> None:
        with self._lock:
            self._parent[run_id] = parent_run_id

    def _owner(self, run_id: UUID | None) -> str | None:
        """沿父链向上找最近的 `task` 工具，返回它的 tool_call_id；主代理自己的调用返回 None。"""
        current = run_id
        for _ in range(_MAX_ANCESTRY):
            if current is None:
                return None
            if current in self._task_runs:
                return self._task_runs[current]
            current = self._parent.get(current)
        return None

    # ---- 回调 -------------------------------------------------------------

    def on_chain_start(self, serialized: Any, inputs: Any, *, run_id: UUID, parent_run_id: UUID | None = None, **kwargs: Any) -> None:
        self._remember(run_id, parent_run_id)

    def on_chat_model_start(self, serialized: Any, messages: Any, *, run_id: UUID, parent_run_id: UUID | None = None, **kwargs: Any) -> None:
        self._remember(run_id, parent_run_id)
        with self._lock:
            if self._owner(parent_run_id) is None and messages:
                # 主代理每次模型调用的完整输入，按调用顺序排队，trace 用它还原「模型看到了什么」
                self._main_inputs.append(list(messages[0]))

    def main_input(self, index: int) -> list[Any] | None:
        """第 index 次（从 0 开始）主代理模型调用的输入消息。"""
        with self._lock:
            return self._main_inputs[index] if 0 <= index < len(self._main_inputs) else None

    def on_llm_start(self, serialized: Any, prompts: Any, *, run_id: UUID, parent_run_id: UUID | None = None, **kwargs: Any) -> None:
        self._remember(run_id, parent_run_id)

    def on_llm_end(self, response: Any, *, run_id: UUID, parent_run_id: UUID | None = None, **kwargs: Any) -> None:
        with self._lock:
            if self._owner(run_id) is None:
                return
            self._model_calls += 1
            for model, usage in _usage_of(response):
                add_usage(self._usage, usage)
                add_usage(self._usage_by_model.setdefault(model, empty_usage()), usage)

    def on_tool_start(
        self,
        serialized: Any,
        input_str: str,
        *,
        run_id: UUID,
        parent_run_id: UUID | None = None,
        inputs: dict[str, Any] | None = None,
        **kwargs: Any,
    ) -> None:
        name = (serialized or {}).get("name") or kwargs.get("name") or ""
        tool_call_id = kwargs.get("tool_call_id")
        with self._lock:
            self._parent[run_id] = parent_run_id
            owner = self._owner(parent_run_id)
            if owner is None and tool_call_id:
                self._main_runs[run_id] = tool_call_id
                self._main_times[tool_call_id] = (time.perf_counter(), None)
            if name == "task" and owner is None:
                self._task_runs[run_id] = tool_call_id or str(run_id)
                return
            if owner is None:
                return
            call = SubCall(name=name, args=dict(inputs) if isinstance(inputs, dict) else {"input": input_str})
            self._calls[run_id] = call
            self._children[owner].append(call)
        if self.on_subcall_started is not None:
            self.on_subcall_started(owner, call)

    def tool_output(self, tool_call_id: str) -> Any:
        """按 tool_call_id 取工具的完整返回（ToolMessage，含 artifact / status）。"""
        with self._lock:
            return self._tool_outputs.get(tool_call_id)

    def on_tool_end(self, output: Any, *, run_id: UUID, **kwargs: Any) -> None:
        with self._lock:
            # langgraph-prebuilt 1.1.1 起，流式 tool 事件里的 output 只剩正文字符串，
            # artifact 和 status 都丢了；回调拿到的仍是完整 ToolMessage，在这里留一份
            tool_call_id = getattr(output, "tool_call_id", None)
            if tool_call_id:
                self._tool_outputs[tool_call_id] = output
            finished = self._finish_main(run_id)
            call = self._calls.get(run_id)
            if call is not None:
                call.output = output
                call.ended = time.perf_counter()
        self._notify_finished(finished)

    def _notify_finished(self, call_id: str | None) -> None:
        if call_id is not None and self.on_main_tool_finished is not None:
            self.on_main_tool_finished(call_id)

    def _finish_main(self, run_id: UUID) -> str | None:
        call_id = self._main_runs.pop(run_id, None)
        if call_id is not None and call_id in self._main_times:
            self._main_times[call_id] = (self._main_times[call_id][0], time.perf_counter())
        return call_id

    def on_tool_error(self, error: BaseException, *, run_id: UUID, **kwargs: Any) -> None:
        with self._lock:
            finished = self._finish_main(run_id)
            call = self._calls.get(run_id)
            if call is not None:
                call.error = str(error) or type(error).__name__
                call.ended = time.perf_counter()
        self._notify_finished(finished)
