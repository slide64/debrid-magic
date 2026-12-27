from __future__ import annotations

import asyncio
from typing import Any

import httpx

from app.core.config import settings
from app.core.errors import AppError


class Aria2Provider:
    def __init__(self) -> None:
        self._client: httpx.AsyncClient | None = None

    async def start(self) -> None:
        self._client = httpx.AsyncClient(timeout=httpx.Timeout(15, connect=5))

    async def close(self) -> None:
        if self._client:
            await self._client.aclose()
            self._client = None

    async def call(self, method: str, params: list[Any] | None = None) -> Any:
        rpc_params: list[Any] = []
        if settings.aria2_rpc_secret:
            rpc_params.append(f"token:{settings.aria2_rpc_secret}")
        rpc_params.extend(params or [])
        body = {"jsonrpc": "2.0", "id": "debrid-magic", "method": method, "params": rpc_params}
        try:
            if self._client:
                response = await self._client.post(settings.aria2_rpc_url, json=body)
            else:
                async with httpx.AsyncClient(timeout=15) as client:
                    response = await client.post(settings.aria2_rpc_url, json=body)
            response.raise_for_status()
            payload = response.json()
        except (httpx.HTTPError, ValueError) as exc:
            raise AppError("aria2 ne répond pas ou a renvoyé une réponse invalide.") from exc
        if "error" in payload:
            raise AppError(f"aria2 : {payload['error'].get('message', 'erreur RPC')}")
        return payload.get("result")

    async def add_uri(self, url: str, destination: str, filename: str) -> str:
        options = {
            "dir": destination, "out": filename, "continue": "true",
            "auto-file-renaming": "true", "file-allocation": "none",
            "split": "8", "max-connection-per-server": "8",
        }
        return str(await self.call("aria2.addUri", [[url], options]))

    async def downloads(self) -> list[dict[str, Any]]:
        keys = ["gid", "status", "totalLength", "completedLength", "downloadSpeed", "errorMessage", "files"]
        async def waiting_downloads():
            # Large batches may contain more than the original first 100 jobs.
            result = []
            offset = 0
            while True:
                page = await self.call("aria2.tellWaiting", [offset, 500, keys]) or []
                result.extend(page)
                if len(page) < 500:
                    return result
                offset += len(page)
                # A finite bound protects against a continuously growing queue.
                if offset >= 20000:
                    return result

        active, waiting, stopped = await asyncio.gather(
            self.call("aria2.tellActive", [keys]),
            waiting_downloads(),
            self.call("aria2.tellStopped", [0, 100, keys]),
        )
        result = {}
        for item in [*(active or []), *waiting, *(stopped or [])]:
            item = {**item, "files": [{"path": f.get("path", "")} for f in item.get("files", [])]}
            result.setdefault(item.get("gid"), item)
        return list(result.values())

    async def pause(self, gid: str) -> str:
        return str(await self.call("aria2.pause", [gid]))

    async def resume(self, gid: str) -> str:
        return str(await self.call("aria2.unpause", [gid]))

    async def remove(self, gid: str) -> str:
        return str(await self.call("aria2.remove", [gid]))

    async def remove_result(self, gid: str) -> str:
        return str(await self.call("aria2.removeDownloadResult", [gid]))


aria2 = Aria2Provider()
