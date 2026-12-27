import asyncio

from fastapi import APIRouter
from fastapi.responses import JSONResponse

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
