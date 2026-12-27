from __future__ import annotations

import asyncio
import uuid
from pathlib import Path

from fastapi import APIRouter
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from app.core.config import settings
from app.core.errors import AppError
from app.db.database import connect
from app.providers.aria2 import aria2
from app.services.locations import (get_location, list_locations, local_path, location_root,
                                    location_lock, mount_request, mount_present, source_options, source_children)
from app.services.downloads import list_queue

router = APIRouter(prefix="/api/locations", tags=["locations"])


class Label(BaseModel):
    label: str = Field(min_length=1, max_length=100)


class NewLocation(Label):
    kind: str = "local"
    source: str = "default"
    path: str = ""
    server: str = ""
    share: str = ""
    username: str = ""
    password: str = ""
    domain: str = ""
    version: str = "default"


def label_value(label):
    label = label.strip()
    if not label:
        raise AppError("Nom obligatoire.")
    return label


def fail(exc):
    return JSONResponse({"ok": False, "error": str(exc) if isinstance(exc, AppError) else "Opération impossible. Vérifie le stockage et le service de montage."}, status_code=400)


@router.get("")
def locations():
    return {"ok": True, "locations": list_locations(), "sources": source_options(), "mount_enabled": bool(settings.mount_rpc_url and settings.mount_rpc_secret)}


@router.get("/source/{source}")
def source_folders(source: str, path: str = ""):
    try:
        folders = source_children(source, path)
        return {"ok": True, "folders": folders}
    except Exception as exc:
        return fail(exc)


@router.post("")
async def create(request: NewLocation):
    async with location_lock:
        new_id = uuid.uuid4().hex
        try:
            label = label_value(request.label)
            if request.kind == "local":
                if getattr(settings, "storage_download_root", "") and request.source not in {s["id"] for s in source_options()}:
                    raise AppError("Choisis l'une des deux sources locales autorisées.")
                await asyncio.to_thread(local_path, request.source, request.path, selecting=True)
            elif request.kind in {"smb", "nfs"}:
                if not settings.mount_rpc_url or not settings.mount_rpc_secret:
                    raise AppError("Le service SMB/NFS n'est pas activé.")
                if not request.server.strip() or not request.share.strip():
                    raise AppError("Serveur et partage / export obligatoires.")
            else:
                raise AppError("Type de stockage inconnu.")
            with connect() as db:
                db.execute("INSERT INTO storage_locations VALUES (?,?,?,?,?,?,?)", (
                    new_id, label, request.kind,
                    request.source if request.kind == "local" else "",
                    request.path if request.kind == "local" else "",
                    request.server if request.kind != "local" else "",
                    request.share if request.kind != "local" else ""))
            if request.kind != "local":
                # Keep the registry entry even if the request times out: a mount
                # could have succeeded after the client disconnects.
                try:
                    await mount_request("POST", "/mounts/" + new_id, request.model_dump(include={"kind", "server", "share", "username", "password", "domain", "version"}))
                    root = Path(settings.storage_mount_root) / new_id
                    if not mount_present(root, request.kind):
                        raise AppError("Montage non propagé vers Debrid Magic. Vérifie rshared/rslave sur l'hôte.")
                except AppError as exc:
                    return {"ok": True, "id": new_id, "warning": str(exc)}
            return {"ok": True, "id": new_id}
        except Exception as exc:
            return fail(exc)


@router.patch("/{id}")
def rename(id: str, request: Label):
    try:
        get_location(id)
        with connect() as db:
            db.execute("UPDATE storage_locations SET label=? WHERE id=?", (label_value(request.label), id))
        return {"ok": True}
    except Exception as exc:
        return fail(exc)


@router.post("/{id}/connect")
async def reconnect(id: str):
    async with location_lock:
        try:
            row = get_location(id)
            if row["kind"] == "local":
                await asyncio.to_thread(location_root, row)
            else:
                await mount_request("POST", "/mounts/" + id + "/connect")
                location_root(row)
            return {"ok": True}
        except Exception as exc:
            return fail(exc)


@router.delete("/{id}")
async def remove(id: str):
    async with location_lock:
        try:
            if id == "default":
                raise AppError("Le stockage initial est protégé pour conserver les chemins existants.")
            row = get_location(id)
            virtual = "@" + id
            jobs = await asyncio.to_thread(list_queue)
            for job in jobs:
                if job["state"] in {"processing", "pending"} and (job["destination"] == virtual or job["destination"].startswith(virtual + "/")):
                    raise AppError("Ce stockage contient des téléchargements en préparation.")
            if row["kind"] != "local":
                root = location_root(row, require_available=False)
                for download in await aria2.downloads():
                    if download.get("status") in {"active", "waiting", "paused"}:
                        for f in download.get("files", []):
                            if f.get("path") and Path(f["path"]).is_relative_to(root):
                                raise AppError("Arrête les téléchargements de ce stockage avant de le retirer.")
                await mount_request("DELETE", "/mounts/" + id)
            with connect() as db:
                db.execute("DELETE FROM storage_locations WHERE id=?", (id,))
                for table in ("storage_favorites", "recent_destinations"):
                    db.execute(f"DELETE FROM {table} WHERE path=? OR path LIKE ?", (virtual, virtual + "/%"))
            return {"ok": True}
        except Exception as exc:
            return fail(exc)
