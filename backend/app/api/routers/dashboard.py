from __future__ import annotations

import asyncio

from fastapi import APIRouter
from fastapi.responses import JSONResponse

from app.providers.alldebrid import alldebrid
from app.providers.aria2 import aria2

router = APIRouter(prefix="/api/dashboard", tags=["dashboard"])


def _size(value: int | str | None) -> str:
    try:
        size = float(value or 0)
    except (TypeError, ValueError):
        return "—"
    units = ["o", "Ko", "Mo", "Go", "To"]
    for unit in units:
        if size < 1024 or unit == units[-1]:
            return f"{int(size)} o" if unit == "o" else f"{size:.1f} {unit}"
        size /= 1024
    return "—"


@router.get("")
async def dashboard() -> JSONResponse:
    try:
        magnets, downloads = await asyncio.gather(alldebrid.magnets(), aria2.downloads())

        ready = sum(1 for item in magnets if int(item.get("statusCode") or 0) == 4)
        active = sum(1 for item in downloads if item.get("status") in {"active", "waiting", "paused"})
        speed = sum(int(item.get("downloadSpeed") or 0) for item in downloads if item.get("status") == "active")
        total_size = sum(int(item.get("size") or 0) for item in magnets)

        return JSONResponse({
            "ok": True,
            "magnets": len(magnets),
            "ready": ready,
            "active_downloads": active,
            "download_speed": _size(speed) + "/s",
            "magnet_size": _size(total_size),
        })
    except Exception as exc:
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=500)
