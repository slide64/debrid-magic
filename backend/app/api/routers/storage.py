from __future__ import annotations

import asyncio
import time
import re
import uuid
from pathlib import Path

from fastapi import APIRouter, Form, Query
from fastapi.responses import JSONResponse, FileResponse
from pydantic import BaseModel, Field

from app.db.database import connect
from app.services.storage import storage
from app.services.moves import plan_moves, move_entry, contains
from app.services.archives import plan_extractions, extract_archive
from app.providers.aria2 import aria2
from app.services.downloads import list_queue
from app.services.locations import get_location, location_root, location_lock

router = APIRouter(prefix="/api/storage", tags=["storage"])


class RenameRequest(BaseModel):
    path: str
    new_name: str


@router.get("")
def list_storage(path: str = "", folders_only: bool = False) -> JSONResponse:
    try:
        return JSONResponse({"ok": True, **(storage.list_directories(path) if folders_only else storage.list_entries(path))})
    except Exception as exc:
        return JSONResponse(
            {"ok": False, "error": str(exc)},
            status_code=400,
        )


@router.get("/file")
def download_file(path: str):
    try:
        target = storage.entry_path(path)
        if target.is_symlink() or not target.is_file():
            raise ValueError("Sélectionne un fichier existant.")
        return FileResponse(target, filename=target.name, media_type="application/octet-stream",
                            headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"})
    except Exception as exc:
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)


@router.post("/directories")
def create_directory(
    parent: str = Form(""),
    name: str = Form(...),
) -> JSONResponse:
    try:
        path = storage.create_directory(parent, name)
        return JSONResponse({"ok": True, "path": path})
    except Exception as exc:
        return JSONResponse(
            {"ok": False, "error": str(exc)},
            status_code=400,
        )


@router.patch("/entries")
async def rename_entry(request: RenameRequest) -> JSONResponse:
    try:
        async with location_lock:
            targets = await asyncio.to_thread(deletion_targets, [request.path])
            await guard_deletion(targets)
            path = await asyncio.to_thread(storage.rename, request.path, request.new_name)
        return JSONResponse({"ok": True, "path": path})
    except Exception as exc:
        return JSONResponse(
            {"ok": False, "error": str(exc)},
            status_code=400,
        )


class DeleteBatchRequest(BaseModel):
    paths: list[str] = Field(min_length=1, max_length=1000)
    recursive: bool = False


def deletion_targets(paths: list[str]) -> list[tuple[str, Path]]:
    # Resolve and validate every selected path before deleting any file.
    unique = {}
    for path in paths:
        target = storage.entry_path(path)
        if target == storage.root:
            raise ValueError("La racine ne peut pas être supprimée.")
        if not target.exists() and not target.is_symlink():
            raise ValueError(f"Élément introuvable : {target.name}")
        unique.setdefault(target, path)
    result = []
    selected = set()
    for target, path in sorted(unique.items(), key=lambda item: len(item[0].parts)):
        if not any(parent in selected for parent in target.parents):
            result.append((path, target))
            selected.add(target)
    return result


async def guard_deletion(targets: list[tuple[str, Path]], aliases: bool = False) -> None:
    selected = {target for _, target in targets}
    async def covered(path: Path) -> bool:
        if path in selected or any(parent in selected for parent in path.parents):
            return True
        return aliases and await asyncio.to_thread(lambda: any(contains(target, path) for target in selected))
    for job in await asyncio.to_thread(list_queue):
        if job["state"] not in {"pending", "processing"}:
            continue
        relative = "/".join(part for part in (job["destination"], job["relative_dir"]) if part)
        destination = await asyncio.to_thread(storage.resolve, relative)
        if (await covered(destination)
                or (job["kind"] == "file" and job["filename"] and await covered(destination / job["filename"]))):
            raise ValueError("Des téléchargements sont en préparation dans cet emplacement.")
        if aliases and (job["kind"] == "torrent" or not job["filename"]):
            if destination.exists() and await asyncio.to_thread(lambda: any(contains(destination, target) for target in selected)):
                raise ValueError("Un téléchargement dont les fichiers ne sont pas encore connus vise cet emplacement.")
    # Check aria2 once for the whole selection and fail closed if unavailable.
    for item in await aria2.downloads():
        if item.get("status") not in {"active", "waiting", "paused"}:
            continue
        for file in item.get("files", []):
            if not file.get("path"):
                continue
            active = Path(file["path"])
            if await covered(active):
                raise ValueError("Un téléchargement utilise un élément sélectionné. Arrête-le avant de le modifier.")


