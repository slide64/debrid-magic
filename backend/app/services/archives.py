"""Extract regular files only, into newly reserved directories on named storage."""
from __future__ import annotations

import bz2
import ctypes as C
import ctypes.util
import gzip
import lzma
import os
import re
import shutil
import stat
from pathlib import Path

from app.core.errors import AppError
from app.services.locations import zima_safe
from app.services.moves import identity, named_path, sync_directory
from app.services.storage import storage

CHUNK = 1024 * 1024
MAX_ENTRIES = 100_000
RESERVE = 64 * 1024 * 1024
SUFFIXES = (
    (".tar.gz", "tar"), (".tar.bz2", "tar"), (".tar.xz", "tar"),
    (".tar.zst", "tar"), (".tgz", "tar"), (".tbz2", "tar"),
    (".tbz", "tar"), (".txz", "tar"), (".tzst", "tar"),
    (".tar", "tar"), (".zip", "zip"), (".7z", "7zip"), (".rar", "rar"),
    (".gz", "gzip"), (".bz2", "bzip2"), (".xz", "xz"),
)
PART_RAR = re.compile(r"^(.+)\.part(\d+)\.rar$", re.I)
PART_SPLIT = re.compile(r"^(.+)\.(7z|zip)\.(\d{3,})$", re.I)
PART_OLD_RAR = re.compile(r"^(.+)\.r(\d{2})$", re.I)


def split_name(name: str):
    """Return output directory name and archive format, or None."""
    for regex, fmt in ((PART_RAR, "rar"), (PART_SPLIT, None), (PART_OLD_RAR, "rar")):
        m = regex.fullmatch(name)
        if m:
            return m[1], fmt or ("7zip" if m[2].lower() == "7z" else "zip")
    for suffix, fmt in SUFFIXES:
        if name.lower().endswith(suffix) and len(name) > len(suffix):
            return name[:-len(suffix)], fmt
    return None


def regular(path: Path) -> bool:
    return path.is_file() and not path.is_symlink()


def collect_numbered(parent: Path, pattern, first: int) -> list[Path]:
    parts = {}
    for item in parent.iterdir():
        match = pattern.fullmatch(item.name)
        if match:
            number = int(match[1])
            if number in parts or not regular(item):
                raise AppError("Volumes d’archive ambigus ou non autorisés.")
            parts[number] = item
    if not parts or sorted(parts) != list(range(first, first + len(parts))):
        raise AppError("Archive en plusieurs parties : un volume manque.")
    return [parts[n] for n in sorted(parts)]


def archive_parts(path: Path) -> tuple[str, str, list[Path]]:
    if not regular(path):
        raise AppError("Archive absente ou non autorisée.")
    info = split_name(path.name)
    if not info:
        raise AppError("Format d’archive non pris en charge.")
    stem, fmt = info
    parent = path.parent
    if PART_RAR.fullmatch(path.name):
        parts = collect_numbered(parent, re.compile(re.escape(stem) + r"\.part(\d+)\.rar", re.I), 1)
    elif m := PART_SPLIT.fullmatch(path.name):
        parts = collect_numbered(parent, re.compile(re.escape(stem + "." + m[2]) + r"\.(\d{3,})", re.I), 1)
    elif fmt == "rar":
        main = [item for item in parent.iterdir() if item.name.casefold() == (stem + ".rar").casefold()]
        if len(main) != 1 or not regular(main[0]):
            raise AppError("Le premier volume .rar manque.")
        pattern = re.compile(re.escape(stem) + r"\.r(\d{2})", re.I)
        more = any(pattern.fullmatch(item.name) for item in parent.iterdir())
        parts = main + (collect_numbered(parent, pattern, 0) if more else [])
    else:
        parts = [path]
    if path not in parts:
        raise AppError("Volume d’archive inaccessible.")
    storage._safe_name(stem)
    if stem != stem.strip():
        raise AppError("Nom d’archive invalide.")
    for part in parts:
        storage.guard_mounts(part)
    return stem, fmt, parts


def plan_extractions(paths: list[str], destination: str):
    row = named_path(destination)
    parent = storage.resolve(destination)
    protect = row["source"].startswith("zima_")
    if not parent.is_dir():
        raise AppError("Dossier de destination introuvable.")
    seen = set()
    names = set()
    plans = []
    for path in paths:
        source_row = named_path(path)
        source = storage.entry_path(path)
        stem, fmt, parts = archive_parts(source)
        if source_row["source"].startswith("zima_") and any(not zima_safe(part) for part in parts):
            raise AppError("Volume système protégé.")
        group = tuple(identity(part) for part in parts)
        if group in seen:
            continue
        seen.add(group)
        target = parent / stem
        if protect and not zima_safe(target):
            raise AppError("Destination système protégée.")
        # Case-fold also rejects ambiguous names on case-insensitive disks.
        if target.exists() or target.is_symlink() or stem.casefold() in names:
            raise AppError(f"Un dossier ou fichier porte déjà ce nom : {stem}")
        names.add(stem.casefold())
        plans.append((path, parts, fmt, target, protect))
    return plans


