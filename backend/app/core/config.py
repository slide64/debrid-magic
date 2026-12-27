from __future__ import annotations

import os
from dataclasses import dataclass


@dataclass(frozen=True)
class Settings:
    alldebrid_api_key: str = os.getenv("ALLDEBRID_API_KEY", "").strip()
    aria2_rpc_url: str = os.getenv("ARIA2_RPC_URL", "http://aria2:6800/jsonrpc").strip()
    aria2_rpc_secret: str = os.getenv("ARIA2_RPC_SECRET", "").strip()
    database_path: str = os.getenv("DATABASE_PATH", "/data/app.db").strip()
    storage_zima_data_root: str = os.getenv("STORAGE_ZIMA_DATA_ROOT", "").rstrip("/")
    storage_download_root: str = os.getenv("STORAGE_DOWNLOAD_ROOT", "").rstrip("/")
    storage_zima_media_root: str = os.getenv("STORAGE_ZIMA_MEDIA_ROOT", "").rstrip("/")
    storage_local_root: str = os.getenv("STORAGE_LOCAL_ROOT", "/storage-local").rstrip("/")
    storage_mount_root: str = os.getenv("STORAGE_MOUNT_ROOT", "/storage-mounts").rstrip("/")
    mount_rpc_url: str = os.getenv("MOUNT_RPC_URL", "").rstrip("/")
    mount_rpc_secret: str = os.getenv("MOUNT_RPC_SECRET", os.getenv("ARIA2_RPC_SECRET", "")).strip()
    storage_root: str = os.getenv("STORAGE_ROOT", "/storage").rstrip("/") or "/storage"


settings = Settings()