@router.delete("/entries")
async def delete_entry(path: str = Query(...), recursive: bool = Query(False)) -> JSONResponse:
    try:
        async with location_lock:
            targets = await asyncio.to_thread(deletion_targets, [path])
            await guard_deletion(targets)
            await asyncio.to_thread(storage.delete, path, recursive)
        return JSONResponse({"ok": True})
    except Exception as exc:
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)


@router.post("/delete-batch")
async def delete_batch(request: DeleteBatchRequest) -> JSONResponse:
    try:
        async with location_lock:
            targets = await asyncio.to_thread(deletion_targets, request.paths)
            await guard_deletion(targets)
            deleted, failed = [], []
            for path, _ in targets:
                try:
                    await asyncio.to_thread(storage.delete, path, request.recursive)
                    deleted.append(path)
                except Exception as exc:
                    failed.append({"path": path, "error": str(exc)})
        return JSONResponse({"ok": True, "deleted": deleted, "failed": failed})
    except Exception as exc:
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)


class MoveBatchRequest(BaseModel):
    paths: list[str] = Field(min_length=1, max_length=1000)
    destination: str


# Only one move at a time; the result remains available after browser reload.
# Work is not tied to an HTTP request that could time out during a large copy.
move_status: dict | None = None
move_task: asyncio.Task | None = None


async def run_move(request: MoveBatchRequest, job: dict) -> None:
    try:
        async with location_lock:
            plans = await asyncio.to_thread(plan_moves, request.paths, request.destination)
            await guard_deletion([(path, source) for path, source, _, _ in plans], aliases=True)
            job["total"] = len(plans)
            for path, source, target, protect in plans:
                job["current"] = path
                try:
                    await asyncio.to_thread(move_entry, source, target, protect)
                    job["moved"].append(path)
                except Exception as exc:
                    job["failed"].append({"path": path, "error": str(exc)})
    except Exception as exc:
        job["error"] = str(exc)
    finally:
        job["current"] = ""
        job["state"] = "done"


@router.post("/move-batch")
async def move_batch(request: MoveBatchRequest) -> JSONResponse:
    global move_status, move_task
    if move_task and not move_task.done():
        return JSONResponse({"ok": False, "error": "Une opération de fichiers est déjà en cours."}, status_code=409)
    move_status = {"id": uuid.uuid4().hex, "operation": "move", "state": "running", "total": len(request.paths),
                   "current": "", "destination": request.destination, "moved": [], "failed": [], "error": ""}
    move_task = asyncio.create_task(run_move(request, move_status))
    return JSONResponse({"ok": True, "job": move_status}, status_code=202)


async def run_extraction(request: MoveBatchRequest, job: dict) -> None:
    try:
        async with location_lock:
            plans = await asyncio.to_thread(plan_extractions, request.paths, request.destination)
            # All archive volumes must be fully downloaded before reading.
            await guard_deletion([(path, part) for path, parts, _, _, _ in plans for part in parts], aliases=True)
            job["total"] = len(plans)
            for path, parts, fmt, target, protect in plans:
                job["current"] = path
                try:
                    await asyncio.to_thread(extract_archive, parts, fmt, target, protect)
                    job["moved"].append(path)  # shared completion list, kept for API compatibility
                except Exception as exc:
                    job["failed"].append({"path": path, "error": str(exc)})
    except Exception as exc:
        job["error"] = str(exc)
    finally:
        job["current"] = ""
        job["state"] = "done"


