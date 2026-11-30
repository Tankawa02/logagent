from __future__ import annotations

import base64
import gzip
import json
import subprocess
from pathlib import Path

from langchain_core.messages import AIMessage

from log_agent import redact
from log_agent.agent import build_agent
from log_agent.aggregate import aggregate_logs
from log_agent.decode import decode_value
from log_agent.gittools import diff_refs
from log_agent.render_tools import _tool_parts, summarize_tool_output
from log_agent.scope import override_scope
from log_agent.timefilter import override_timezone
from log_agent.tools import list_log_files, search_logs

from .test_agent import _RecordingModel


def test_list_log_files_with_scope_and_gzip(tmp_path: Path) -> None:
    a = tmp_path / "a.log"
    b = tmp_path / "b.log.gz"
    a.write_text("2026-06-09 10:00:00 INFO hi\n", encoding="utf-8")
    b.write_bytes(gzip.compress(b"2026-06-09 10:00:01 ERROR gz\n"))

    with override_scope([a, b], []):
        out = list_log_files()
    assert out.status == "ok"
    assert out.meta["count"] == 2
    assert out.meta["readable"] == 2
    assert "a.log" in out and "b.log.gz" in out and "gzip" in out

    summary, failed = summarize_tool_output("list_log_files", type("M", (), {"content": str(out), "artifact": out.artifact})())
    assert not failed and "2/2" in summary


def test_search_logs_multi_file_and_scope(tmp_path: Path) -> None:
    a = tmp_path / "svc-a.log"
    b = tmp_path / "svc-b.log"
    c = tmp_path / "outside.log"
    a.write_text("2026-06-09 10:00:00 INFO ok\n2026-06-09 10:00:01 ERROR KeyError order_id\n", encoding="utf-8")
    b.write_text("2026-06-09 10:00:02 ERROR KeyError user_id\n2026-06-09 10:00:03 INFO done\n", encoding="utf-8")
    c.write_text("2026-06-09 10:00:04 ERROR KeyError secret\n", encoding="utf-8")

    with override_scope([a, b], []):
        # 显式传 paths
        out = search_logs(pattern="KeyError", regex=False, paths=[str(a), str(b)])
        assert out.status == "ok"
        assert out.meta["hits"] == 2
        assert out.meta["files"] == 2
        assert "svc-a.log:2:" in out
        assert "svc-b.log:1:" in out

        # path 和 paths 均留空 -> 自动搜索当前会话全部日志
        auto_out = search_logs(pattern="KeyError", regex=False)
        assert auto_out.status == "ok" and auto_out.meta["hits"] == 2

        # 越权路径被跳过，不会泄露 c 的内容
        mixed = search_logs(pattern="KeyError", regex=False, paths=[str(a), str(c)])
        assert "svc-a.log:2:" in mixed
        assert "secret" not in mixed
        assert mixed.meta["skipped_files"] == 1


def test_aggregate_logs_top_values_numeric_stats_and_time_series(tmp_path: Path) -> None:
    log = tmp_path / "api.jsonl"
    rows = [
        {"ts": "2026-06-09T10:00:05Z", "level": "ERROR", "request": {"path": "/pay"}, "latency_ms": "120ms", "email": "alice@example.com"},
        {"ts": "2026-06-09T10:00:25Z", "level": "ERROR", "request": {"path": "/pay"}, "latency_ms": "1.5s", "email": "alice@example.com"},
        {"ts": "2026-06-09T10:01:10Z", "level": "ERROR", "request": {"path": "/order"}, "latency_ms": "300ms", "email": "bob@example.com"},
        {"ts": "2026-06-09T10:01:40Z", "level": "INFO", "request": {"path": "/health"}, "latency_ms": "10ms", "email": "ops@example.com"},
    ]
    log.write_text("\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")

    with override_scope([log], []), redact.override_enabled(True):
        # 1. top_values 按嵌套 JSON 路径 + level 过滤
        top = aggregate_logs(str(log), mode="top_values", field="request.path", level="ERROR")
        assert top.status == "ok"
        assert top.meta["extracted"] == 3 and top.meta["unique"] == 2
        assert "/pay" in top and "2 (66.7%)" in top and "api.jsonl:1" in top

        # 脱敏生效：聚合 email 时不应出现明文邮箱
        redacted_top = aggregate_logs(str(log), mode="top_values", field="email")
        assert "alice@example.com" not in redacted_top

        # 2. numeric_stats 混合单位 ms / s 自动统一为 ms，并支持 group_by
        stats = aggregate_logs(str(log), mode="numeric_stats", field="latency_ms", group_by="request.path")
        assert stats.status == "ok"
        assert "统一换算为 ms" in stats
        assert "max=1,500ms" in stats and "api.jsonl:2" in stats
        assert "/pay" in stats and "/order" in stats

        # 3. time_series 按分钟桶统计 ERROR
        series = aggregate_logs(str(log), mode="time_series", level="ERROR", bucket_seconds=60)
        assert series.status == "ok"
        assert series.meta["buckets"] == 2
        assert "2026-06-09 10:00" in series and "2026-06-09 10:01" in series


