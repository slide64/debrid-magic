from fastapi import APIRouter
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from app.providers.alldebrid import alldebrid

router = APIRouter(prefix="/api/links", tags=["links"])


@router.get("")
async def list_links() -> JSONResponse:
    try:
        links = await alldebrid.user_links()
    except Exception as exc:
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=502)
    items = {}
    for link in links:
        url = str(link.get("link") or "").strip()
        if not url:
            continue
        if url not in items:
            items[url] = {**link, "link": url, "sources": ["saved"]}
        else:
            existing = items[url]
            if not existing.get("filename") and link.get("filename"):
                existing["filename"] = link["filename"]
            if not existing.get("size") and link.get("size"):
                existing["size"] = link["size"]
            existing["date"] = max(existing.get("date") or 0, link.get("date") or 0)
    return JSONResponse({
        "ok": True, "links": sorted(items.values(), key=lambda item: int(item.get("date") or 0), reverse=True),
        "warnings": [],
    })


class DeleteLinksRequest(BaseModel):
    links: list[str] = Field(min_length=1, max_length=100)


@router.post("/delete-batch")
async def delete_links(request: DeleteLinksRequest) -> JSONResponse:
    try:
        urls = list(dict.fromkeys(url.strip() for url in request.links))
        if not urls or any(not url or len(url) > 16384 for url in urls):
            raise ValueError("Sélection de liens invalide.")
        # Only the selected saved links are removed.
        await alldebrid.delete_saved_links(urls)
        return JSONResponse({"ok": True, "deleted": urls})
    except Exception as exc:
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
