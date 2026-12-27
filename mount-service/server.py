"""Private, narrowly scoped SMB/NFS mount broker. No shell or Docker socket."""
from __future__ import annotations

import hmac
import ipaddress
import json
import os
import re
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path, PurePosixPath

ROOT = Path("/storage-mounts")
CONFIG = Path("/config")
SECRET = os.environ.get("MOUNT_RPC_SECRET", "")
LOCK = threading.Lock()


def clean(value, max_length=1024):
    if not isinstance(value, str) or len(value) > max_length or any(ord(c) < 32 or ord(c) == 127 for c in value):
        raise ValueError("Paramètre de montage invalide.")
    return value


def validate(data):
    kind = clean(data.get("kind"), 10)
    host = clean(data.get("server", ""), 253).strip()
    try:
        # IPv4 and hostnames; IPv6 needs different syntax for NFS and CIFS.
        ipaddress.IPv4Address(host)
    except ValueError:
        if not re.fullmatch(r"[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?", host):
            raise ValueError("Serveur invalide : adresse IPv4 ou nom DNS uniquement.")
    share = clean(data.get("share", "")).strip()
    version = clean(data.get("version", "default"), 12)
    result = {"kind": kind, "server": host, "share": share, "version": version}
    if kind == "smb":
        if not share or share in {".", ".."} or any(c in share for c in "/\\"):
            raise ValueError("Indique uniquement le nom du partage SMB.")
        if version not in {"default", "3.1.1", "3.0", "2.1"}:
            raise ValueError("Version SMB non prise en charge.")
        for key in ("username", "password", "domain"):
            result[key] = clean(data.get(key, ""))
        if result["username"].startswith((" ", "\t")) or result["domain"].startswith((" ", "\t")) or result["password"].startswith((" ", "\t")):
            raise ValueError("Identifiants commençant par une espace non pris en charge.")
        if not result["username"] and (result["password"] or result["domain"]):
            raise ValueError("Indique le nom d'utilisateur SMB.")
    elif kind == "nfs":
        if not share.startswith("/") or ".." in PurePosixPath(share).parts:
            raise ValueError("Indique le chemin absolu de l'export NFS.")
        if version not in {"default", "4.1", "4", "3"}:
            raise ValueError("Version NFS non prise en charge.")
    else:
        raise ValueError("Protocole inconnu.")
    return result


def mount_rows():
    for line in Path("/proc/self/mountinfo").read_text().splitlines():
        left, right = line.split(" - ", 1)
        fields = left.split()
        name = re.sub(r"\\([0-7]{3})", lambda match: chr(int(match[1], 8)), fields[4])
        yield name, right.split()[0], fields[6:]


def mounted(target):
    return next((kind for name, kind, _ in mount_rows() if name == str(target)), None)


def checked_run(args, timeout=40):
    try:
        result = subprocess.run(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                timeout=timeout, check=False)
    except subprocess.TimeoutExpired:
        raise ValueError("Délai de montage dépassé. Vérifie le serveur et le réseau.") from None
    if result.returncode:
        raise ValueError("Montage ou démontage refusé. Vérifie le partage, les droits et la version du protocole.")


def target_for(id):
    if not re.fullmatch(r"[0-9a-f]{32}", id):
        raise ValueError("Identifiant invalide.")
    return ROOT / id


def configure_mount(id, data):
    target = target_for(id)
    expected = {"cifs", "smb3"} if data["kind"] == "smb" else {"nfs", "nfs4"}
    current = mounted(target)
    if current:
        if current not in expected:
            raise ValueError("Un montage incompatible existe déjà.")
        return
    if not any(name == str(ROOT) and any(x.startswith("shared:") for x in options)
               for name, _, options in mount_rows()):
        raise ValueError("Le dossier de montage n'est pas partagé (rshared) sur l'hôte.")
    if target.is_symlink() or (target.exists() and (not target.is_dir() or any(target.iterdir()))):
        raise ValueError("Point de montage non vide ou invalide.")
    # Unmounted fallback must not be writable by aria2 (its DAC override is dropped).
    target.mkdir(mode=0o000, exist_ok=True)
    target.chmod(0o000)
    if data["kind"] == "smb":
        options = ["rw", "nosuid", "nodev", "noexec", "uid=0", "gid=0", "file_mode=0644", "dir_mode=0755"]
        if data["version"] != "default":
            options.append("vers=" + data["version"])
        source = "//" + data["server"] + "/" + data["share"]
        if data["username"]:
            with tempfile.NamedTemporaryFile(mode="w", dir="/run", encoding="utf-8") as credentials:
                credentials.write("username=" + data["username"] + "\npassword=" + data["password"] + "\n")
                if data["domain"]:
                    credentials.write("domain=" + data["domain"] + "\n")
                credentials.flush()
                checked_run(["mount", "-t", "cifs", source, str(target), "-o", ",".join(options + ["credentials=" + credentials.name])])
        else:
            checked_run(["mount", "-t", "cifs", source, str(target), "-o", ",".join(options + ["guest"])])
    else:
        version = "4.1" if data["version"] == "default" else data["version"]
        options = ["rw", "nosuid", "nodev", "noexec", "hard", "proto=tcp", "retry=0", "vers=" + version]
        if version == "3":
            options.append("nolock")
        checked_run(["mount", "-t", "nfs", data["server"] + ":" + data["share"], str(target), "-o", ",".join(options)])
    if mounted(target) not in expected:
        raise ValueError("Le partage n'apparaît pas comme monté.")


