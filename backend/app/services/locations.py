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


def source_options() -> list[dict]:
    # The current Compose exposes only the two configured data trees.
    sources = []
    if getattr(settings, "storage_zima_data_root", ""):
        sources.append({"id": "zima_data", "label": "/DATA"})
    if getattr(settings, "storage_download_root", ""):
        sources.append({"id": "zima_download", "label": "/media/Download"})
        return sources
    # Keep older Compose files usable until they are replaced.
    if getattr(settings, "storage_zima_media_root", ""):
        sources.append({"id": "zima_media", "label": "/media"})
    return sources or [{"id": "default", "label": "Stockage initial"}]


def local_source(source: str) -> Path:
    if source == "default":
        return Path(settings.storage_root).resolve()
    if source == "extra":
        return Path(settings.storage_local_root).resolve()
    if source in {"zima_data", "zima_disks"} and getattr(settings, "storage_zima_data_root", ""):
        root = Path(settings.storage_zima_data_root)
        return (root / ".media" if source == "zima_disks" else root).resolve()
    download_root = getattr(settings, "storage_download_root", "")
    if source == "zima_download" and download_root:
        return Path(download_root).resolve()
    if source == "zima_media":
        if getattr(settings, "storage_zima_media_root", ""):
            return Path(settings.storage_zima_media_root).resolve()
        if download_root:
            # Previously saved /media/Download/... aliases retain their
            # original relative path; paths outside Download are not allowed.
            return Path(download_root).parent.resolve()
    raise AppError("Source locale inconnue.")


def zima_roots() -> list[Path]:
    return [Path(value).resolve() for value in (
        getattr(settings, "storage_zima_data_root", ""),
        getattr(settings, "storage_zima_media_root", ""),
        getattr(settings, "storage_download_root", "")) if value]


def zima_safe(path: Path) -> bool:
    # Do not expose application data or hidden directories through the ZimaOS
    # discovery sources; .media is ZimaOS's own disk directory.
    for root in zima_roots():
        if path.is_relative_to(root):
            relative = path.relative_to(root)
            if any(part.casefold() == "appdata" or (part.startswith(".") and part != ".media")
                   for part in relative.parts):
                return False
            return True
    return False


def local_path(source: str, relative: str, *, selecting=False) -> Path:
    parts = PurePosixPath(relative).parts
    if relative.startswith("/") or ".." in parts or "\x00" in relative:
        raise AppError("Chemin local interdit.")
    root = local_source(source)
    target = (root / relative).resolve()
    if source.startswith("zima_"):
        if not zima_safe(root / relative) or not zima_safe(target):
            raise AppError("Dossier système ou hors des stockages ZimaOS autorisés.")
        if selecting:
            root_is_allowed = bool(getattr(settings, "storage_download_root", "")) and target in {
                Path(value).resolve() for value in (getattr(settings, "storage_zima_data_root", ""),
                    getattr(settings, "storage_download_root", "")) if value
            }
            if not root_is_allowed and (target in zima_roots() or any(target == r / ".media" for r in zima_roots())):
                raise AppError("Choisis un dossier de données ou un disque, pas la racine générale de ZimaOS.")
    elif not target.is_relative_to(root):
        raise AppError("Dossier local inaccessible.")
    if not target.is_dir():
        raise AppError("Dossier local inaccessible.")
    return target


def source_children(source: str, relative: str) -> list[str]:
    target = local_path(source, relative)
    result = []
    for child in target.iterdir():
        try:
            if not child.is_dir():
                continue
            if child.is_symlink() and not source.startswith("zima_"):
                continue
            if source.startswith("zima_"):
                local_path(source, "/".join(x for x in (relative, child.name) if x))
            result.append(child.name)
        except (AppError, OSError, RuntimeError):
            continue
    return sorted(result, key=str.casefold)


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
        return local_path(row["source"] or "default", row["path"], selecting=True)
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
