import asyncio

from fastapi import APIRouter
from pydantic import BaseModel, Field
from fastapi.responses import JSONResponse

from app.providers.aria2 import aria2
from app.services.locations import location_lock
from app.services.downloads import change_job, enqueue_batch, list_queue, queue_event

router = APIRouter(prefix="/api/downloads", tags=["downloads"])


class DownloadItem(BaseModel):
    source_link: str
    filename: str = ""
    relative_dir: str = ""


class DownloadRequest(DownloadItem):
    destination: str = ""


class BatchRequest(BaseModel):
    destination: str = ""
    items: list[DownloadItem] = Field(default_factory=list, max_length=10000)
    torrents: list[str] = Field(default_factory=list, max_length=1000)


@router.get("")
async def list_downloads() -> JSONResponse:
    queue = await asyncio.to_thread(list_queue)
    try:
        downloads = await aria2.downloads()
        return JSONResponse({"ok": True, "downloads": downloads, "queue": queue})
    except Exception as exc:
        return JSONResponse({"ok": True, "downloads": [], "queue": queue, "warning": str(exc)})


@router.post("/batch")
async def add_batch(request: BatchRequest) -> JSONResponse:
    try:
        async with location_lock:
            count = await asyncio.to_thread(enqueue_batch, request.destination, [item.model_dump() for item in request.items], request.torrents)
        queue_event.set()
        return JSONResponse({"ok": True, "queued": count}, status_code=202)
    except Exception as exc:
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)


@router.post("")
async def add_download(request: DownloadRequest) -> JSONResponse:
    return await add_batch(BatchRequest(destination=request.destination, items=[DownloadItem(**request.model_dump())]))


@router.post("/queue/{job_id}/{action}")
async def queue_action(job_id: int, action: str) -> JSONResponse:
    try:
        async with location_lock:
            await asyncio.to_thread(change_job, job_id, action)
        queue_event.set()
        return JSONResponse({"ok": True})
    except Exception as exc:
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)


@router.post("/{gid}/{action}")
async def download_action(gid: str, action: str) -> JSONResponse:
    actions = {"pause": aria2.pause, "resume": aria2.resume, "remove": aria2.remove, "purge": aria2.remove_result}
    handler = actions.get(action)
    if handler is None:
        return JSONResponse({"ok": False, "error": "Action inconnue"}, status_code=404)
    try:
        await handler(gid)
        return JSONResponse({"ok": True})
    except Exception as exc:
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
