from fastapi import APIRouter
from fastapi.responses import JSONResponse

from app.providers.alldebrid import alldebrid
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
