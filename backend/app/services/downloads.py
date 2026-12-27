from __future__ import annotations

import time

from app.core.config import settings
from app.db.database import connect
from app.providers.alldebrid import alldebrid
from app.providers.aria2 import aria2
from app.services.files import safe_name
from app.services.storage import storage


async def queue_download(source_link: str, filename: str, destination: str) -> str:
    relative = storage.normalize(destination)
    target = storage.resolve(relative)
    target.mkdir(parents=True, exist_ok=True)
    unlocked = await alldebrid.unlock(source_link)
    gid = await aria2.add_uri(unlocked["link"], str(target), safe_name(filename))
    with connect() as connection:
        connection.execute(
            "INSERT INTO download_history(filename, destination, aria_gid, created_at) VALUES (?, ?, ?, ?)",
            (safe_name(filename), relative, gid, int(time.time())),
        )
    return gid
