"""Downloads streamed to the browser, without aria2 or server-side files."""
from __future__ import annotations

import asyncio
import ipaddress
import re
import secrets
import socket
import time
import zipfile
from pathlib import PurePosixPath
from urllib.parse import quote, urlsplit

import httpx
from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import Field, BaseModel

from app.api.routers.downloads import BatchRequest, DownloadItem
from app.core.errors import AppError
from app.providers.alldebrid import alldebrid
from app.services.downloads import clean_relative, validate_link
from app.services.files import flatten, safe_name

router = APIRouter(prefix="/api/browser-downloads", tags=["browser-downloads"])
# Every file in a manifest shares an idle-time lease, refreshed while any
# file is streaming. Long downloads therefore do not expire the remaining files.
tickets: dict[str, tuple[dict, dict]] = {}
archives: dict[str, dict] = {}
TTL = 7200
MAX_FILES = 10000
MAX_ARCHIVES = 32
ARCHIVE_STATUS_TTL = 600


class BrowserItem(DownloadItem):
    torrent: str = ""
    size: int = Field(default=0, ge=0)


class BrowserRequest(BatchRequest):
    items: list[BrowserItem] = Field(default_factory=list, max_length=MAX_FILES)
    torrent_names: dict[str, str] = Field(default_factory=dict, max_length=1000)


class ArchiveRequest(BaseModel):
    tokens: list[str] = Field(min_length=1, max_length=MAX_FILES)


def torrent_id(value: str) -> str:
    if not value.isascii() or not value.isdecimal() or len(value) > 40:
        raise AppError("Identifiant de torrent invalide.")
    return value


def pc_name(value: str) -> str:
    # Windows-compatible components, also safe in ZIP extractors.
    name = safe_name(value).rstrip(" .") or "fichier"
    if re.fullmatch(r"(?i)(CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])", name.split(".")[0].rstrip()):
        name = "_" + name
    # Limit component bytes (not only Unicode characters); allow suffixes.
    return name.encode("utf-8")[:180].decode("utf-8", "ignore").rstrip(" .") or "fichier"


class PathPlan:
    def __init__(self):
        self.used = {}
        self.dirs = {}

    def allocate(self, parent: str, name: str, file: bool = False) -> str:
        used = self.used.setdefault(parent, set())
        base = pc_name(name)
        stem, suffix = (PurePosixPath(base).stem, PurePosixPath(base).suffix) if file else (base, "")
        candidate = base
        index = 2
        while candidate.casefold() in used:
            candidate = f"{stem} ({index}){suffix}"
            index += 1
        used.add(candidate.casefold())
        return candidate

    def directory(self, parent: str, name: str, identity: str) -> str:
        key = (parent, identity)
        if key not in self.dirs:
            self.dirs[key] = "/".join(filter(None, (parent, self.allocate(parent, name))))
        return self.dirs[key]


def live_ticket(token: str):
    ticket = tickets.get(token)
    return ticket if ticket and ticket[0]["expires"] > time.monotonic() else None


def clean_expired():
    now = time.monotonic()
    for token, (lease, _) in list(tickets.items()):
        if lease["expires"] <= now:
            tickets.pop(token, None)
    for token, archive in list(archives.items()):
        if archive["state"] != "running" and archive["expires"] <= now:
            archives.pop(token, None)


