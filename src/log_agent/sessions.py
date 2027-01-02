"""会话元数据：记录每个会话用了哪些日志/源码、问了几轮，支持列出与删除。

对话内容本身由 langgraph 的 SqliteSaver 存在同一个数据库文件里（按 thread_id 区分），
这里只加一张小表存"会话是什么"，不碰 checkpoint 表结构。
"""

from __future__ import annotations

import json
import sqlite3
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any

from .db import is_schema_ready, mark_schema_ready

_SCHEMA = """
CREATE TABLE IF NOT EXISTS log_agent_sessions (
    name TEXT PRIMARY KEY,
    logs TEXT NOT NULL DEFAULT '[]',
    code TEXT NOT NULL DEFAULT '[]',
    model TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    turns INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
)
"""


def default_db_path() -> Path:
    return Path.home() / ".log-agent" / "sessions.db"


@dataclass
class SessionInfo:
    name: str
    logs: list[str]
    code: list[str]
    model: str
    title: str
    turns: int
    total_tokens: int
    created_at: str
    updated_at: str
    settings: dict[str, Any] = field(default_factory=dict)


def _now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _search_field(raw: str | None) -> str:
    """Decode the first element of SQLite's multi-path JSON array using history() semantics."""
    return str(json.loads(raw)[0] or "") if raw is not None else ""


