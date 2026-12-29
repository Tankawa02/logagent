"""本地预览 / 端到端检查用：造一份带错误尖峰的会话，用脚本化模型启动 Web 界面（不需要 API Key）。

用法：uv run python -m tests.web_preview [目录] [端口]
打开终端里打印的地址即可看到时间线、报告证据对照；网页续问会走脚本化模型，完整跑一遍真实的 agent 链路。
"""

from __future__ import annotations

import sys
import time
from pathlib import Path
from types import SimpleNamespace

import uvicorn
from langchain_core.messages import AIMessage, AIMessageChunk
from langchain_core.outputs import ChatGenerationChunk

from log_agent import agent as agent_module
from log_agent import cli
from log_agent.followups import FollowUps
from log_agent.postprocess import PostProcessor
from log_agent.web.app import WebConfig, create_app

from .conftest import ScriptedChatModel, tool_call
from .web_fixtures import SESSION, report_text, seed_session, spike_log


class PacedChatModel(ScriptedChatModel):
    """按真实模型的节奏逐字输出：先想、再说、最后调工具，用来看「分析进行中」的界面。"""

    def _stream(self, messages, stop=None, run_manager=None, **kwargs):
        upcoming = self.script[min(self.cursor, len(self.script) - 1)]
        time.sleep(1.2)
        for char in upcoming.additional_kwargs.get("reasoning_content", ""):
            time.sleep(0.03)
            yield ChatGenerationChunk(message=AIMessageChunk(content="", additional_kwargs={"reasoning_content": char}))
        for chunk in super()._stream(messages, stop=stop, run_manager=run_manager, **kwargs):
            text = chunk.message.content
            for i in range(0, len(text), 4):
                time.sleep(0.02)
                yield ChatGenerationChunk(message=AIMessageChunk(content=text[i:i + 4]))
            yield ChatGenerationChunk(message=chunk.message.model_copy(update={"content": ""}))


class PreviewPostModel:
    """只会答「相关追问」的收尾模型，用来看模型追问在页面上的样子。"""

    def with_structured_output(self, schema, method, include_raw):
        if schema is not FollowUps:
            raise NotImplementedError

        def invoke(_messages):
            time.sleep(2)
            return {"raw": AIMessage(content=""), "parsing_error": None, "parsed": schema.model_validate({"questions": [
                "缺 order_id 的请求是从哪个入口进来的？", "10:05 之前有没有出现过同样的 KeyError？", "pay() 里该怎么处理缺失的 order_id？",
            ]})}

        return SimpleNamespace(invoke=invoke)


def thinking(message: AIMessage, text: str) -> AIMessage:
    return message.model_copy(update={"additional_kwargs": {"reasoning_content": text}})


def main(argv: list[str]) -> None:
    root = Path(argv[0] if argv else "/tmp/log-agent-preview").resolve()
    port = int(argv[1]) if len(argv) > 1 else 8765
    (root / "repo" / "app").mkdir(parents=True, exist_ok=True)
    (root / "repo" / "app" / "order.py").write_text(
        "def pay(order):\n    # 支付入口\n    return order['order_id']\n", encoding="utf-8",
    )
    log = spike_log(root / "app.log")
    db = root / "sessions.db"
    db.unlink(missing_ok=True)
    seed_session(db, log, root / "repo")

    real_build = agent_module.build_agent

    def scripted(**kwargs):
        script = [
            thinking(AIMessage(content="先看一下整体分布。", tool_calls=[
                {"name": "log_overview", "args": {"path": str(log)}, "id": "o1", "type": "tool_call"}]),
                "用户想知道支付失败的原因。还不清楚错误集中在哪个时间段，直接搜关键字容易漏。先拿到整体分布，再决定往哪个窗口深挖。"),
            thinking(tool_call("search_logs", "s1", path=str(log), pattern="KeyError", regex=False),
                     "错误在 10:05 之后明显变多，之前几乎没有。这更像一次变更或某类请求触发的，而不是慢慢积累的。先确认报错类型是不是同一种。"),
            thinking(tool_call("task", "t1", subagent_type="code-investigator", description="找到 order_id 的读取位置"),
                     "全部是 KeyError: order_id，类型一致。接下来要回到源码，看这个字段在哪里读取、有没有做缺失保护。"),
            tool_call("list_code_files", "l1", code_dir=str(root / "repo")),
            tool_call("grep_code", "g1", code_dir=str(root / "repo"), pattern="order_id", regex=False),
            tool_call("read_code_file", "c1", code_dir=str(root / "repo"), rel_path="app/order.py"),
            AIMessage(content="order_id 在 app/order.py 的 pay() 里直接用下标读取，没有判断是否缺失。"),
            thinking(AIMessage(content=report_text(log)),
                     "源码里直接用下标取值，和日志里的异常对得上。证据够了，可以下结论。"),
        ]
        agent = real_build(model=PacedChatModel(script=script), checkpointer=kwargs.get("checkpointer"))
        agent.log_agent_post = PostProcessor(PreviewPostModel(), "auto")
        return agent

    agent_module.build_agent = scripted
    config = WebConfig(db_path=db, token="preview", agent_factory=cli._web_agent_factory, can_chat=True)
    print(f"http://127.0.0.1:{port}/sessions/{SESSION}?token=preview", flush=True)
    uvicorn.run(create_app(config), host="127.0.0.1", port=port, log_level="warning")


if __name__ == "__main__":
    main(sys.argv[1:])