@router.post("")
async def manifest(request: BrowserRequest):
    try:
        items = [item.model_dump() for item in request.items]
        for mid in dict.fromkeys(request.torrents):
            torrent_id(mid)
            files = flatten(await alldebrid.magnet_files(mid))
            for f in files:
                items.append({"source_link": f["source_link"], "filename": f["name"],
                              "relative_dir": f["relative_dir"], "torrent": mid, "size": max(0, f["size"])})
                if len(items) > MAX_FILES:
                    raise AppError("Sélection trop volumineuse. Sélectionne moins de fichiers.")
        unique = {}
        for item in items:
            link = validate_link(item["source_link"])
            name = pc_name(item["filename"]) if item["filename"] else ""
            group = torrent_id(item["torrent"]) if item["torrent"] else ""
            path = clean_relative(item["relative_dir"])
            key = (group, link, name, path)
            unique[key] = {"source_link": link, "filename": name, "relative_dir": path,
                           "torrent": group, "size": item["size"]}
        if not unique:
            raise AppError("Aucun fichier disponible.")
        clean_expired()
        if len(tickets) + len(unique) > 2 * MAX_FILES:
            raise AppError("Trop de liens navigateur encore actifs. Réessaie plus tard.")

        groups = {}
        for item in unique.values():
            if item["torrent"]:
                groups.setdefault(item["torrent"], []).append(item)
        plan = PathPlan()
        roots = {}
        for mid, group in groups.items():
            first = {item["relative_dir"].split("/")[0] for item in group}
            common = next(iter(first)) if len(first) == 1 and "" not in first else ""
            title = pc_name(request.torrent_names.get(mid) or common or f"Torrent #{mid}")
            roots[mid] = (title, plan.directory("", title, "torrent:" + mid))

        entries, prepared = [], []
        for item in unique.values():
            title, parent = roots.get(item["torrent"], ("", ""))
            parts = item["relative_dir"].split("/") if item["relative_dir"] else []
            # AllDebrid frequently includes the root folder already.
            if title and parts and pc_name(parts[0]).casefold() == title.casefold():
                parts.pop(0)
            for part in parts:
                parent = plan.directory(parent, part, "folder:" + part)
            name = item["filename"]
            if not name:
                # Resolve missing filenames before reserving paths (rare for saved links).
                unlocked = await alldebrid.unlock(item["source_link"])
                name = pc_name(unlocked.get("filename") or PurePosixPath(urlsplit(unlocked["link"]).path).name)
            item["filename"] = plan.allocate(parent, name, file=True)
            item["relative_dir"] = parent
            prepared.append(item)

        # Recheck the cap after awaits, before issuing any tickets.
        clean_expired()
        if len(tickets) + len(prepared) > 2 * MAX_FILES:
            raise AppError("Trop de liens navigateur encore actifs. Réessaie plus tard.")
        lease = {"expires": time.monotonic() + TTL}
        for item in prepared:
            token = secrets.token_urlsafe(24)
            tickets[token] = (lease, item)
            entries.append({"name": item["filename"], "path": item["relative_dir"], "size": item["size"],
                            "token": token, "url": "/api/browser-downloads/" + token})
        return {"ok": True, "files": entries}
    except Exception as exc:
        return JSONResponse({"ok": False, "error": str(exc) if isinstance(exc, AppError) else "Préparation des liens navigateur impossible."}, status_code=400)


def attachment(filename: str) -> dict:
    ascii_name = "".join(c if 32 <= ord(c) < 127 and c not in '"\\' else "_" for c in filename)
    return {
        "Content-Disposition": f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(filename, safe='')}",
        "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
        "X-Accel-Buffering": "no", "Referrer-Policy": "no-referrer",
    }


@router.post("/archive")
async def prepare_archive(request: ArchiveRequest):
    clean_expired()
    if sum(job["state"] in {"queued", "running"} for job in archives.values()) >= MAX_ARCHIVES:
        return JSONResponse({"ok": False, "error": "Trop d’archives en préparation. Réessaie plus tard."}, status_code=429)
    items = []
    for token in dict.fromkeys(request.tokens):
        ticket = live_ticket(token)
        if not ticket:
            return JSONResponse({"ok": False, "error": "Lien expiré. Prépare de nouveau le téléchargement."}, status_code=404)
        items.append(ticket[1])
    # Tokens from different manifests could collide. Only permit a single manifest.
    leases = {id(tickets[token][0]) for token in request.tokens}
    if len(leases) != 1:
        return JSONResponse({"ok": False, "error": "Sélection d’archives invalide."}, status_code=400)
    roots = {item["relative_dir"].split("/")[0] for item in items}
    name = (next(iter(roots)) if len(roots) == 1 and "" not in roots else "Debrid Magic") + ".zip"
    token = secrets.token_urlsafe(24)
    archives[token] = {"items": items, "name": name, "state": "queued", "done": 0, "bytes": 0,
                       "total": len(items), "size": sum(item["size"] for item in items) if all(item["size"] for item in items) else 0,
                       "expires": time.monotonic() + ARCHIVE_STATUS_TTL, "error": ""}
    return {"ok": True, "url": "/api/browser-downloads/archive/" + token, "name": name}


