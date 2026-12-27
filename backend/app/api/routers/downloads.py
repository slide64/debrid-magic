from fastapi import APIRouter, BackgroundTasks
from pydantic import BaseModel, Field
from fastapi.responses import JSONResponse

from app.providers.aria2 import aria2
from app.services.downloads import queue_download

router = APIRouter(prefix="/api/downloads", tags=["downloads"])


class DownloadRequest(BaseModel):
    source_link: str
    filename: str
    destination: str = Field(default="")


@router.get("")
async def list_downloads() -> JSONResponse:
    try:
        return JSONResponse({"ok": True, "downloads": await aria2.downloads()})
    except Exception as exc:
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=500)


async def _background_download(request: DownloadRequest) -> None:
    try:
        await queue_download(request.source_link, request.filename, request.destination)
    except Exception as exc:
        print(f"[DOWNLOAD ERROR] {request.filename}: {exc}", flush=True)


@router.post("")
async def add_download(request: DownloadRequest, tasks: BackgroundTasks) -> JSONResponse:
    tasks.add_task(_background_download, request)
    return JSONResponse({"ok": True, "queued": True})


@router.post("/{gid}/{action}")
async def download_action(gid: str, action: str) -> JSONResponse:
    actions = {
        "pause": aria2.pause,
        "resume": aria2.resume,
        "remove": aria2.remove,
        "purge": aria2.remove_result,
    }
    handler = actions.get(action)
    if handler is None:
        return JSONResponse({"ok": False, "error": "Action inconnue"}, status_code=404)
    try:
        await handler(gid)
        return JSONResponse({"ok": True})
    except Exception as exc:
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
