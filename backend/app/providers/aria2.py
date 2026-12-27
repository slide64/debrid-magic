from __future__ import annotations

from typing import Any

import httpx

from app.core.config import settings
from app.core.errors import AppError


class Aria2Provider:
    async def call(self, method: str, params: list[Any] | None = None) -> Any:
        rpc_params: list[Any] = []
        if settings.aria2_rpc_secret:
            rpc_params.append(f"token:{settings.aria2_rpc_secret}")
        rpc_params.extend(params or [])
        body = {"jsonrpc": "2.0", "id": "bebrid-magic", "method": method, "params": rpc_params}
        async with httpx.AsyncClient(timeout=30) as client:
            response = await client.post(settings.aria2_rpc_url, json=body)
        payload = response.json()
        if "error" in payload:
            raise AppError(f"aria2 : {payload['error'].get('message', 'erreur RPC')}")
        return payload.get("result")

    async def add_uri(self, url: str, destination: str, filename: str) -> str:
        options = {
            "dir": destination,
            "out": filename,
            "continue": "true",
            "auto-file-renaming": "true",
            "file-allocation": "none",
            "split": "8",
            "max-connection-per-server": "8",
        }
        return str(await self.call("aria2.addUri", [[url], options]))

    async def downloads(self) -> list[dict[str, Any]]:
        keys = ["gid", "status", "totalLength", "completedLength", "downloadSpeed", "errorMessage", "files"]
        active = await self.call("aria2.tellActive", [keys]) or []
        waiting = await self.call("aria2.tellWaiting", [0, 100, keys]) or []
        stopped = await self.call("aria2.tellStopped", [0, 100, keys]) or []
        return [*active, *waiting, *stopped]

    async def pause(self, gid: str) -> str:
        return str(await self.call("aria2.pause", [gid]))

    async def resume(self, gid: str) -> str:
        return str(await self.call("aria2.unpause", [gid]))

    async def remove(self, gid: str) -> str:
        return str(await self.call("aria2.remove", [gid]))

    async def remove_result(self, gid: str) -> str:
        return str(await self.call("aria2.removeDownloadResult", [gid]))


aria2 = Aria2Provider()
