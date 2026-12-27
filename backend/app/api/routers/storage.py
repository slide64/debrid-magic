from __future__ import annotations

import time

from fastapi import APIRouter, Form, Query
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from app.db.database import connect
from app.services.storage import storage

router = APIRouter(prefix="/api/storage", tags=["storage"])


class RenameRequest(BaseModel):
    path: str
    new_name: str


@router.get("")
async def list_storage(path: str = "") -> JSONResponse:
    try:
        return JSONResponse({"ok": True, **storage.list_entries(path)})
    except Exception as exc:
        return JSONResponse(
            {"ok": False, "error": str(exc)},
            status_code=400,
        )


@router.post("/directories")
async def create_directory(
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
        path = storage.rename(request.path, request.new_name)
        return JSONResponse({"ok": True, "path": path})
    except Exception as exc:
        return JSONResponse(
            {"ok": False, "error": str(exc)},
            status_code=400,
        )


@router.delete("/entries")
async def delete_entry(
    path: str = Query(...),
    recursive: bool = Query(False),
) -> JSONResponse:
    try:
        storage.delete(path, recursive=recursive)
        return JSONResponse({"ok": True})
    except Exception as exc:
        return JSONResponse(
            {"ok": False, "error": str(exc)},
            status_code=400,
        )


@router.get("/favorites")
async def list_favorites() -> JSONResponse:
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
async def add_favorite(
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
async def delete_favorite(path: str = Query(...)) -> JSONResponse:
    relative = storage.normalize(path)

    with connect() as connection:
        connection.execute(
            "DELETE FROM storage_favorites WHERE path = ?",
            (relative,),
        )

    return JSONResponse({"ok": True})
