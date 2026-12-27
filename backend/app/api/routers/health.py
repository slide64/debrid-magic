from fastapi import APIRouter

from app.providers.alldebrid import alldebrid
from app.providers.aria2 import aria2

router = APIRouter(prefix="/api", tags=["health"])


@router.get("/health")
async def health() -> dict:
    result = {"app": "ok", "version": "0.5.12"}
    try:
        result["alldebrid"] = "ok"
        user = await alldebrid.user()
        result["user"] = (user.get("user") or {}).get("username", "")
    except Exception as exc:
        result["alldebrid"] = str(exc)
    try:
        result["aria2"] = (await aria2.call("aria2.getVersion")).get("version", "ok")
    except Exception as exc:
        result["aria2"] = str(exc)
    return result