def test_aggregate_logs_logfmt_and_regex(tmp_path: Path) -> None:
    log = tmp_path / "gw.log"
    log.write_text(
        "2026-06-09 10:00:00 ERROR upstream=10.0.0.1 status=502 cost=420\n"
        "2026-06-09 10:00:01 ERROR upstream=10.0.0.1 status=502 cost=510\n"
        "2026-06-09 10:00:02 ERROR upstream=10.0.0.2 status=504 cost=3000\n",
        encoding="utf-8",
    )
    out = aggregate_logs(str(log), mode="top_values", field="status")
    assert out.status == "ok" and "502" in out and "504" in out

    rx = aggregate_logs(str(log), mode="numeric_stats", extract_regex=r"cost=(\d+)")
    assert rx.status == "ok" and "max=3,000" in rx and "gw.log:3" in rx


def test_decode_value_modes_and_redaction() -> None:
    # Windows CI 未安装 tzdata，单测统一使用固定偏移 +08:00（与 docs/options.md 约定一致）
    with override_timezone("+08:00"), redact.override_enabled(True):
        # Unix ms -> +08:00
        ts = decode_value("1764501900123")
        assert ts.status == "ok" and ts.meta["mode"] == "timestamp"
        assert "+08:00" in ts and "2025-11-30" in ts

        # ISO -> Unix
        iso = decode_value("2026-06-09T10:00:00Z", mode="timestamp")
        assert iso.status == "ok" and "18:00:00" in iso

        # JWT header + payload + exp annotation + redaction
        hdr = base64.urlsafe_b64encode(json.dumps({"alg": "HS256", "typ": "JWT"}).encode()).decode().rstrip("=")
        pay = base64.urlsafe_b64encode(
            json.dumps({"sub": "u1", "email": "secret@example.com", "exp": 1764501900}).encode()
        ).decode().rstrip("=")
        jwt_out = decode_value(f"{hdr}.{pay}.sig")
        assert jwt_out.status == "ok" and jwt_out.meta["mode"] == "jwt"
        assert "exp = 1764501900" in jwt_out
        assert "secret@example.com" not in jwt_out

        # gzip + base64
        gz_b64 = base64.b64encode(gzip.compress(b'{"ok": true, "msg": "hello"}')).decode()
        b64_out = decode_value(gz_b64)
        assert b64_out.status == "ok" and "Base64 + Gzip" in b64_out and '"hello"' in b64_out

        # URL + query params
        url_out = decode_value("https://example.com/api?msg=%E6%94%AF%E4%BB%98%E5%A4%B1%E8%B4%A5&code=500")
        assert url_out.status == "ok" and "支付失败" in url_out and "code = 500" in url_out

        # Unicode escape
        uni_out = decode_value(r"\u652f\u4ed8\u8d85\u65f6")
        assert uni_out.status == "ok" and "支付超时" in uni_out

        # Hex
        hex_out = decode_value("0x1f4", mode="hex")
        assert hex_out.status == "ok" and "500" in hex_out


def _git(cwd: Path, *args: str) -> str:
    return subprocess.check_output(
        ["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", *args],
        cwd=cwd,
        text=True,
    ).strip()


def test_diff_refs_stat_patch_and_security(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    _git(repo, "init")
    (repo / "app.py").write_text("def pay(order):\n    return order.get('id')\n", encoding="utf-8")
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "v1")
    _git(repo, "tag", "v1.0.0")

    (repo / "app.py").write_text("def pay(order):\n    return order['order_id']\n", encoding="utf-8")
    (repo / "config.env").write_text("API_KEY=sk-1234567890abcdefghijklmnop\n", encoding="utf-8")
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "v2")

    with override_scope([], [repo]), redact.override_enabled(True):
        stat_out = diff_refs(str(repo), "v1.0.0", "HEAD", stat_only=True)
        assert stat_out.status == "ok"
        assert stat_out.meta["files"] == 2
        assert stat_out.meta["commits"] == 1
        assert "app.py" in stat_out and "config.env" in stat_out

        patch_out = diff_refs(str(repo), "v1.0.0", "HEAD")
        assert patch_out.status == "ok"
        assert "order['order_id']" in patch_out
        assert "sk-1234567890abcdefghijklmnop" not in patch_out

        # 路径限定
        only_app = diff_refs(str(repo), "v1.0.0", "HEAD", path="app.py")
        assert only_app.meta["files"] == 1 and "config.env" not in only_app

        # 拒绝参数注入
        bad = diff_refs(str(repo), "--output=/tmp/x", "HEAD")
        assert bad.status == "error"

    # render_tools 展示参数与摘要
    assert _tool_parts("diff_refs", {"base": "v1.0.0", "head": "HEAD", "stat_only": True})
    assert _tool_parts("aggregate_logs", {"mode": "numeric_stats", "field": "latency_ms", "group_by": "path"})


def test_agent_registers_new_tools() -> None:
    model = _RecordingModel(script=[AIMessage(content="### 结论\n\nok")], calls=[])
    build_agent(model=model).invoke({"messages": [{"role": "user", "content": "hi"}]})
    tools = set(model.calls[0]["tools"])
    assert {"list_log_files", "aggregate_logs", "decode_value", "diff_refs", "search_logs"} <= tools
