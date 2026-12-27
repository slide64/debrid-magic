"""Non-overwriting moves between registered local storage locations."""
from __future__ import annotations

import ctypes
import errno
import os
import re
import shutil
import stat
import tempfile
from pathlib import Path, PurePosixPath

from app.core.errors import AppError
from app.services.locations import get_location, list_locations, location_root, zima_safe
from app.services.storage import storage


def named_path(path: str) -> dict:
    parts = PurePosixPath(path).parts
    if (not parts or not re.fullmatch(r"@[0-9a-f]{32}", parts[0])
            or path.startswith("/") or ".." in parts or "\x00" in path):
        raise AppError("Choisis un chemin dans un stockage local nommé.")
    row = get_location(parts[0][1:])
    if row["kind"] != "local":
        raise AppError("Seuls les stockages locaux sont autorisés.")
    return row


def identity(path: Path) -> tuple[int, int]:
    info = path.stat(follow_symlinks=False)
    return info.st_dev, info.st_ino


def contains(parent: Path, child: Path) -> bool:
    """Also recognize aliases of the same volume exposed via separate binds."""
    if parent == child or parent in child.parents:
        return True
    key = identity(parent)
    for candidate in (child, *child.parents):
        try:
            if identity(candidate) == key:
                return True
        except FileNotFoundError:
            continue
    return False


def rename_noreplace(source: Path, target: Path) -> None:
    # Linux Docker: atomically refuse an existing destination, including
    # dangling symlinks. Never fall back to an overwriting os.rename.
    libc = ctypes.CDLL(None, use_errno=True)
    fn = getattr(libc, "renameat2", None)
    if fn is None:
        raise AppError("Le système ne permet pas un déplacement sans écrasement.")
    fn.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    fn.restype = ctypes.c_int
    if fn(-100, os.fsencode(source), -100, os.fsencode(target), 1):
        err = ctypes.get_errno()
        if err == errno.EEXIST:
            raise AppError(f"Un élément porte déjà ce nom : {target.name}")
        raise OSError(err, os.strerror(err), str(source), str(target))


def snapshot(root: Path, protect: bool = False) -> dict:
    """Do not traverse links, nested mounts or special files."""
    result = {}
    pending = [root]
    while pending:
        path = pending.pop()
        info = path.lstat()
        if protect and not zima_safe(path):
            raise AppError("Ce dossier contient des données système protégées.")
        if not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
            raise AppError("Les liens symboliques et fichiers spéciaux ne peuvent pas être déplacés.")
        result[str(path.relative_to(root))] = (
            info.st_dev, info.st_ino, info.st_mode, info.st_size,
            info.st_mtime_ns, info.st_ctime_ns,
        )
        if stat.S_ISDIR(info.st_mode):
            pending.extend(path.iterdir())
    return result


def plan_moves(paths: list[str], destination: str) -> list[tuple[str, Path, Path, bool]]:
    dest_row = named_path(destination)
    parent = storage.resolve(destination)
    if not parent.is_dir():
        raise AppError("Dossier de destination introuvable.")
    unique = {}
    for path in paths:
        row = named_path(path)
        source = storage.entry_path(path)
        if source.is_symlink() or not (source.is_file() or source.is_dir()):
            raise AppError(f"Élément introuvable ou non autorisé : {source.name}")
        unique.setdefault(identity(source), (path, source, row["source"].startswith("zima_")))
    sources = list(unique.values())
    # If a folder and its descendants are selected, move the folder only,
    # including when the same physical volume has multiple named aliases.
    sources = [(p, s, z) for p, s, z in sources if not any(
        other != s and other.is_dir() and contains(other, s) for _, other, _ in sources)]
    registered = [location_root(row) for row in list_locations()
                  if row["id"] != "default" and row["kind"] == "local" and row["available"]]
    result = []
    names = set()
    for path, source, protect in sources:
        storage.guard_mounts(source)
        if source.is_dir():
            if any(contains(source, root) for root in registered):
                raise AppError("Ce dossier contient un stockage nommé. Retire d’abord ce stockage de la liste.")
            if contains(source, parent):
                raise AppError("Impossible de déplacer un dossier dans lui-même ou un sous-dossier.")
        target = parent / source.name
        if dest_row["source"].startswith("zima_") and not zima_safe(target):
            raise AppError("Destination système protégée.")
        if target.exists() or target.is_symlink() or source.name in names:
            raise AppError(f"Un élément porte déjà ce nom à destination : {source.name}")
        names.add(source.name)
        result.append((path, source, target, protect))
    return result


def sync_directory(path: Path) -> None:
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def copy_file(source, target):
    shutil.copy2(source, target, follow_symlinks=False)
    with open(target, "rb") as f:
        os.fsync(f.fileno())
    return target


def inventory(tree: dict) -> dict:
    return {path: (stat.S_IFMT(info[2]), info[3] if stat.S_ISREG(info[2]) else None)
            for path, info in tree.items()}


def move_entry(source: Path, target: Path, protect: bool) -> None:
    storage.guard_mounts(source)
    before = snapshot(source, protect)
    try:
        rename_noreplace(source, target)
        return
    except OSError as exc:
        if exc.errno != errno.EXDEV:
            raise
    # Cross-device: copy into a private staging directory on the destination
    # filesystem. Publish only a complete copy; never delete the source on
    # copy failure or an overwrite conflict.
    with tempfile.TemporaryDirectory(prefix=".debrid-move-", dir=target.parent) as temp:
        staged = Path(temp) / "payload"
        if source.is_dir():
            shutil.copytree(source, staged, symlinks=True, copy_function=copy_file)
        else:
            copy_file(source, staged)
        copied = snapshot(staged)
        if inventory(before) != inventory(copied) or before != snapshot(source, protect):
            raise AppError("Le contenu a changé pendant la copie. La source est conservée.")
        for path, info in copied.items():
            if stat.S_ISDIR(info[2]):
                sync_directory(staged / path)
        rename_noreplace(staged, target)
        try:
            sync_directory(target.parent)
            storage.guard_mounts(source)
            if before != snapshot(source, protect):
                raise AppError("Le contenu a changé pendant la copie.")
            if source.is_dir():
                shutil.rmtree(source)
            else:
                source.unlink()
        except Exception as exc:
            # The full copy is already at its final destination. Keep it even
            # when deleting the original cannot finish.
            raise AppError(f"Copie créée à destination ; suppression de la source non terminée : {exc}") from exc
