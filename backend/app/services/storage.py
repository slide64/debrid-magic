from __future__ import annotations

import os
import re
import shutil
from pathlib import Path, PurePosixPath

from app.core.config import settings
from app.core.errors import AppError
from app.services.locations import get_location, location_root, zima_safe


class StorageService:
    @property
    def root(self) -> Path:
        return Path(settings.storage_root).resolve()

    def normalize(self, relative: str) -> str:
        parts = [
            part
            for part in PurePosixPath(
                "/" + str(relative or "")
            ).parts
            if part not in {"/", ".", ".."}
        ]
        return "/".join(parts)

    def resolve(self, relative: str) -> Path:
        normalized = self.normalize(relative)
        first, _, tail = normalized.partition("/")
        root = self.root
        zima = False
        if re.fullmatch(r"@[0-9a-f]{32}", first):
            row = get_location(first[1:])
            root = location_root(row)
            zima = row["kind"] == "local" and row["source"].startswith("zima_")
            normalized = tail
        target = (root / normalized).resolve()
        if not target.is_relative_to(root) or (zima and not zima_safe(target)):
            raise AppError("Chemin interdit.")
        return target

    def is_zima(self, relative: str) -> bool:
        first = self.normalize(relative).partition("/")[0]
        return bool(re.fullmatch(r"@[0-9a-f]{32}", first) and get_location(first[1:])["source"].startswith("zima_"))

    @staticmethod
    def child(parent: str, name: str) -> str:
        return "/".join(x for x in (parent, name) if x)

    @staticmethod
    def _safe_name(name: str) -> str:
        clean = str(name or "").strip()

        if (
            not clean
            or clean in {".", ".."}
            or "/" in clean
            or "\\" in clean
            or "\x00" in clean
        ):
            raise AppError("Nom invalide.")

        return clean

    def list_entries(self, relative: str = "", only_folders: bool = False) -> dict:
        target = self.resolve(relative)
        if not target.is_dir():
            raise AppError("Dossier introuvable.")

        entries = []
        is_zima = self.is_zima(relative)
        try:
            with os.scandir(target) as children:
                for item in children:
                    try:
                        # Do not present symlinks as ordinary directories/files.
                        if item.is_symlink() or (is_zima and not zima_safe(Path(item.path))):
                            continue
                        is_dir = item.is_dir(follow_symlinks=False)
                        if only_folders and not is_dir:
                            continue
                        entry = {
                            "name": item.name,
                            "path": self.child(self.normalize(relative), item.name),
                            "type": "directory" if is_dir else "file",
                        }
                        if not only_folders:
                            stat = item.stat(follow_symlinks=False)
                            entry.update(
                                size=0 if is_dir else int(stat.st_size),
                                modified=int(stat.st_mtime),
                                extension="" if is_dir else Path(item.name).suffix.lower().lstrip("."),
                            )
                        entries.append(entry)
                    except (FileNotFoundError, PermissionError):
                        continue
        except PermissionError as exc:
            raise AppError("Accès refusé à ce dossier.") from exc

        entries.sort(key=lambda item: (item["type"] != "directory", item["name"].casefold()))
        return {"path": self.normalize(relative), "entries": entries,
                "folders": [entry for entry in entries if entry["type"] == "directory"]}

    def list_directories(self, relative: str = "") -> dict:
        data = self.list_entries(relative, only_folders=True)
        return {"path": data["path"], "folders": data["folders"]}

    def entry_path(self, relative: str) -> Path:
        # Resolve the parent but not its last component: deleting a symlink
        # must never delete the file it points to.
        raw = str(relative or "")
        parts = PurePosixPath(raw).parts
        if (not parts or raw.startswith("/") or ".." in parts or "\x00" in raw
                or (len(parts) == 1 and re.fullmatch(r"@[0-9a-f]{32}", parts[0]))):
            raise AppError("Chemin de modification invalide ou racine protégée.")
        target = self.resolve("/".join(parts[:-1])) / parts[-1]
        if self.is_zima(relative) and not zima_safe(target):
            raise AppError("Dossier système protégé.")
        return target

    def create_directory(self, parent: str, name: str) -> str:
        clean_name = self._safe_name(name)
        parent_path = self.resolve(parent)

        if not parent_path.exists() or not parent_path.is_dir():
            raise AppError("Dossier parent introuvable.")

        if not self.normalize(parent) and re.fullmatch(r"@[0-9a-f]{32}", clean_name):
            raise AppError("Nom réservé aux stockages.")
        target = parent_path / clean_name
        if self.is_zima(parent) and not zima_safe(target):
            raise AppError("Dossier système protégé.")

        try:
            target.mkdir(parents=False, exist_ok=False)
        except FileExistsError as exc:
            raise AppError("Un élément porte déjà ce nom.") from exc
        except PermissionError as exc:
            raise AppError("Création refusée par les permissions.") from exc

        return self.child(self.normalize(parent), clean_name)

    def rename(self, relative: str, new_name: str) -> str:
        clean_name = self._safe_name(new_name)
        source = self.entry_path(relative)

        if source == self.root:
            raise AppError("La racine ne peut pas être renommée.")
        if not source.exists() and not source.is_symlink():
            raise AppError("Élément introuvable.")

        if source.parent == self.root and re.fullmatch(r"@[0-9a-f]{32}", clean_name):
            raise AppError("Nom réservé aux stockages.")
        if not source.is_symlink() and source.is_dir():
            self.guard_mounts(source)
        destination = source.parent / clean_name
        if self.is_zima(relative) and not zima_safe(destination):
            raise AppError("Dossier système protégé.")

        if destination.exists() or destination.is_symlink():
            raise AppError("Un élément porte déjà ce nom.")

        try:
            source.rename(destination)
        except PermissionError as exc:
            raise AppError("Renommage refusé par les permissions.") from exc

        return self.child("/".join(PurePosixPath(relative).parts[:-1]), clean_name)

    @staticmethod
    def guard_mounts(target: Path) -> None:
        try:
            lines = Path("/proc/self/mountinfo").read_text().splitlines()
        except OSError as exc:
            raise AppError("Impossible de vérifier les points de montage.") from exc
        for line in lines:
            fields = line.split(" - ", 1)[0].split()
            if len(fields) < 5:
                continue
            mountpoint = Path(re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), fields[4]))
            if mountpoint == target or target in mountpoint.parents:
                raise AppError("Ce dossier est un point de montage ou contient un volume monté. Suppression refusée.")

    def delete(self, relative: str, recursive: bool = False) -> None:
        target = self.entry_path(relative)

        if target == self.root:
            raise AppError("La racine ne peut pas être supprimée.")
        if not target.exists() and not target.is_symlink():
            raise AppError("Élément introuvable.")

        try:
            if target.is_symlink():
                target.unlink()
            elif target.is_dir():
                self.guard_mounts(target)
                if recursive:
                    if self.is_zima(relative):
                        for directory, dirs, files in os.walk(target, followlinks=False):
                            if any(not zima_safe(Path(directory) / name) for name in (*dirs, *files)):
                                raise AppError("Ce dossier contient des données système protégées.")
                    shutil.rmtree(target)
                else:
                    target.rmdir()
            else:
                target.unlink()
        except OSError as exc:
            if target.is_dir() and not recursive:
                raise AppError(
                    "Le dossier n’est pas vide. Confirme la suppression récursive."
                ) from exc
            raise AppError(f"Suppression impossible : {exc}") from exc


storage = StorageService()