def save_config(id, data):
    path = CONFIG / (id + ".json")
    fd, filename = tempfile.mkstemp(dir=CONFIG)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(data, stream)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(filename, path)
    finally:
        if os.path.exists(filename):
            os.unlink(filename)


def restore():
    for path in CONFIG.glob("*.json"):
        try:
            with LOCK:
                configure_mount(path.stem, validate(json.loads(path.read_text())))
        except Exception:
            print("Un stockage n'a pas pu être remonté. Reconnexion possible dans Debrid Magic.", flush=True)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def send_json(self, status, data):
        body = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def perform(self):
        if not SECRET or not hmac.compare_digest(self.headers.get("Authorization", ""), "Bearer " + SECRET):
            self.send_json(403, {"ok": False, "error": "Accès au service de montage refusé."})
            return
        match = re.fullmatch(r"/mounts/([0-9a-f]{32})(/connect)?", self.path)
        if not match:
            self.send_json(404, {"ok": False, "error": "Route inconnue."})
            return
        id, reconnect = match.groups()
        target = target_for(id)
        path = CONFIG / (id + ".json")
        try:
            with LOCK:
                if self.command == "POST" and not reconnect:
                    if path.exists() or mounted(target):
                        raise ValueError("Ce stockage existe déjà.")
                    length = int(self.headers.get("Content-Length", "0"))
                    if not 0 < length <= 16384:
                        raise ValueError("Requête invalide.")
                    data = validate(json.loads(self.rfile.read(length)))
                    save_config(id, data)
                    # Keep valid credentials for reconnect after an offline server.
                    configure_mount(id, data)
                elif self.command == "POST" and reconnect:
                    if not path.exists():
                        raise ValueError("Configuration du partage introuvable.")
                    configure_mount(id, validate(json.loads(path.read_text())))
                elif self.command == "DELETE" and not reconnect:
                    if mounted(target):
                        checked_run(["umount", str(target)], timeout=25)
                        if mounted(target):
                            raise ValueError("Le stockage est encore monté.")
                    if target.is_symlink():
                        raise ValueError("Point de montage invalide.")
                    # rmdir only, never recursive deletion.
                    if target.is_dir():
                        target.rmdir()
                    path.unlink(missing_ok=True)
                else:
                    raise ValueError("Opération inconnue.")
            self.send_json(200, {"ok": True})
        except ValueError as exc:
            self.send_json(400, {"ok": False, "error": str(exc) if type(exc) is ValueError else "Requête invalide."})
        except Exception:
            self.send_json(400, {"ok": False, "error": "Opération de montage impossible."})

    def do_GET(self):
        if self.path == "/health":
            self.send_json(200, {"ok": True})
        else:
            self.send_json(404, {"ok": False})

    do_POST = perform
    do_DELETE = perform


if __name__ == "__main__":
    if not SECRET:
        raise SystemExit("MOUNT_RPC_SECRET obligatoire.")
    ROOT.mkdir(exist_ok=True)
    if not any(name == str(ROOT) and any(x.startswith("shared:") for x in options)
               for name, _, options in mount_rows()):
        raise SystemExit("Prépare MOUNT_HOST_PATH comme montage rshared sur l’hôte.")
    ROOT.chmod(0o555)
    CONFIG.mkdir(exist_ok=True)
    CONFIG.chmod(0o700)
    threading.Thread(target=restore, daemon=True).start()
    ThreadingHTTPServer(("0.0.0.0", 8090), Handler).serve_forever()
