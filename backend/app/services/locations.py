from __future__ import annotations

import asyncio
import re
from pathlib import Path, PurePosixPath

import httpx

from app.core.config import settings
from app.core.errors import AppError
from app.db.database import connect

# Serialize adding download jobs and removing storage locations.
location_lock = asyncio.Lock()


def get_location(id: str) -> dict:
    with connect() as db:
        row = db.execute("SELECT * FROM storage_locations WHERE id=?", (id,)).fetchone()
    if not row:
        raise AppError("Ce stockage n'existe plus.")
    return dict(row)


def local_source(source: str) -> Path:
    if source == "default":
        return Path(settings.storage_root).resolve()
    if source == "extra":
        return Path(settings.storage_local_root).resolve()
    raise AppError("Source locale inconnue.")


def local_path(source: str, relative: str) -> Path:
    parts = PurePosixPath(relative).parts
    if relative.startswith("/") or ".." in parts or "\x00" in relative:
        raise AppError("Chemin local interdit.")
    root = local_source(source)
    target = (root / relative).resolve()
    if not target.is_relative_to(root) or not target.is_dir():
        raise AppError("Dossier local inaccessible.")
    return target


def mount_present(path: Path, kind: str) -> bool:
    expected = {"cifs", "smb3"} if kind == "smb" else {"nfs", "nfs4"}
    try:
        for line in Path("/proc/self/mountinfo").read_text().splitlines():
            left, right = line.split(" - ", 1)
            mountpoint = re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), left.split()[4])
            if mountpoint == str(path) and right.split()[0] in expected:
                return True
    except (OSError, ValueError, IndexError):
        return False
    return False


def location_root(row: dict, require_available=True) -> Path:
    if row["kind"] == "local":
        return local_path(row["source"] or "default", row["path"])
    root = Path(settings.storage_mount_root) / row["id"]
    if require_available and not mount_present(root, row["kind"]):
        raise AppError("Stockage distant non monté. Reconnecte-le dans Stockages.")
    return root


def list_locations() -> list[dict]:
    with connect() as db:
        rows = [dict(row) for row in db.execute("SELECT * FROM storage_locations ORDER BY id!='default', lower(label)")]
    for row in rows:
        try:
            location_root(row)
            row["available"] = True
        except (AppError, OSError):
            row["available"] = False
        row["virtual_path"] = "" if row["id"] == "default" else "@" + row["id"]
    return rows


async def mount_request(method: str, suffix: str, payload=None) -> None:
    if not settings.mount_rpc_url or not settings.mount_rpc_secret:
        raise AppError("Le service SMB/NFS n'est pas activé dans le Compose.")
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(100, connect=5)) as client:
            response = await client.request(method, settings.mount_rpc_url + suffix, json=payload,
                                            headers={"Authorization": "Bearer " + settings.mount_rpc_secret})
        data = response.json()
        if response.status_code >= 400 or not data.get("ok"):
            raise AppError(data.get("error", "Montage impossible."))
    except (httpx.HTTPError, ValueError):
        raise AppError("Service de montage indisponible ou délai dépassé. Réessaie.") from None
