"""可复用的来源组合。会话复制选择结果，编辑或删除项目不会修改历史。"""

from __future__ import annotations

import json
import sqlite3
from contextlib import closing, contextmanager
from pathlib import Path
from uuid import uuid4

from .db import connect_db
from .repository_cache import guard_session_sources
from .sessions import default_db_path


class ProjectMissing(ValueError):
    pass


@contextmanager
def project_store(db: Path | None = None):
    path = (db or default_db_path()).expanduser().resolve()
    path.parent.mkdir(parents=True, exist_ok=True)
    with closing(connect_db(path)) as conn:
        conn.execute("""CREATE TABLE IF NOT EXISTS log_agent_projects (
            id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE,
            code TEXT NOT NULL, logs TEXT NOT NULL, mcp TEXT NOT NULL, log_skills TEXT NOT NULL
        )""")
        yield ProjectStore(conn)


class ProjectStore:
    def __init__(self, conn: sqlite3.Connection):
        self.conn = conn

    _select = "SELECT id, name, code, logs, mcp, log_skills FROM log_agent_projects"

    @staticmethod
    def _decode(row) -> dict:
        key, name, code, logs, mcp, skills = row
        return dict(id=key, name=name, code=json.loads(code), logs=json.loads(logs),
                    mcp=json.loads(mcp), log_skills=json.loads(skills))

    def list(self) -> list[dict]:
        return [self._decode(row) for row in self.conn.execute(self._select + " ORDER BY name")]

    def get(self, key: str, *, by_name: bool = False) -> dict:
        where = " WHERE name=?" if by_name else " WHERE id=?"
        row = self.conn.execute(self._select + where, (key.strip() if by_name else key,)).fetchone()
        if row is None:
            raise ProjectMissing("项目不存在或已删除，请重新选择。")
        return self._decode(row)

    def save(self, name: str, code: list[str], logs: list[str], mcp: list[str], log_skills: list[str],
             *, project_id: str | None = None) -> dict:
        name = name.strip()
        if not 1 <= len(name) <= 80 or not name.isprintable():
            raise ValueError("项目名称需为 1 到 80 个可显示字符。")
        if not (code or logs or mcp or log_skills):
            raise ValueError("请至少添加一种项目来源。")
        key = project_id or uuid4().hex
        values = [json.dumps(list(dict.fromkeys(group)), ensure_ascii=False) for group in (code, logs, mcp, log_skills)]
        try:
            with guard_session_sources(self.conn, code, logs), self.conn:
                if project_id is None:
                    self.conn.execute("INSERT INTO log_agent_projects VALUES (?, ?, ?, ?, ?, ?)", (key, name, *values))
                else:
                    changed = self.conn.execute(
                        "UPDATE log_agent_projects SET name=?, code=?, logs=?, mcp=?, log_skills=? WHERE id=?",
                        (name, *values, key))
                    if not changed.rowcount:
                        raise ProjectMissing("项目已删除。")
        except sqlite3.IntegrityError as exc:
            raise ValueError("项目名已存在，请换一个名称。") from exc
        return self.get(key)

    def delete(self, key: str) -> None:
        with self.conn:
            if not self.conn.execute("DELETE FROM log_agent_projects WHERE id=?", (key,)).rowcount:
                raise ProjectMissing("项目已删除。")
