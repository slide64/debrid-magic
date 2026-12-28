from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles

from app.api.routers import dashboard, downloads, health, links, magnets, pages, storage, locations, browser_downloads
from app.db.database import init_database
from app.providers.alldebrid import alldebrid
from app.providers.aria2 import aria2
from app.services.downloads import worker


@asynccontextmanager
async def lifespan(app: FastAPI):
    await asyncio.to_thread(init_database)
    await alldebrid.start()
    await aria2.start()
    workers = [asyncio.create_task(worker()) for _ in range(2)]
    try:
        yield
    finally:
        for task in workers:
            task.cancel()
        await asyncio.gather(*workers, return_exceptions=True)
        await alldebrid.close()
        await aria2.close()


app = FastAPI(title="Debrid Magic", version="0.5.13", lifespan=lifespan)
app.mount("/static", StaticFiles(directory="app/static"), name="static")
for router in (pages, health, dashboard, storage, magnets, links, downloads, locations, browser_downloads):
    app.include_router(router.router)
