"""把上传的请求体流式写入临时文件，用完即删。"""

from __future__ import annotations

import tempfile
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import HTTPException, Request

from ..archives import MAX_UPLOAD_BYTES


@asynccontextmanager
async def received_file(request: Request, staging: Path) -> AsyncIterator[Path]:
    staging.mkdir(parents=True, exist_ok=True)
    temp_path: Path | None = None
    received = 0
    try:
        with tempfile.NamedTemporaryFile(dir=staging, prefix="upload-", delete=False) as tmp:
            temp_path = Path(tmp.name)
            async for chunk in request.stream():
                received += len(chunk)
                if received > MAX_UPLOAD_BYTES:
                    raise HTTPException(413, f"上传文件超过大小上限（{MAX_UPLOAD_BYTES // (1024 * 1024)} MB）")
                tmp.write(chunk)
        yield temp_path
    finally:
        if temp_path is not None:
            temp_path.unlink(missing_ok=True)