class ArchiveReader:
    """libarchive streaming reader: never calls its disk extraction API."""
    def __init__(self, parts: list[Path], fmt: str):
        try:
            self.lib = C.CDLL(ctypes.util.find_library("archive") or "libarchive.so.13")
        except OSError as exc:
            raise AppError("Bibliothèque de décompression absente. Reconstruis l’image Docker.") from exc
        lib = self.lib
        def bind(name, result, *args):
            f = getattr(lib, name)
            f.restype, f.argtypes = result, list(args)
            return f
        ptr = C.c_void_p
        char = C.c_char_p
        self.new = bind("archive_read_new", ptr)
        self.free = bind("archive_read_free", C.c_int, ptr)
        self.error = bind("archive_error_string", char, ptr)
        self.next = bind("archive_read_next_header", C.c_int, ptr, C.POINTER(ptr))
        self.read = bind("archive_read_data", C.c_ssize_t, ptr, ptr, C.c_size_t)
        self.open = bind("archive_read_open_filenames", C.c_int, ptr, C.POINTER(char), C.c_size_t)
        self.pathname = bind("archive_entry_pathname_utf8", char, ptr)
        self.pathname_native = bind("archive_entry_pathname", char, ptr)
        self.filetype = bind("archive_entry_filetype", C.c_uint, ptr)
        self.symlink = bind("archive_entry_symlink", char, ptr)
        self.hardlink = bind("archive_entry_hardlink", char, ptr)
        self.encrypted = bind("archive_entry_is_encrypted", C.c_int, ptr)
        self.size = bind("archive_entry_size", C.c_int64, ptr)
        self.size_set = bind("archive_entry_size_is_set", C.c_int, ptr)
        self.handle = self.new()
        if not self.handle:
            raise AppError("Impossible d’initialiser la décompression.")
        try:
            # Debian libarchive implements these filters directly; no shell
            # commands or archive-supplied paths are executed.
            for f in ("gzip", "bzip2", "xz", "zstd", "lzma"):
                bind("archive_read_support_filter_" + f, C.c_int, ptr)(self.handle)
            for form in (("rar","rar5") if fmt == "rar" else (fmt,)):
                self.check(bind("archive_read_support_format_" + form, C.c_int, ptr)(self.handle))
            self.filenames = (char * (len(parts) + 1))(*(os.fsencode(p) for p in parts), None)
            self.check(self.open(self.handle, self.filenames, CHUNK))
        except BaseException:
            self.free(self.handle)
            self.handle = None
            raise

    def check(self, code):
        if code != 0:
            raw = self.error(self.handle) or "Archive invalide ou incomplète.".encode()
            raise AppError(raw.decode("utf-8", "replace"))

    def close(self):
        if self.handle:
            self.free(self.handle)
            self.handle = None

    def entries(self):
        entry = C.c_void_p()
        while True:
            status = self.next(self.handle, C.byref(entry))
            if status == 1:  # ARCHIVE_EOF
                return
            self.check(status)
            raw = self.pathname(entry) or self.pathname_native(entry)
            if raw is None:
                raise AppError("Nom de fichier illisible dans l’archive.")
            if self.encrypted(entry) > 0:
                raise AppError("Archive protégée par mot de passe non prise en charge.")
            if self.symlink(entry) is not None or self.hardlink(entry) is not None:
                raise AppError("Les liens symboliques et physiques sont interdits dans les archives.")
            kind = self.filetype(entry)
            if kind not in (stat.S_IFDIR, stat.S_IFREG):
                raise AppError("L’archive contient un type de fichier non autorisé.")
            length = self.size(entry) if self.size_set(entry) else None
            try:
                name = raw.decode("utf-8")
            except UnicodeDecodeError as exc:
                raise AppError("Nom de fichier non décodable dans l’archive.") from exc
            yield name, kind == stat.S_IFDIR, length

    def chunks(self):
        buffer = C.create_string_buffer(CHUNK)
        while True:
            count = self.read(self.handle, buffer, len(buffer))
            if count == 0:
                return
            if count < 0:
                self.check(count)
            yield buffer.raw[:count]


