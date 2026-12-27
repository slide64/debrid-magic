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

# RENAME_NOREPLACE is optional at filesystem level (e.g. some FUSE mounts).
UNSUPPORTED_RENAME = {errno.EINVAL, errno.ENOSYS, errno.EOPNOTSUPP, errno.ENOTSUP}
LINK_FALLBACK = UNSUPPORTED_RENAME | {errno.EXDEV, errno.EPERM, errno.EACCES, errno.EMLINK}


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
        raise OSError(errno.ENOSYS, "Renommage sécurisé non pris en charge.")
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
        try:
            os.fsync(fd)
        except OSError as exc:
            if exc.errno not in UNSUPPORTED_RENAME:
                raise
            # Some filesystems reject fsync on directories. Request a flush
            # of the mounted filesystem instead, without masking I/O errors.
            libc = ctypes.CDLL(None, use_errno=True)
            fn = getattr(libc, "syncfs", None)
            if fn is None:
                raise
            fn.argtypes = [ctypes.c_int]
            fn.restype = ctypes.c_int
            if fn(fd):
                err = ctypes.get_errno()
                raise OSError(err, os.strerror(err), str(path))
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


def remove_verified_source(source: Path, target: Path, before: dict, protect: bool) -> None:
    try:
        sync_directory(target.parent)
        storage.guard_mounts(source)
        if before != snapshot(source, protect):
            raise AppError("Le contenu a changé pendant la copie.")
        if inventory(before) != inventory(snapshot(target)):
            raise AppError("La destination ne correspond plus à la source.")
        if source.is_dir():
            shutil.rmtree(source)
        else:
            source.unlink()
    except Exception as exc:
        # Keep the complete copy even if removing the original fails.
        raise AppError(f"Copie créée à destination ; suppression de la source non terminée : {exc}") from exc


def try_link_move(source: Path, target: Path, before: dict, protect: bool) -> bool:
    """A same-volume hard link is also atomic and non-overwriting."""
    if source.is_dir():
        return False
    try:
        os.link(source, target, follow_symlinks=False)
    except FileExistsError as exc:
        raise AppError(f"Un élément porte déjà ce nom : {target.name}") from exc
    except OSError as exc:
        if exc.errno in LINK_FALLBACK:
            return False
        raise
    try:
        # Linking changes ctime (and link count), not contents. Verify the
        # identity, mode, size and mtime of both names before unlinking.
        current = snapshot(source, protect)
        linked = snapshot(target)
        if current["."][:5] != before["."][:5] or linked["."][:5] != current["."][:5]:
            raise AppError("Le fichier a changé pendant le déplacement.")
        with open(target, "rb") as f:
            os.fsync(f.fileno())
        remove_verified_source(source, target, current, protect)
    except Exception as exc:
        raise AppError(f"Fichier lié à destination ; vérifie les deux emplacements : {exc}") from exc
    return True


def exclusive_copy(source: Path, target: Path, before: dict, protect: bool) -> dict:
    """Copy without overwriting even when atomic rename/hardlinks are absent.

    Reserve each new name exclusively. On failure roll back only entries
    created by this operation; never recursively delete an unknown directory.
    The original is never removed here.
    """
    created = []
    directories = []
    try:
        for relative, info in sorted(before.items(), key=lambda item: len(Path(item[0]).parts)):
            src, dst = source / relative, target / relative
            if stat.S_ISDIR(info[2]):
                dst.mkdir(mode=0o700, exist_ok=False)
                created.append((dst, identity(dst), True))
                directories.append((src, dst))
            else:
                # O_NOFOLLOW protects against a last-component symlink
                # introduced after the source snapshot.
                with os.fdopen(os.open(src, os.O_RDONLY | os.O_NOFOLLOW), "rb") as reader:
                    opened = os.fstat(reader.fileno())
                    if not stat.S_ISREG(opened.st_mode) or (opened.st_dev, opened.st_ino) != info[:2]:
                        raise AppError("Le fichier source a changé.")
                    with dst.open("xb") as writer:
                        st = os.fstat(writer.fileno())
                        created.append((dst, (st.st_dev, st.st_ino), False))
                        shutil.copyfileobj(reader, writer, length=1024 * 1024)
                        writer.flush()
                        shutil.copystat(src, dst, follow_symlinks=False)
                        os.fsync(writer.fileno())
        for src, dst in reversed(directories):
            shutil.copystat(src, dst, follow_symlinks=False)
            sync_directory(dst)
        copied = snapshot(target)
        if inventory(before) != inventory(copied) or before != snapshot(source, protect):
            raise AppError("La copie ne correspond pas à la source ou la source a changé.")
        return copied
    except Exception as exc:
        remaining = False
        for path, key, is_dir in reversed(created):
            try:
                if identity(path) == key:
                    path.rmdir() if is_dir else path.unlink()
                else:
                    remaining = True
            except FileNotFoundError:
                pass
            except OSError:
                remaining = True
        if isinstance(exc, FileExistsError):
            raise AppError(f"Un élément porte déjà ce nom : {target.name}. La source est conservée.") from exc
        suffix = " Une copie partielle peut rester à destination." if remaining else ""
        raise AppError(f"Copie impossible : {exc}. La source est conservée.{suffix}") from exc


def compatible_move(source: Path, target: Path, before: dict, protect: bool) -> None:
    # Check containment here too: EINVAL can also mean a directory is being
    # moved into itself. Never treat that condition as a copy opportunity.
    if source.is_dir() and contains(source, target.parent):
        raise AppError("Impossible de déplacer un dossier dans lui-même ou un sous-dossier.")
    if try_link_move(source, target, before, protect):
        return
    exclusive_copy(source, target, before, protect)
    remove_verified_source(source, target, before, protect)


def move_entry(source: Path, target: Path, protect: bool) -> None:
    storage.guard_mounts(source)
    if source.is_dir() and contains(source, target.parent):
        raise AppError("Impossible de déplacer un dossier dans lui-même ou un sous-dossier.")
    before = snapshot(source, protect)
    try:
        rename_noreplace(source, target)
        return
    except OSError as exc:
        if exc.errno in UNSUPPORTED_RENAME:
            compatible_move(source, target, before, protect)
            return
        if exc.errno != errno.EXDEV:
            raise

    # Cross-device: retain atomic publication when supported by the
    # destination filesystem; otherwise use the exclusive-copy fallback.
    with tempfile.TemporaryDirectory(prefix=".debrid-move-", dir=target.parent) as temp:
        probe = Path(temp) / "probe"
        probe.touch(exist_ok=False)
        try:
            rename_noreplace(probe, Path(temp) / "probe-renamed")
        except OSError as exc:
            if exc.errno in UNSUPPORTED_RENAME or exc.errno == errno.EXDEV:
                compatible_move(source, target, before, protect)
                return
            raise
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
        try:
            rename_noreplace(staged, target)
        except OSError as exc:
            if exc.errno not in UNSUPPORTED_RENAME:
                raise
            exclusive_copy(staged, target, copied, False)
        remove_verified_source(source, target, before, protect)
