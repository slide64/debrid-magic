"""Downloads streamed to the browser, without aria2 or server-side files."""
from __future__ import annotations

import asyncio
import ipaddress
import secrets
import socket
import time
from pathlib import PurePosixPath
from urllib.parse import quote, urlsplit

import httpx
from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, StreamingResponse

from app.api.routers.downloads import BatchRequest
from app.core.errors import AppError
from app.providers.alldebrid import alldebrid
from app.services.downloads import validate_link
from app.services.files import flatten, safe_name

router = APIRouter(prefix="/api/browser-downloads", tags=["browser-downloads"])
tickets: dict[str, tuple[float, dict]] = {}
TTL = 7200
MAX_FILES = 10000


@router.post("")
async def manifest(request: BatchRequest):
    try:
        items = [item.model_dump() for item in request.items]
        for id in dict.fromkeys(request.torrents):
            if not id.isdecimal():
                raise AppError("Identifiant de torrent invalide.")
            for f in flatten(await alldebrid.magnet_files(id)):
                items.append({"source_link": f["source_link"], "filename": f["name"], "relative_dir": f["relative_dir"]})
                if len(items) > MAX_FILES:
                    raise AppError("Sélection trop volumineuse. Sélectionne moins de fichiers.")
        unique = {}
        for item in items:
            link = validate_link(item["source_link"])
            name = safe_name(item["filename"]) if item["filename"] else ""
            unique[(link, name, item["relative_dir"])] = {"source_link": link, "filename": name, "relative_dir": item["relative_dir"]}
        if not unique:
            raise AppError("Aucun fichier disponible.")
        now = time.monotonic()
        for token, (expires, _) in list(tickets.items()):
            if expires <= now:
                tickets.pop(token, None)
        if len(tickets) + len(unique) > 2 * MAX_FILES:
            raise AppError("Trop de liens navigateur encore actifs. Réessaie plus tard.")
        entries = []
        for item in unique.values():
            token = secrets.token_urlsafe(24)
            tickets[token] = (now + TTL, item)
            name = item["filename"] or "Fichier débridé"
            entries.append({"name": name, "path": item["relative_dir"], "url": "/api/browser-downloads/" + token})
        return {"ok": True, "files": entries}
    except Exception as exc:
        return JSONResponse({"ok": False, "error": str(exc) if isinstance(exc, AppError) else "Préparation des liens navigateur impossible."}, status_code=400)


async def public_url(url):
    url = validate_link(url)
    parts = urlsplit(url)
    if parts.username or parts.password:
        raise AppError("Adresse distante invalide.")
    # Do not proxy requests to private/loopback/metadata IPs, including redirects.
    addresses = await asyncio.to_thread(socket.getaddrinfo, parts.hostname, parts.port or (443 if parts.scheme == "https" else 80), 0, socket.SOCK_STREAM)
    if not addresses or any(not ipaddress.ip_address(a[4][0]).is_global for a in addresses):
        raise AppError("Adresse de téléchargement non publique.")
    return url


async def open_remote(client, url, headers):
    for _ in range(6):
        url = await public_url(url)
        response = await client.send(client.build_request("GET", url, headers=headers), stream=True)
        if response.status_code in {301, 302, 303, 307, 308} and response.headers.get("location"):
            url = str(response.url.join(response.headers["location"]))
            await response.aclose()
            continue
        return response
    raise AppError("Trop de redirections du serveur distant.")


@router.get("/{token}")
async def download(token: str, request: Request):
    ticket = tickets.get(token)
    if not ticket or ticket[0] <= time.monotonic():
        return JSONResponse({"ok": False, "error": "Lien expiré. Prépare de nouveau le téléchargement."}, status_code=404)
    item = ticket[1]
    client = None
    response = None
    try:
        unlocked = await alldebrid.unlock(item["source_link"])
        url = unlocked["link"]
        filename = safe_name(item["filename"] or unlocked.get("filename") or PurePosixPath(urlsplit(url).path).name)
        client = httpx.AsyncClient(timeout=httpx.Timeout(90, connect=10), trust_env=False, follow_redirects=False)
        headers = {"Accept-Encoding": "identity"}
        if request.headers.get("range"):
            headers["Range"] = request.headers["range"]
        response = await open_remote(client, url, headers)
        if response.status_code not in {200, 206, 416}:
            raise AppError("Le serveur de téléchargement a refusé la connexion.")
        outgoing = {name: response.headers[name] for name in ("content-length", "content-range", "accept-ranges", "content-encoding") if name in response.headers}
        ascii_name = "".join(c if 32 <= ord(c) < 127 and c not in '"\\' else "_" for c in filename)
        outgoing.update({
            "Content-Disposition": f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(filename, safe='')}",
            "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
            "X-Accel-Buffering": "no", "Referrer-Policy": "no-referrer",
        })

        async def chunks():
            try:
                async for chunk in response.aiter_raw(chunk_size=65536):
                    yield chunk
            finally:
                await response.aclose()
                await client.aclose()

        return StreamingResponse(chunks(), status_code=response.status_code, headers=outgoing, media_type="application/octet-stream")
    except (Exception, asyncio.CancelledError) as exc:
        if response is not None:
            await response.aclose()
        if client is not None:
            await client.aclose()
        if isinstance(exc, asyncio.CancelledError):
            raise
        return JSONResponse({"ok": False, "error": str(exc) if isinstance(exc, AppError) else "Connexion au fichier distant impossible."}, status_code=502)
