from __future__ import annotations

from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles

from app.api.routers import dashboard, downloads, health, magnets, pages, storage
from app.db.database import init_database

app = FastAPI(title="Bebrid Magic", version="0.3.0")
app.mount("/static", StaticFiles(directory="app/static"), name="static")


@app.on_event("startup")
async def startup() -> None:
    init_database()


app.include_router(pages.router)
app.include_router(health.router)
app.include_router(dashboard.router)
app.include_router(storage.router)
app.include_router(magnets.router)
app.include_router(downloads.router)
