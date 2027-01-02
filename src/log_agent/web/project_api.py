"""本人使用的项目管理与本地 Git 对比预览。"""

from __future__ import annotations

from collections.abc import Callable

from fastapi import APIRouter, Depends, FastAPI, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from ..impact import compare, revisions
from ..projects import ProjectMissing, project_store
from .workspace import CreateSessionRequest, validate_request


class ProjectInput(BaseModel):
    name: str
    code: list[str] = Field(default_factory=list)
    logs: list[str] = Field(default_factory=list)
    mcp: list[str] = Field(default_factory=list)
    log_skills: list[str] = Field(default_factory=list)


class RevisionRequest(BaseModel):
    path: str = Field(min_length=1)


class ComparisonRequest(RevisionRequest):
    base: str = "HEAD~1"
    head: str = "HEAD"
    merge_base: bool = False
    fetch_remote: bool = False


def register(app: FastAPI, *, require_owner: Callable, config, skill_sources: Callable) -> None:
    router = APIRouter(prefix="/api", dependencies=[Depends(require_owner)])
    read_only = config.agent_factory is None

    def writable() -> None:
        if read_only:
            raise HTTPException(403, "只读模式不能修改项目或拉取远程分支")

    @app.exception_handler(ProjectMissing)
    async def missing(request, exc):
        return JSONResponse({"detail": str(exc)}, status_code=404)

    @router.get("/projects")
    def projects():
        if not config.db_path.exists():
            return {"items": [], "read_only": read_only}
        with project_store(config.db_path) as store:
            return {"items": store.list(), "read_only": read_only}

    def save(body: ProjectInput, project_id: str | None):
        cwd = config.settings.cwd if config.settings is not None else None
        logs, code, checked = validate_request(
            CreateSessionRequest(**body.model_dump(exclude={"name"})), cwd=cwd,
            skill_sources=skill_sources(config), project_only=True,
        )
        with project_store(config.db_path) as store:
            try:
                return store.save(body.name, code, logs, checked.get("mcp", []), checked.get("log_skills", []),
                                  project_id=project_id)
            except ProjectMissing:
                raise
            except ValueError as exc:
                raise HTTPException(400, str(exc)) from exc

    @router.post("/projects", dependencies=[Depends(writable)])
    def create(body: ProjectInput):
        return save(body, None)

    @router.put("/projects/{project_id}", dependencies=[Depends(writable)])
    def update(project_id: str, body: ProjectInput):
        return save(body, project_id)

    @router.delete("/projects/{project_id}", dependencies=[Depends(writable)])
    def delete(project_id: str):
        with project_store(config.db_path) as store:
            store.delete(project_id)
        return {"ok": True}

    @router.post("/git/revisions")
    def refs(body: RevisionRequest):
        try:
            return revisions(body.path)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc

    @router.post("/git/compare")
    def preview(body: ComparisonRequest):
        try:
            if body.fetch_remote:
                writable()
            return compare(body.path, body.base, body.head, body.merge_base, fetch_remote=body.fetch_remote)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc

    app.include_router(router)
