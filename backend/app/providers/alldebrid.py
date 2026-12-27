from __future__ import annotations

import asyncio
import time
from typing import Any

import httpx

from app.core.config import settings
from app.core.errors import AppError


class AllDebridProvider:
    base_url = "https://api.alldebrid.com"

    def __init__(self) -> None:
        self._client: httpx.AsyncClient | None = None
        self._magnet_cache: list[dict[str, Any]] | None = None
        self._magnet_until = 0.0
        self._magnet_lock = asyncio.Lock()

    async def start(self) -> None:
        self._client = httpx.AsyncClient(
            timeout=httpx.Timeout(45, connect=10),
            limits=httpx.Limits(max_connections=8, max_keepalive_connections=4),
        )

    async def close(self) -> None:
        if self._client:
            await self._client.aclose()
            self._client = None

    def _headers(self) -> dict[str, str]:
        if not settings.alldebrid_api_key:
            raise AppError("La clé API AllDebrid n’est pas configurée.")
        return {
            "Authorization": f"Bearer {settings.alldebrid_api_key}",
            "User-Agent": "Debrid-Magic/0.4",
        }

    async def request(self, method: str, path: str, data: Any = None) -> dict[str, Any]:
        try:
            kwargs = {"headers": self._headers()}
            if data is not None:
                kwargs["data"] = data
            if self._client is not None:
                response = await self._client.request(method, self.base_url + path, **kwargs)
            else:
                async with httpx.AsyncClient(timeout=45) as client:
                    response = await client.request(method, self.base_url + path, **kwargs)
        except httpx.HTTPError as exc:
            raise AppError("AllDebrid ne répond pas. Réessaie dans un instant.") from exc
        try:
            payload = response.json()
        except ValueError as exc:
            raise AppError(f"Réponse AllDebrid invalide (HTTP {response.status_code}).") from exc
        if not isinstance(payload, dict):
            raise AppError("Réponse AllDebrid invalide.")
        if response.status_code >= 400 or payload.get("status") != "success":
            error = payload.get("error") or {}
            raise AppError(error.get("message", "Erreur AllDebrid"))
        return payload.get("data") or {}

    async def post(self, path: str, data: Any = None) -> dict[str, Any]:
        return await self.request("POST", path, data)

    async def user(self) -> dict[str, Any]:
        return await self.request("GET", "/v4/user")

    async def magnets(self, fresh: bool = False) -> list[dict[str, Any]]:
        async with self._magnet_lock:
            if not fresh and self._magnet_cache is not None and time.monotonic() < self._magnet_until:
                return self._magnet_cache
            data = await self.post("/v4.1/magnet/status")
            magnets = data.get("magnets") or []
            self._magnet_cache = [magnets] if isinstance(magnets, dict) else magnets
            self._magnet_until = time.monotonic() + 15
            return self._magnet_cache

    async def magnet_files(self, magnet_id: str) -> list[dict[str, Any]]:
        data = await self.post("/v4.1/magnet/files", {"id[]": magnet_id})
        magnets = data.get("magnets") or []
        if isinstance(magnets, dict):
            magnets = [magnets]
        magnet = next((item for item in magnets if str(item.get("id")) == str(magnet_id)), None)
        if magnet is None:
            raise AppError("Torrent introuvable.")
        if magnet.get("error"):
            raise AppError((magnet["error"] or {}).get("message", "Erreur torrent"))
        return magnet.get("files") or []

    async def user_links(self, history: bool = False) -> list[dict[str, Any]]:
        data = await self.request("GET", "/v4/user/history" if history else "/v4/user/links")
        return data.get("links") or []

    async def unlock(self, link: str) -> dict[str, Any]:
        data = await self.post("/v4/link/unlock", {"link": link})
        if data.get("delayed"):
            delayed_id = data["delayed"]
            # The documented polling interval is at least five seconds.
            deadline = time.monotonic() + 600
            while time.monotonic() < deadline:
                await asyncio.sleep(5)
                progress = await self.post("/v4/link/delayed", {"id": delayed_id})
                status = int(progress.get("status") or 0)
                if status == 2 and progress.get("link"):
                    return {**data, **progress}
                if status == 3:
                    raise AppError("AllDebrid n’a pas pu générer le lien différé.")
            raise AppError("Le lien différé n’est pas disponible après 10 minutes.")
        if not data.get("link"):
            raise AppError("AllDebrid n’a pas retourné de lien direct.")
        return data


alldebrid = AllDebridProvider()
