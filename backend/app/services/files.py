from __future__ import annotations

from pathlib import PurePosixPath
from typing import Any


def safe_name(name: str) -> str:
    value = str(name or "fichier").replace("/", "_").replace("\\", "_").strip()
    value = "".join(ch for ch in value if ch >= " " and ch not in '<>:"|?*')[:240].strip()
    return value if value and value not in {".", ".."} else "fichier"


def flatten(nodes: list[dict[str, Any]], parent: str = "") -> list[dict[str, Any]]:
    result: list[dict[str, Any]] = []
    for node in nodes or []:
        name = safe_name(node.get("n", "Sans nom"))
        if isinstance(node.get("e"), list):
            folder = f"{parent}/{name}".strip("/")
            result.extend(flatten(node["e"], folder))
            continue
        link = str(node.get("l", "")).strip()
        if not link:
            continue
        result.append({
            "name": name,
            "relative_dir": parent,
            "display_path": f"{parent}/{name}".strip("/"),
            "size": int(node.get("s") or 0),
            "extension": PurePosixPath(name).suffix.lower().lstrip("."),
            "source_link": link,
        })
    return result
