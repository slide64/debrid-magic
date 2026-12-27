from __future__ import annotations

from typing import Any

import httpx

from app.core.config import settings
from app.core.errors import AppError


class AllDebridProvider:
    base_url = "https://api.alldebrid.com"

    def _headers(self) -> dict[str, str]:
        if not settings.alldebrid_api_key:
            raise AppError("La clé API AllDebrid n’est pas configurée.")
        return {
            "Authorization": f"Bearer {settings.alldebrid_api_key}",
            "User-Agent": "Bebrid-Magic/0.1",
        }

    async def post(self, path: str, data: Any = None) -> dict[str, Any]:
        async with httpx.AsyncClient(timeout=60, follow_redirects=True) as client:
            response = await client.post(
                self.base_url + path,
                headers=self._headers(),
                data=data,
            )
        try:
            payload = response.json()
        except ValueError as exc:
            raise AppError(f"Réponse AllDebrid invalide (HTTP {response.status_code}).") from exc
        if response.status_code >= 400 or payload.get("status") != "success":
            error = payload.get("error") or {}
            raise AppError(error.get("message", "Erreur AllDebrid"))
        return payload.get("data") or {}

    async def user(self) -> dict[str, Any]:
        return await self.post("/v4/user")

    async def magnets(self) -> list[dict[str, Any]]:
        data = await self.post("/v4.1/magnet/status")
        magnets = data.get("magnets") or []
        return [magnets] if isinstance(magnets, dict) else magnets

    async def magnet_files(self, magnet_id: str) -> list[dict[str, Any]]:
        data = await self.post("/v4.1/magnet/files", {"id[]": magnet_id})
        magnets = data.get("magnets") or []
        if not magnets:
            return []
        magnet = magnets[0]
        if magnet.get("error"):
            raise AppError((magnet["error"] or {}).get("message", "Erreur magnet"))
        return magnet.get("files") or []

    async def unlock(self, link: str) -> dict[str, Any]:
        data = await self.post("/v4/link/unlock", {"link": link})
        if data.get("delayed"):
            raise AppError("Le lien nécessite une génération différée.")
        if not data.get("link"):
            raise AppError("AllDebrid n’a pas retourné de lien direct.")
        return data


alldebrid = AllDebridProvider()