def safe_relative(name: str, directory: bool) -> tuple[str, ...]:
    if not name or "\x00" in name or "\\" in name or name.startswith("/") or re.match(r"^[A-Za-z]:", name):
        raise AppError("Chemin interdit dans l’archive.")
    parts = tuple(p for p in name.split("/") if p not in {"", "."})
    if ".." in parts or len(parts) > 128 or any(":" in p for p in parts):
        raise AppError("Chemin interdit dans l’archive.")
    if not parts and not directory:
        raise AppError("Nom de fichier vide dans l’archive.")
    return parts


def source_stamp(path: Path):
    info = path.lstat()
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def extract_archive(parts: list[Path], fmt: str, target: Path, protect: bool) -> None:
    stamps = [source_stamp(p) for p in parts]
    if not all(regular(p) for p in parts):
        raise AppError("Un volume d’archive n’est plus accessible.")
    # Reserve the final directory exclusively. No renameat2 dependency on
    # ZimaOS's filesystems; existing data is never merged or overwritten.
    created = []
    directories = {}
    files = set()
    entry_count = 0
    written = 0
    budget = max(0, shutil.disk_usage(target.parent).free - RESERVE)
    next_check = 0

    def record(path, is_dir):
        key = identity(path)
        created.append((path, key, is_dir))
        if len(created) > MAX_ENTRIES:
            raise AppError("L’archive contient trop d’éléments.")
        return key

    def check_directory(path):
        if path.is_symlink() or identity(path) != directories[path]:
            raise AppError("Le dossier de destination a changé pendant la décompression.")

    def make_directory(parts):
        current = target
        check_directory(current)
        for part in parts:
            current = current / part
            if protect and not zima_safe(current):
                raise AppError("L’archive contient un chemin système protégé.")
            if current not in directories:
                current.mkdir(exist_ok=False)
                directories[current] = record(current, True)
            check_directory(current)
        return current

    def write_entry(name, directory, length, chunks):
        nonlocal entry_count, written, next_check
        entry_count += 1
        if entry_count > MAX_ENTRIES:
            raise AppError("L’archive contient trop d’éléments.")
        rel = safe_relative(name, directory)
        if directory:
            make_directory(rel)
            return
        if length is not None and (length < 0 or length > budget - written):
            raise AppError("Espace disque insuffisant pour décompresser l’archive.")
        parent = make_directory(rel[:-1])
        dst = parent / rel[-1]
        if protect and not zima_safe(dst):
            raise AppError("L’archive contient un chemin système protégé.")
        if dst in files:
            raise AppError("L’archive contient plusieurs fichiers portant le même nom.")
        count = 0
        with dst.open("xb") as writer:
            record(dst, False)
            files.add(dst)
            for chunk in chunks:
                if written + len(chunk) > budget:
                    raise AppError("Espace disque insuffisant.")
                if written >= next_check:
                    if shutil.disk_usage(target.parent).free < RESERVE + len(chunk):
                        raise AppError("Espace disque insuffisant.")
                    next_check = written + 64 * CHUNK
                writer.write(chunk)
                count += len(chunk)
                written += len(chunk)
            if length is not None and count != length:
                raise AppError("Archive incomplète ou corrompue.")
            writer.flush()
            os.fsync(writer.fileno())

    try:
        target.mkdir(exist_ok=False)
        directories[target] = record(target, True)
        if fmt in {"gzip","bzip2","xz"}:
            opener = {"gzip":gzip.open,"bzip2":bz2.open,"xz":lzma.open}[fmt]
            with opener(parts[0], "rb") as reader:
                write_entry(target.name, False, None, iter(lambda: reader.read(CHUNK), b""))
        else:
            reader = ArchiveReader(parts, fmt)
            try:
                for name, directory, length in reader.entries():
                    write_entry(name, directory, length, reader.chunks())
            finally:
                reader.close()
        if stamps != [source_stamp(p) for p in parts]:
            raise AppError("L’archive a changé pendant la décompression.")
        for path in sorted(directories, key=lambda p: len(p.parts), reverse=True):
            check_directory(path)
            sync_directory(path)
        sync_directory(target.parent)
    except Exception as exc:
        remaining = False
        for path, key, directory in reversed(created):
            try:
                if identity(path) == key:
                    path.rmdir() if directory else path.unlink()
                else:
                    remaining = True
            except FileNotFoundError:
                pass
            except OSError:
                remaining = True
        if isinstance(exc, FileExistsError):
            message = "Un élément porte déjà ce nom. Aucun fichier existant n’a été écrasé."
        else:
            message = str(exc)
        raise AppError(message + " L’archive originale est conservée." +
                       (" Une extraction partielle peut rester à destination." if remaining else "")) from exc
