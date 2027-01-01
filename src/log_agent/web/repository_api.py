"""仅本人可以管理远程源码快照。只读模式下仅允许查看本地清单。"""

from __future__ import annotations

import sqlite3
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import asdict
from pathlib import Path

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from .. import repositories, repository_cache
from . import runner


class RepositoryRequest(BaseModel):
    url: str


class SyncRequest(BaseModel):
    ref: str | None = None
    url: str | None = None


class CleanRequest(BaseModel):
    ids: list[str] = Field(min_length=1)
    old_only: bool = False
    force: bool = False


@contextmanager
def _errors() -> Iterator[None]:
    try:
        yield
    except (OSError, sqlite3.Error) as exc:
        raise HTTPException(400, "无法访问仓库缓存，请检查目录权限和文件占用情况") from exc


def register(app: FastAPI, *, require_owner: Callable, db_path: Path, read_only: bool) -> None:
    router = APIRouter(prefix="/api/repositories", dependencies=[Depends(require_owner)])

    # 保存会话来源时也可能遇到快照刚被其他进程清理的冲突。
    @app.exception_handler(repositories.RepositoryError)
    async def repository_error(request: Request, exc: repositories.RepositoryError):
        status = 409 if isinstance(exc, repository_cache.CacheConflict) else 400
        return JSONResponse({"detail": str(exc)}, status_code=status)

    def writable() -> None:
        if read_only:
            raise HTTPException(403, "只读模式不能管理远程仓库")

    @router.get("")
    def index():
        with _errors():
            items = repository_cache.list_snapshots(db_path, active_sessions=runner.active_session_names())
            return {"items": [asdict(item) for item in items], "read_only": read_only}

    @router.post("", dependencies=[Depends(writable)])
    def fetch_repository(body: RepositoryRequest):
        with _errors():
            result = repositories.import_repository(body.url)
            return {"path": str(result.path), "method": result.method}

    @router.post("/{snapshot_id}/branches", dependencies=[Depends(writable)])
    def branches(snapshot_id: str):
        with _errors():
            return {"branches": repositories.remote_branches(repository_cache.origin(snapshot_id))}

    @router.post("/{snapshot_id}/sync", dependencies=[Depends(writable)])
    def sync(snapshot_id: str, body: SyncRequest):
        with _errors():
            result = repository_cache.sync_snapshot(snapshot_id, body.ref, url=body.url)
            return {"path": str(result.path), "method": result.method}

    @router.post("/clean", dependencies=[Depends(writable)])
    def clean(body: CleanRequest):
        with _errors():
            size = repository_cache.clean_snapshots(
                body.ids,
                db_path,
                old_only=body.old_only,
                force=body.force,
                active_sessions=runner.active_session_names(),
            )
            return {"freed": size}

    app.include_router(router)