class SessionStore:
    def __init__(self, conn: sqlite3.Connection) -> None:
        self.conn = conn
        self.conn.create_function("unicode_casefold", 1, str.casefold, deterministic=True)
        self.conn.create_function("history_field", 1, _search_field, deterministic=True)
        if not is_schema_ready(self.conn, "sessions"):
            with self.conn:
                self.conn.execute(_SCHEMA)
                self.conn.execute(
                    "CREATE TABLE IF NOT EXISTS log_agent_session_settings "
                    "(name TEXT PRIMARY KEY, settings TEXT NOT NULL)"
                )
                self.conn.execute(
                    "CREATE TABLE IF NOT EXISTS log_agent_turns "
                    "(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, payload TEXT NOT NULL)"
                )
                self.conn.execute("CREATE INDEX IF NOT EXISTS log_agent_turns_name ON log_agent_turns(name, id)")
                self.conn.execute(
                    "CREATE TABLE IF NOT EXISTS log_agent_session_pins (name TEXT PRIMARY KEY, pinned_at TEXT NOT NULL)"
                )
                self.conn.execute(
                    "CREATE TABLE IF NOT EXISTS log_agent_feedback (name TEXT NOT NULL, turn_number INTEGER NOT NULL, "
                    "rating TEXT NOT NULL, comment TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, "
                    "PRIMARY KEY (name, turn_number))"
                )
                from .cases import ensure_schema

                ensure_schema(self.conn)
                columns = {r[1] for r in self.conn.execute("PRAGMA table_info(log_agent_turns)")}
                if "turn_number" not in columns:
                    self.conn.execute("ALTER TABLE log_agent_turns ADD COLUMN turn_number INTEGER")
                    # Older sessions may predate snapshots: keep those missing rounds as a gap.
                    for name, total in self.conn.execute("SELECT name, turns FROM log_agent_sessions").fetchall():
                        ids = self.conn.execute("SELECT id FROM log_agent_turns WHERE name = ? ORDER BY id", (name,)).fetchall()
                        for number, (row_id,) in enumerate(ids, max(0, total - len(ids)) + 1):
                            self.conn.execute("UPDATE log_agent_turns SET turn_number = ? WHERE id = ?", (number, row_id))
            mark_schema_ready(self.conn, "sessions")


    def get(self, name: str) -> SessionInfo | None:
        row = self.conn.execute(
            "SELECT name, logs, code, model, title, turns, total_tokens, created_at, updated_at "
            "FROM log_agent_sessions WHERE name = ?",
            (name,),
        ).fetchone()
        return self._with_settings(self._row(row)) if row else None

    def list(self) -> list[SessionInfo]:
        rows = self.conn.execute(
            "SELECT s.name, s.logs, s.code, s.model, s.title, s.turns, s.total_tokens, s.created_at, s.updated_at, "
            "st.settings FROM log_agent_sessions s "
            "LEFT JOIN log_agent_session_settings st ON st.name = s.name ORDER BY s.updated_at DESC"
        ).fetchall()
        result = []
        for *row, settings in rows:
            info = self._row(tuple(row))
            if settings:
                info.settings = json.loads(settings)
            result.append(info)
        return result

    def _with_settings(self, info: SessionInfo) -> SessionInfo:
        row = self.conn.execute("SELECT settings FROM log_agent_session_settings WHERE name = ?", (info.name,)).fetchone()
        if row:
            info.settings = json.loads(row[0])
        return info

    def latest(self) -> SessionInfo | None:
        sessions = self.list()
        return sessions[0] if sessions else None

    def reserve(self, name: str) -> None:
        """Atomically claim a new name; uniqueness conflicts belong to the caller."""
        with self.conn:
            self.conn.execute(
                "INSERT INTO log_agent_sessions (name, created_at, updated_at) VALUES (?, ?, ?)",
                (name, _now(), _now()),
            )

    def release(self, name: str) -> None:
        """Release an unused reservation, without deleting registered sessions."""
        with self.conn:
            self.conn.execute(
                "DELETE FROM log_agent_sessions WHERE name = ? AND turns = 0 "
                "AND logs = '[]' AND code = '[]' AND model = '' "
                "AND NOT EXISTS (SELECT 1 FROM log_agent_session_settings WHERE name = ?)",
                (name, name),
            )

    def touch(self, name: str, logs: list[str], code: list[str], model: str, settings: dict | None = None,
              *, reserved: bool = False) -> None:
        """登记会话（首次）或更新它当前使用的日志/源码/模型。"""
        from .repository_cache import guard_session_sources

        now = _now()
        with guard_session_sources(self.conn, code, logs), self.conn:
            if reserved:
                updated = self.conn.execute(
                    "UPDATE log_agent_sessions SET logs = ?, code = ?, model = ?, updated_at = ? WHERE name = ?",
                    (json.dumps(logs, ensure_ascii=False), json.dumps(code, ensure_ascii=False), model, now, name),
                )
                if not updated.rowcount:
                    raise sqlite3.IntegrityError(f"Session reservation no longer exists: {name}")
            else:
                self.conn.execute(
                    "INSERT INTO log_agent_sessions (name, logs, code, model, created_at, updated_at) "
                    "VALUES (?, ?, ?, ?, ?, ?) "
                    "ON CONFLICT(name) DO UPDATE SET logs = excluded.logs, code = excluded.code, "
                    "model = excluded.model, updated_at = excluded.updated_at",
                    (name, json.dumps(logs, ensure_ascii=False), json.dumps(code, ensure_ascii=False), model, now, now),
                )
            if settings is not None:
                previous = self.get(name)
                if previous and "origin" in previous.settings:
                    settings = {**settings, "origin": previous.settings["origin"]}
                self.conn.execute(
                    "INSERT INTO log_agent_session_settings (name, settings) VALUES (?, ?) "
                    "ON CONFLICT(name) DO UPDATE SET settings = excluded.settings",
                    (name, json.dumps(settings, ensure_ascii=False)),
                )

    def record_turn(self, name: str, question: str, tokens: int, payload: dict | None = None) -> None:
        with self.conn:
            self.conn.execute(
                "UPDATE log_agent_sessions SET turns = turns + 1, total_tokens = total_tokens + ?, "
                "title = CASE WHEN title = '' THEN ? ELSE title END, updated_at = ? WHERE name = ?",
                (tokens, question[:80], _now(), name),
            )
            if payload is not None:
                self.conn.execute(
                    "INSERT INTO log_agent_turns (name, payload, turn_number) "
                    "SELECT name, ?, turns FROM log_agent_sessions WHERE name = ?",
                    (json.dumps(payload, ensure_ascii=False), name),
                )
        if payload is not None:
            self._index_case(name, payload)

    def _index_case(self, name: str, payload: dict) -> None:
        """登记历史案例（见 cases.py）；失败不影响本轮保存。"""
        from .cases import index_turn

        row = self.conn.execute("SELECT turns FROM log_agent_sessions WHERE name = ?", (name,)).fetchone()
        if not row:
            return
        try:
            with self.conn:
                index_turn(self.conn, name, int(row[0]), payload)
        except Exception:  # noqa: BLE001
            pass

    # ---- 回答反馈 ---------------------------------------------------------

    FEEDBACK_RATINGS = ("up", "down", "wrong")

    def set_feedback(self, name: str, number: int, rating: str, comment: str = "") -> bool:
        if rating not in self.FEEDBACK_RATINGS:
            raise ValueError(f"未知的反馈类型：{rating}")
        if self.turn(name, number) is None:
            return False
        with self.conn:
            self.conn.execute(
                "INSERT INTO log_agent_feedback (name, turn_number, rating, comment, created_at) VALUES (?, ?, ?, ?, ?) "
                "ON CONFLICT(name, turn_number) DO UPDATE SET rating = excluded.rating, comment = excluded.comment, "
                "created_at = excluded.created_at",
                (name, number, rating, comment.strip()[:2000], _now()),
            )
        return True

    def clear_feedback(self, name: str, number: int) -> None:
        with self.conn:
            self.conn.execute("DELETE FROM log_agent_feedback WHERE name = ? AND turn_number = ?", (name, number))

    def feedback(self, name: str) -> dict[int, dict[str, str]]:
        rows = self.conn.execute(
            "SELECT turn_number, rating, comment, created_at FROM log_agent_feedback WHERE name = ?", (name,),
        )
        return {int(n): {"rating": r, "comment": c, "created_at": t} for n, r, c, t in rows}

    def feedback_summary(self) -> list[dict[str, Any]]:
        """全部反馈（新的在前），带上该轮的问题与结论，供导出评测案例和统计。"""
        rows = self.conn.execute(
            "SELECT f.name, f.turn_number, f.rating, f.comment, f.created_at, "
            "json_extract(t.payload, '$.question'), json_extract(t.payload, '$.summary'), "
            "json_extract(t.payload, '$.model') FROM log_agent_feedback f "
            "JOIN log_agent_turns t ON t.name = f.name AND t.turn_number = f.turn_number "
            "WHERE json_valid(t.payload) ORDER BY f.created_at DESC"
        )
        keys = ("session", "turn", "rating", "comment", "created_at", "question", "summary", "model")
        return [dict(zip(keys, row, strict=True)) for row in rows]

    def session_costs(self) -> dict[str, float]:
        """每个会话已记录的费用合计（美元）；没有任何一轮能计价的会话不出现。"""
        rows = self.conn.execute(
            "SELECT name, SUM(json_extract(payload, '$.cost.usd')) FROM log_agent_turns "
            "WHERE json_valid(payload) AND json_type(payload, '$.cost.usd') IN ('real', 'integer') GROUP BY name"
        )
        return {name: round(float(total), 6) for name, total in rows if total is not None}

    def history(self, name: str, search: str = "") -> list[tuple[int, dict]]:
        rows = self.conn.execute(
            "SELECT turn_number, payload FROM log_agent_turns WHERE name = ? ORDER BY turn_number", (name,),
        )
        result = []
        for number, raw in rows:
            payload = json.loads(raw)
            haystack = " ".join(str(payload.get(k) or "") for k in ("question", "summary", "report"))
            if not search or search.casefold() in haystack.casefold():
                result.append((number, payload))
        return result

    def turn(self, name: str, number: int) -> dict | None:
        row = self.conn.execute(
            "SELECT payload FROM log_agent_turns WHERE name = ? AND turn_number = ?", (name, number),
        ).fetchone()
        return json.loads(row[0]) if row else None

    def search(self, keyword: str) -> list[SessionInfo]:
        needle = keyword.casefold()
        # SQLite lower()/LIKE only fold ASCII. Keep Python's Unicode casefold semantics,
        # but extract and match inside SQLite and return names, never report payloads.
        # CASE guarantees malformed JSON never reaches extraction (unlike relying on
        # WHERE predicate evaluation order). Only individual search fields cross into Python.
        # Multi-path json_extract returns JSON text even for scalars, preserving booleans,
        # large integers and number spellings without SQLite SQL-value coercion. Repeating
        # the path keeps both entries local to this field and works before SQLite 3.38.
        fields = " || ' ' || ".join(
            f"CASE WHEN json_type(payload, '$.{key}') = 'text' "
            f"THEN json_extract(payload, '$.{key}') "
            f"ELSE history_field(json_extract(payload, '$.{key}', '$.{key}')) END"
            for key in ("question", "summary", "report")
        )
        matched = {row[0] for row in self.conn.execute(
            "SELECT DISTINCT name FROM log_agent_turns WHERE CASE WHEN json_valid(payload) THEN "
            f"instr(unicode_casefold({fields}), ?) > 0 ELSE 0 END", (needle,),
        )}
        return [item for item in self.list()
                if needle in " ".join([item.name, item.title, *item.logs, *item.code]).casefold()
                or item.name in matched]

    def last_turn(self, name: str) -> dict | None:
        row = self.conn.execute(
            "SELECT payload FROM log_agent_turns WHERE name = ? ORDER BY id DESC LIMIT 1", (name,),
        ).fetchone()
        return json.loads(row[0]) if row else None

    _BRIEF_PATHS = ("question", "generated_at", "status", "summary", "schema_version",
                    "analysis.assessment", "analysis.confidence", "evidence_check.status")

    def last_turn_briefs(self) -> dict[str, dict[str, Any]]:
        """Every session's latest-turn sidebar fields in one query, without loading report bodies.

        Multi-path json_extract returns a JSON array, so value types survive the round trip.
        """
        paths = ", ".join(f"'$.{p}'" for p in self._BRIEF_PATHS)
        rows = self.conn.execute(
            f"""
            SELECT t.name, json_extract(t.payload, {paths}),
                   CASE WHEN json_type(t.payload, '$.analysis.issues') = 'array'
                        THEN json_array_length(t.payload, '$.analysis.issues') ELSE 0 END
              FROM log_agent_turns t
              JOIN (SELECT MAX(id) AS id FROM log_agent_turns GROUP BY name) latest ON latest.id = t.id
             WHERE json_valid(t.payload) AND json_type(t.payload) = 'object'
            """
        )
        result: dict[str, dict[str, Any]] = {}
        for name, raw, issues in rows:
            values = dict(zip(self._BRIEF_PATHS, json.loads(raw), strict=True))
            result[name] = {
                "question": values["question"] or "",
                "generated_at": values["generated_at"],
                "status": values["status"],
                "summary": values["summary"],
                "assessment": values["analysis.assessment"] if values["schema_version"] else None,
                "confidence": values["analysis.confidence"],
                "evidence_status": values["evidence_check.status"],
                "issues": int(issues or 0),
            }
        return result

    def turn_briefs(self, name: str) -> list[dict[str, Any]]:
        """Single session's turn summaries and attachment metadata without decoding full report/trace JSON."""
        paths = ", ".join(f"'$.{p}'" for p in self._BRIEF_PATHS)
        rows = self.conn.execute(
            f"""
            SELECT turn_number, json_extract(payload, {paths}),
                   CASE WHEN json_type(payload, '$.analysis.issues') = 'array'
                        THEN json_array_length(payload, '$.analysis.issues') ELSE 0 END,
                   CASE WHEN json_type(payload, '$.attachments') = 'array'
                        THEN json_extract(payload, '$.attachments') ELSE '[]' END
              FROM log_agent_turns
             WHERE name = ? AND turn_number IS NOT NULL AND json_valid(payload) AND json_type(payload) = 'object'
             ORDER BY turn_number
            """,
            (name,),
        )
        result: list[dict[str, Any]] = []
        for number, raw, issues, attachments in rows:
            values = dict(zip(self._BRIEF_PATHS, json.loads(raw), strict=True))
            result.append({
                "turn": number,
                "question": values["question"] or "",
                "generated_at": values["generated_at"],
                "status": values["status"],
                "summary": values["summary"],
                "assessment": values["analysis.assessment"] if values["schema_version"] else None,
                "confidence": values["analysis.confidence"],
                "evidence_status": values["evidence_check.status"],
                "issues": int(issues or 0),
                "attachments": json.loads(attachments) if attachments else [],
            })
        return result

    def trace_summaries(self, limit: int = 200, name: str | None = None) -> list[dict[str, Any]]:
        """最近保存的轮次概况（新的在前），供 Web trace 列表使用。

        只用 SQLite 的 json_extract 取需要的标量和每个工具的 名称 / 耗时 / 状态，
        不把报告正文、分析结果、工具参数读进 Python。
        """
        where = "AND t.name = ?" if name else ""
        params = [name] if name else []
        rows = self.conn.execute(
            f"""
            SELECT t.name, COALESCE(s.title, ''), t.turn_number,
                   json_extract(t.payload, '$.question'), json_extract(t.payload, '$.model'),
                   json_extract(t.payload, '$.status'), json_extract(t.payload, '$.error'),
                   json_extract(t.payload, '$.generated_at'), json_extract(t.payload, '$.elapsed_seconds'),
                   json_extract(t.payload, '$.usage.input'), json_extract(t.payload, '$.usage.output'),
                   json_extract(t.payload, '$.usage.total'), json_extract(t.payload, '$.budget_hit'),
                   json_extract(t.payload, '$.provenance'),
                   json_extract(t.payload, '$.usage.cache_read'), json_extract(t.payload, '$.cost.usd'),
                   CASE WHEN json_type(t.payload, '$.llm_calls') = 'array'
                        THEN json_array_length(t.payload, '$.llm_calls') END,
                   (SELECT json_group_array(json_array(
                               json_extract(value, '$.name'), json_extract(value, '$.seconds'),
                               json_extract(value, '$.failed'), json_extract(value, '$.incomplete')))
                      FROM json_each(t.payload, '$.tool_calls') WHERE json_type(value) = 'object')
              FROM log_agent_turns t JOIN log_agent_sessions s ON s.name = t.name
             WHERE t.turn_number IS NOT NULL AND json_valid(t.payload) AND json_type(t.payload) = 'object' {where}
             ORDER BY t.id DESC LIMIT ?
            """,
            (*params, limit),
        )
        keys = ("session", "title", "turn", "question", "model", "status", "error", "generated_at",
                "elapsed_seconds", "input", "output", "total", "budget_hit", "provenance", "cache_read", "cost_usd",
                "llm_calls", "tools")
        result = []
        for row in rows:
            item = dict(zip(keys, row, strict=True))
            item["tools"] = json.loads(item["tools"] or "[]")
            result.append(item)
        return result

    def rename(self, name: str, title: str) -> bool:
        with self.conn:
            cur = self.conn.execute("UPDATE log_agent_sessions SET title = ? WHERE name = ?", (title, name))
        return cur.rowcount > 0

    def set_pinned(self, name: str, pinned: bool) -> None:
        with self.conn:
            if pinned:
                self.conn.execute(
                    "INSERT OR IGNORE INTO log_agent_session_pins (name, pinned_at) VALUES (?, ?)", (name, _now()),
                )
            else:
                self.conn.execute("DELETE FROM log_agent_session_pins WHERE name = ?", (name,))

    def pinned_names(self) -> set[str]:
        return {row[0] for row in self.conn.execute("SELECT name FROM log_agent_session_pins")}

    def delete(self, name: str) -> bool:
        with self.conn:
            cur = self.conn.execute("DELETE FROM log_agent_sessions WHERE name = ?", (name,))
            deleted = cur.rowcount > 0
            for table in ("log_agent_session_settings", "log_agent_turns", "log_agent_session_pins",
                          "log_agent_feedback", "log_agent_cases"):
                self.conn.execute(f"DELETE FROM {table} WHERE name = ?", (name,))
            # Web 分享链接随会话一起失效；从没开过 serve 的库里没有这张表
            try:
                self.conn.execute("DELETE FROM log_agent_shares WHERE name = ?", (name,))
            except sqlite3.OperationalError:
                pass
            # 同时清掉 langgraph 存的对话内容；表不存在（从未对话过）时忽略
            for table in ("checkpoints", "writes"):
                try:
                    cur = self.conn.execute(f"DELETE FROM {table} WHERE thread_id = ?", (name,))  # noqa: S608
                    deleted = deleted or cur.rowcount > 0
                except sqlite3.OperationalError:
                    pass
        return deleted

    @staticmethod
    def _row(row: tuple) -> SessionInfo:
        name, logs, code, model, title, turns, tokens, created, updated = row
        return SessionInfo(
            name=name,
            logs=json.loads(logs or "[]"),
            code=json.loads(code or "[]"),
            model=model,
            title=title,
            turns=int(turns),
            total_tokens=int(tokens),
            created_at=created,
            updated_at=updated,
        )


def describe_source_change(old: SessionInfo, logs: list[str], code: list[str]) -> str:
    """续会话时如果日志/源码变了，生成一段说明发给模型，避免它继续引用旧路径。"""
    lines: list[str] = []
    if old.logs != logs:
        lines.append("注意：本次续会话使用的日志文件与之前不同，请以下列路径为准：")
        lines.extend(f"  - {p}" for p in logs)
    if old.code != code:
        if code:
            lines.append("源码目录已更新为：")
            lines.extend(f"  - {p}" for p in code)
        else:
            lines.append("本次未提供源码目录。")
    return "\n".join(lines)
