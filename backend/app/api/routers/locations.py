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


def label_value(label):
    label = label.strip()
    if not label:
        raise AppError("Nom obligatoire.")
    return label


def fail(exc):
    return JSONResponse({"ok": False, "error": str(exc) if isinstance(exc, AppError) else "Opération impossible. Vérifie le stockage et le service de montage."}, status_code=400)


@router.get("")
def locations():
    return {"ok": True, "locations": [row for row in list_locations() if row["kind"] == "local"], "sources": source_options()}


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
            if request.kind != "local":
                raise AppError("Seuls les stockages locaux sont pris en charge.")
            if getattr(settings, "storage_download_root", "") and request.source not in {s["id"] for s in source_options()}:
                raise AppError("Choisis l'une des deux sources locales autorisées.")
            await asyncio.to_thread(local_path, request.source, request.path, selecting=True)
            with connect() as db:
                db.execute("INSERT INTO storage_locations VALUES (?,?,?,?,?,?,?)", (
                    new_id, label, "local", request.source, request.path, "", ""))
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
                raise AppError("Le montage réseau depuis Debrid Magic a été retiré.")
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
