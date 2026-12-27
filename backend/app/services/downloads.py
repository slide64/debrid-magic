from __future__ import annotations

import asyncio
import logging
import time
from pathlib import PurePosixPath
from urllib.parse import urlsplit

from app.core.errors import AppError
from app.db.database import connect
from app.providers.alldebrid import alldebrid
from app.providers.aria2 import aria2
from app.services.files import flatten, safe_name
from app.services.storage import storage
from app.services.locations import location_lock

queue_event = asyncio.Event()
logger = logging.getLogger(__name__)


def validate_link(link: str) -> str:
    link = str(link).strip()
    try:
        parsed = urlsplit(link)
    except ValueError as exc:
        raise AppError("Lien invalide.") from exc
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise AppError("Seuls les liens HTTP ou HTTPS sont acceptés.")
    return link


def clean_relative(path: str) -> str:
    # Preserve the hierarchy under the selected destination, never traverse out.
    return "/".join(safe_name(part) for part in str(path or "").replace("\\", "/").split("/") if part and part not in {".", ".."})


def destination_path(destination: str) -> str:
    relative = storage.normalize(destination)
    target = storage.resolve(relative)
    if not target.is_dir():
        raise AppError("La destination n’existe plus. Choisis un dossier.")
    return relative


def enqueue_batch(destination: str, items: list[dict], torrents: list[str]) -> int:
    relative = destination_path(destination)
    rows = []
    seen = set()
    for item in items:
        link = validate_link(item["source_link"])
        filename = safe_name(item["filename"]) if item.get("filename") else ""
        subdir = clean_relative(item.get("relative_dir", ""))
        key = (link, filename, subdir)
        if key in seen:
            continue
        seen.add(key)
        rows.append(("file", link, filename, relative, subdir, int(time.time())))
    for magnet_id in dict.fromkeys(str(value) for value in torrents):
        if not magnet_id.isdecimal():
            raise AppError("Identifiant de torrent invalide.")
        rows.append(("torrent", magnet_id, f"Torrent #{magnet_id}", relative, "", int(time.time())))
    if not rows:
        raise AppError("Aucun fichier sélectionné.")
    with connect() as connection:
        connection.executemany(
            """INSERT INTO download_queue(kind,source_link,filename,destination,relative_dir,created_at)
               VALUES (?,?,?,?,?,?)""", rows
        )
        connection.execute(
            """INSERT INTO recent_destinations(path,last_used) VALUES (?,?)
               ON CONFLICT(path) DO UPDATE SET last_used=excluded.last_used""",
            (relative, time.time_ns()),
        )
    return len(rows)


def list_queue() -> list[dict]:
    with connect() as connection:
        rows = connection.execute(
            """SELECT id,kind,filename,destination,relative_dir,state,error,created_at
               FROM download_queue ORDER BY id"""
        ).fetchall()
    return [dict(row) for row in rows]


def change_job(job_id: int, action: str) -> None:
    with connect() as connection:
        if action == "retry":
            result = connection.execute(
                "UPDATE download_queue SET state='pending',error='' WHERE id=? AND state='error'",
                (job_id,),
            )
        elif action == "remove":
            result = connection.execute(
                "DELETE FROM download_queue WHERE id=? AND state IN ('error','pending')",
                (job_id,),
            )
        else:
            raise AppError("Action inconnue.")
        if not result.rowcount:
            raise AppError("Cette tâche ne peut plus être modifiée.")


def claim_job() -> dict | None:
    with connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        row = connection.execute(
            "SELECT * FROM download_queue WHERE state='pending' ORDER BY id LIMIT 1"
        ).fetchone()
        if row is None:
            return None
        connection.execute("UPDATE download_queue SET state='processing' WHERE id=?", (row["id"],))
        return dict(row)


def fail_job(job_id: int, message: str) -> None:
    with connect() as connection:
        connection.execute(
            "UPDATE download_queue SET state='error',error=? WHERE id=?",
            (message[:600], job_id),
        )


def finish_torrent(job: dict, files: list[dict]) -> None:
    if not files:
        raise AppError("Aucun fichier disponible pour ce torrent.")
    with connect() as connection:
        connection.executemany(
            """INSERT INTO download_queue(kind,source_link,filename,destination,relative_dir,created_at)
               VALUES ('file',?,?,?,?,?)""",
            [(validate_link(f["source_link"]), f["name"], job["destination"],
              clean_relative(f["relative_dir"]), int(time.time())) for f in files],
        )
        connection.execute("DELETE FROM download_queue WHERE id=?", (job["id"],))


def record_download(filename: str, relative: str, gid: str, job_id: int | None = None) -> None:
    with connect() as connection:
        connection.execute(
            "INSERT INTO download_history(filename,destination,aria_gid,created_at) VALUES (?,?,?,?)",
            (filename, relative, gid, int(time.time())),
        )
        if job_id is not None:
            connection.execute("DELETE FROM download_queue WHERE id=?", (job_id,))


def prepare_target(destination: str, relative_dir: str) -> tuple[str, str]:
    base = destination_path(destination)
    relative = "/".join(part for part in (base, clean_relative(relative_dir)) if part)
    target = storage.resolve(relative)
    target.mkdir(parents=True, exist_ok=True)
    return relative, str(target)


async def queue_download(source_link: str, filename: str, destination: str, relative_dir: str = "", job_id: int | None = None) -> str:
    async with location_lock:
        relative, target = await asyncio.to_thread(prepare_target, destination, relative_dir)
    unlocked = await alldebrid.unlock(validate_link(source_link))
    # Prefer the file name supplied by the torrent. For saved links with no name,
    # use AllDebrid's actual resolved name and only then a URL fallback.
    resolved_name = safe_name(filename or unlocked.get("filename") or PurePosixPath(urlsplit(unlocked["link"]).path).name)
    # Revalidate after a potentially lengthy AllDebrid unlock.
    async with location_lock:
        relative, target = await asyncio.to_thread(prepare_target, destination, relative_dir)
        gid = await aria2.add_uri(validate_link(unlocked["link"]), target, resolved_name)
        await asyncio.to_thread(record_download, resolved_name, relative, gid, job_id)
    return gid


async def worker() -> None:
    while True:
        try:
            job = await asyncio.to_thread(claim_job)
        except Exception:
            logger.warning("File de préparation temporairement indisponible.")
            await asyncio.sleep(5)
            continue
        if job is None:
            try:
                await asyncio.wait_for(queue_event.wait(), timeout=5)
            except TimeoutError:
                pass
            queue_event.clear()
            continue
        try:
            if job["kind"] == "torrent":
                files = flatten(await alldebrid.magnet_files(job["source_link"]))
                await asyncio.to_thread(finish_torrent, job, files)
                queue_event.set()
            else:
                await queue_download(job["source_link"], job["filename"], job["destination"], job["relative_dir"], job["id"])
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            # Don't write API keys or URLs into persistent errors (HTTP exceptions
            # from providers are already translated to AppError).
            message = str(exc) if isinstance(exc, AppError) else "Échec de préparation. Vérifie le stockage et aria2."
            try:
                await asyncio.to_thread(fail_job, job["id"], message)
            except Exception:
                logger.warning("Impossible d’enregistrer l’échec d’une préparation ; tâche à vérifier après redémarrage.")
