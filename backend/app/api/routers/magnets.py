import asyncio

from fastapi import APIRouter
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from app.db.database import connect
from app.services.locations import location_lock

from app.providers.alldebrid import alldebrid, AllDebridUnavailable
from app.services.files import flatten

router = APIRouter(prefix="/api/magnets", tags=["magnets"])


@router.get("")
async def list_magnets(fresh: bool = False) -> JSONResponse:
    try:
        magnets = await alldebrid.magnets(fresh=fresh)
        return JSONResponse({"ok": True, "magnets": magnets})
    except Exception as exc:
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)


@router.get("/{magnet_id}/files")
async def magnet_files(magnet_id: str) -> JSONResponse:
    try:
        files = flatten(await alldebrid.magnet_files(magnet_id))
        return JSONResponse({"ok": True, "files": files})
    except Exception as exc:
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)


class DeleteMagnetsRequest(BaseModel):
    ids: list[str] = Field(min_length=1, max_length=20)


def pending_sources():
    # Keep URLs private: only compare them server-side, never return them.
    with connect() as db:
        return [(row["kind"], row["source_link"]) for row in db.execute(
            "SELECT kind,source_link FROM download_queue WHERE state IN ('pending','processing')"
        )]


@router.post("/delete-batch")
async def delete_magnets(request: DeleteMagnetsRequest) -> JSONResponse:
    ids = list(dict.fromkeys(request.ids))
    if any(not value.isascii() or not value.isdecimal() or len(value) > 40 for value in ids):
        return JSONResponse({"ok": False, "error": "Identifiant de torrent invalide."}, status_code=400)
    deleted, failed, interrupted = [], [], False
    try:
        # Protect queued torrent IDs and links while serializing with enqueue.
        async with location_lock:
            pending = await asyncio.to_thread(pending_sources)
            queued_torrents = {source for kind, source in pending if kind == "torrent"}
            queued_links = {source for kind, source in pending if kind == "file"}
            current = {}
            if queued_links:
                current = {str(item.get("id")): item for item in await alldebrid.magnets(fresh=True)}
            for index, mid in enumerate(ids):
                try:
                    if mid in queued_torrents:
                        raise ValueError("Ce torrent est en préparation dans Téléchargements.")
                    if queued_links and int(current.get(mid, {}).get("statusCode") or 0) == 4:
                        files = flatten(await alldebrid.magnet_files(mid))
                        if any(file["source_link"] in queued_links for file in files):
                            raise ValueError("Des fichiers de ce torrent sont en préparation dans Téléchargements.")
                    await alldebrid.delete_magnet(mid)
                    deleted.append(mid)
                except AllDebridUnavailable as exc:
                    failed.extend({"id": remaining, "error": str(exc)} for remaining in ids[index:])
                    interrupted = True
                    break
                except Exception as exc:
                    failed.append({"id": mid, "error": str(exc)})
        return JSONResponse({"ok": True, "deleted": deleted, "failed": failed, "interrupted": interrupted})
    except Exception as exc:
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
