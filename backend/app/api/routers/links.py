import asyncio
from typing import Literal

from fastapi import APIRouter
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from app.providers.alldebrid import alldebrid

router = APIRouter(prefix="/api/links", tags=["links"])


@router.get("")
async def list_links() -> JSONResponse:
    results = await asyncio.gather(
        alldebrid.user_links(), alldebrid.user_links(history=True), return_exceptions=True
    )
    items = {}
    warnings = []
    for source, result in zip(("saved", "history"), results):
        if isinstance(result, Exception):
            label = "Liens sauvegardés" if source == "saved" else "Historique"
            warnings.append(f"{label} : {result}")
            continue
        for link in result:
            url = str(link.get("link") or "").strip()
            if not url:
                continue
            if url not in items:
                items[url] = {**link, "link": url, "sources": [source]}
            else:
                existing = items[url]
                if source not in existing["sources"]:
                    existing["sources"].append(source)
                if not existing.get("filename") and link.get("filename"):
                    existing["filename"] = link["filename"]
                if not existing.get("size") and link.get("size"):
                    existing["size"] = link["size"]
                existing["date"] = max(existing.get("date") or 0, link.get("date") or 0)
    if len(warnings) == 2:
        return JSONResponse({"ok": False, "error": " · ".join(warnings)}, status_code=502)
    return JSONResponse({
        "ok": True, "links": sorted(items.values(), key=lambda item: int(item.get("date") or 0), reverse=True),
        "warnings": warnings,
    })


class DeleteLinksRequest(BaseModel):
    links: list[str] = Field(min_length=1, max_length=100)


class PurgeHistoryRequest(BaseModel):
    confirm_all: Literal[True]


@router.post("/delete-batch")
async def delete_links(request: DeleteLinksRequest) -> JSONResponse:
    try:
        urls = list(dict.fromkeys(url.strip() for url in request.links))
        if not urls or any(not url or len(url) > 16384 for url in urls):
            raise ValueError("Sélection de liens invalide.")
        # Saved links only. Removing individual history entries is not
        # available from AllDebrid's documented API.
        await alldebrid.delete_saved_links(urls)
        return JSONResponse({"ok": True, "deleted": urls})
    except Exception as exc:
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)


@router.post("/history/purge")
async def purge_history(request: PurgeHistoryRequest) -> JSONResponse:
    try:
        await alldebrid.purge_history()
        return JSONResponse({"ok": True})
    except Exception as exc:
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