@router.post("/extract-batch")
async def extract_batch(request: MoveBatchRequest) -> JSONResponse:
    global move_status, move_task
    if move_task and not move_task.done():
        return JSONResponse({"ok": False, "error": "Une opération de fichiers est déjà en cours."}, status_code=409)
    move_status = {"id": uuid.uuid4().hex, "operation": "extract", "state": "running",
                   "total": len(request.paths), "current": "", "destination": request.destination,
                   "moved": [], "failed": [], "error": ""}
    move_task = asyncio.create_task(run_extraction(request, move_status))
    return JSONResponse({"ok": True, "job": move_status}, status_code=202)


@router.get("/move-status")
async def get_move_status() -> JSONResponse:
    return JSONResponse({"ok": True, "job": move_status})


@router.get("/favorites")
def list_favorites() -> JSONResponse:
    with connect() as connection:
        rows = connection.execute(
            """
            SELECT path, label, created_at
            FROM storage_favorites
            ORDER BY LOWER(label), LOWER(path)
            """
        ).fetchall()

    return JSONResponse(
        {
            "ok": True,
            "favorites": [dict(row) for row in rows],
        }
    )


@router.post("/favorites")
def add_favorite(
    path: str = Form(...),
    label: str = Form(""),
) -> JSONResponse:
    try:
        relative = storage.normalize(path)
        target = storage.resolve(relative)

        if not relative:
            raise ValueError("La racine ne peut pas être ajoutée aux favoris.")
        if not target.exists() or not target.is_dir():
            raise ValueError("Le dossier n’existe pas.")

        visible_label = str(label or "").strip() or target.name

        with connect() as connection:
            connection.execute(
                """
                INSERT INTO storage_favorites(path, label, created_at)
                VALUES (?, ?, ?)
                ON CONFLICT(path) DO UPDATE SET
                    label = excluded.label
                """,
                (relative, visible_label, int(time.time())),
            )

        return JSONResponse(
            {
                "ok": True,
                "favorite": {
                    "path": relative,
                    "label": visible_label,
                },
            }
        )
    except Exception as exc:
        return JSONResponse(
            {"ok": False, "error": str(exc)},
            status_code=400,
        )


@router.delete("/favorites")
def delete_favorite(path: str = Query(...)) -> JSONResponse:
    relative = storage.normalize(path)

    with connect() as connection:
        connection.execute(
            "DELETE FROM storage_favorites WHERE path = ?",
            (relative,),
        )

    return JSONResponse({"ok": True})


@router.get("/recent")
def recent_destinations(named_only: bool = False) -> JSONResponse:
    # Filter before the LIMIT so hidden legacy destinations cannot crowd out
    # the named locations in the picker. Keep the historical API compatible.
    recent_where = " WHERE path LIKE '@%'" if named_only else ""
    history_where = " WHERE destination LIKE '@%'" if named_only else ""
    with connect() as connection:
        recent = connection.execute(
            "SELECT path FROM recent_destinations" + recent_where + " ORDER BY last_used DESC LIMIT 50"
        ).fetchall()
        history = connection.execute(
            "SELECT destination AS path FROM download_history" + history_where + " GROUP BY destination ORDER BY MAX(id) DESC LIMIT 30"
        ).fetchall()
    paths = []
    for row in [*recent, *history]:
        path = row["path"]
        if path in paths:
            continue
        try:
            first = path.split("/", 1)[0]
            if named_only and not re.fullmatch(r"@[0-9a-f]{32}", first):
                continue
            if re.fullmatch(r"@[0-9a-f]{32}", first) and get_location(first[1:])["kind"] != "local":
                # Only test the kernel mount table here; selecting the folder
                # verifies its accessibility independently.
                location_root(get_location(first[1:]))
                paths.append(path)
            elif storage.resolve(path).is_dir():
                paths.append(path)
        except Exception:
            continue
        if len(paths) == 8:
            break
    return JSONResponse({"ok": True, "recent": paths})
