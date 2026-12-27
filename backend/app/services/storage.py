from __future__ import annotations

import os
import shutil
from pathlib import Path, PurePosixPath

from app.core.config import settings
from app.core.errors import AppError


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
        target = (self.root / self.normalize(relative)).resolve()

        if target != self.root and self.root not in target.parents:
            raise AppError("Chemin interdit.")

        return target

    def _relative(self, path: Path) -> str:
        return path.relative_to(self.root).as_posix()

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
        try:
            with os.scandir(target) as children:
                for item in children:
                    try:
                        # Do not present symlinks as ordinary directories/files.
                        if item.is_symlink():
                            continue
                        is_dir = item.is_dir(follow_symlinks=False)
                        if only_folders and not is_dir:
                            continue
                        entry = {
                            "name": item.name,
                            "path": self._relative(Path(item.path)),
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
        if not parts or raw.startswith("/") or ".." in parts or "\x00" in raw:
            raise AppError("Chemin de modification invalide ou racine protégée.")
        return self.resolve("/".join(parts[:-1])) / parts[-1]

    def create_directory(self, parent: str, name: str) -> str:
        clean_name = self._safe_name(name)
        parent_path = self.resolve(parent)

        if not parent_path.exists() or not parent_path.is_dir():
            raise AppError("Dossier parent introuvable.")

        target = parent_path / clean_name

        try:
            target.mkdir(parents=False, exist_ok=False)
        except FileExistsError as exc:
            raise AppError("Un élément porte déjà ce nom.") from exc
        except PermissionError as exc:
            raise AppError("Création refusée par les permissions.") from exc

        return self._relative(target)

    def rename(self, relative: str, new_name: str) -> str:
        clean_name = self._safe_name(new_name)
        source = self.entry_path(relative)

        if source == self.root:
            raise AppError("La racine ne peut pas être renommée.")
        if not source.exists() and not source.is_symlink():
            raise AppError("Élément introuvable.")

        destination = source.parent / clean_name

        if destination.exists() or destination.is_symlink():
            raise AppError("Un élément porte déjà ce nom.")

        try:
            source.rename(destination)
        except PermissionError as exc:
            raise AppError("Renommage refusé par les permissions.") from exc

        return self._relative(destination)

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
                if recursive:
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