@router.get("/archive/{token}/status")
async def archive_status(token: str):
    job = archives.get(token)
    if not job or (job["state"] != "running" and job["expires"] <= time.monotonic()):
        return JSONResponse({"ok": False, "error": "Archive expirée."}, status_code=404)
    return {"ok": True, **{key: job[key] for key in ("state", "done", "bytes", "total", "size", "error")}}


class ZipSink:
    """Non-seekable output; at most a chunk and ZIP directory metadata in memory."""
    def __init__(self):
        self.buffer = bytearray()

    def write(self, data):
        self.buffer.extend(data)
        return len(data)

    def flush(self):
        pass

    def take(self):
        data = bytes(self.buffer)
        self.buffer.clear()
        return data


@router.get("/archive/{token}")
async def download_archive(token: str):
    job = archives.get(token)
    if not job or job["expires"] <= time.monotonic():
        return JSONResponse({"ok": False, "error": "Archive expirée."}, status_code=404)
    if job["state"] != "queued":
        return JSONResponse({"ok": False, "error": "Archive déjà utilisée. Prépare une nouvelle archive."}, status_code=409)
    job["state"] = "running"

    async def stream_zip():
        sink = ZipSink()
        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(90, connect=10), trust_env=False, follow_redirects=False) as client:
                with zipfile.ZipFile(sink, "w", compression=zipfile.ZIP_STORED, allowZip64=True) as archive:
                    for item in job["items"]:
                        unlocked = await alldebrid.unlock(item["source_link"])
                        response = await open_remote(client, unlocked["link"], {"Accept-Encoding": "identity"})
                        try:
                            if response.status_code != 200:
                                raise AppError("Le serveur distant a refusé un fichier de l’archive.")
                            path = "/".join(filter(None, (item["relative_dir"], item["filename"])))
                            length = response.headers.get("content-length")
                            expected = int(length) if length and response.headers.get("content-encoding", "identity") == "identity" else None
                            written = 0
                            # ZIP64 data descriptors allow files and archives over 4 GiB.
                            with archive.open(path, "w", force_zip64=True) as target:
                                yield sink.take()
                                async for chunk in response.aiter_bytes(chunk_size=65536):
                                    target.write(chunk)
                                    written += len(chunk)
                                    job["bytes"] += len(chunk)
                                    yield sink.take()
                                if expected is not None and written != expected:
                                    raise AppError("Transfert d’un fichier incomplet.")
                            yield sink.take()
                            job["done"] += 1
                        finally:
                            await response.aclose()
                yield sink.take()
            job["state"] = "complete"
        except (asyncio.CancelledError, GeneratorExit):
            job["state"] = "cancelled"
            raise
        except Exception as exc:
            job["state"] = "error"
            job["error"] = str(exc) if isinstance(exc, AppError) else "Le transfert de l’archive a échoué."
            # Never finish a valid-looking ZIP after a failed or incomplete file.
            raise RuntimeError(job["error"]) from None
        finally:
            job["expires"] = time.monotonic() + ARCHIVE_STATUS_TTL
            job["items"] = []

    return StreamingResponse(stream_zip(), headers=attachment(job["name"]), media_type="application/zip")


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
    ticket = live_ticket(token)
    if not ticket:
        return JSONResponse({"ok": False, "error": "Lien expiré. Prépare de nouveau le téléchargement."}, status_code=404)
    lease, item = ticket
    lease["expires"] = time.monotonic() + TTL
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
        outgoing.update(attachment(filename))

        async def chunks():
            try:
                async for chunk in response.aiter_raw(chunk_size=65536):
                    lease["expires"] = time.monotonic() + TTL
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
