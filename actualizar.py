"""Actualizaciones de Control de envíos desde GitHub.

Busca la última versión publicada en github.com/Roxaslayer/control-envios, la
descarga con el curl.exe de Windows (firmado por Microsoft; el Python de la
carpeta portátil no trae SSL), revisa su huella SHA-256 y copia los archivos
nuevos encima de la carpeta del programa.

La carpeta datos/ nunca se toca: ni se descarga ni se reemplaza.

Los archivos en uso (el .exe y las DLL) no se pueden sobrescribir, pero Windows
sí deja renombrarlos: el viejo queda como "*.viejo" y se borra al volver a abrir.
"""
import hashlib
import hmac
import json
import os
import re
import shutil
import subprocess
import threading
import time
import zipfile
from pathlib import Path

REPO = "Roxaslayer/control-envios"
API_LATEST = f"https://api.github.com/repos/{REPO}/releases/latest"
DOWNLOAD_PREFIX = f"https://github.com/{REPO}/releases/download/"
ASSET_RE = re.compile(r"^ControlEnvios-NextCargo-v\d+(?:\.\d+){1,3}\.zip$")

MAX_ZIP = 60 * 1024 * 1024          # el paquete pesa ~7 MB
MAX_UNZIPPED = 150 * 1024 * 1024
MAX_FILES = 3000
CHECK_TTL = 6 * 3600                # GitHub permite 60 consultas por hora sin cuenta
OLD_SUFFIX = ".viejo"
WORK_DIR = "_actualizacion"
SKIP_TOP = {"datos", WORK_DIR}      # nunca se escriben desde un paquete

CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)

_check_lock = threading.Lock()
_cache = {"t": 0.0, "data": None}
INSTALL_LOCK = threading.Lock()


class UpdateError(Exception):
    """Algo impidió buscar o instalar la versión nueva. El mensaje es para la oficina."""

    def __init__(self, message, detail=""):
        super().__init__(message)
        self.detail = detail


# ---- versiones -------------------------------------------------------------

def parse_version(text) -> tuple:
    m = re.fullmatch(r"v?(\d+(?:\.\d+){0,3})", str(text or "").strip())
    if not m:
        raise UpdateError("La versión publicada no tiene un número válido", repr(text))
    parts = [int(p) for p in m.group(1).split(".")]
    return tuple(parts + [0] * (4 - len(parts)))


def short_version(version: tuple) -> str:
    parts = list(version)
    while len(parts) > 2 and parts[-1] == 0:
        parts.pop()
    return ".".join(str(n) for n in parts)


def is_newer(candidate, current) -> bool:
    return parse_version(candidate) > parse_version(current)


def is_portable(base: Path) -> bool:
    """Solo la carpeta portátil (Python firmado + app/) se actualiza sola."""
    return (base / "app" / "server.py").is_file() and any(base.glob("python3*._pth"))


# ---- red (curl.exe de Windows) ---------------------------------------------

def _curl(args, timeout, user_agent):
    exe = Path(os.environ.get("SystemRoot") or r"C:\Windows") / "System32" / "curl.exe"
    if not exe.is_file():
        raise UpdateError("Esta PC no tiene curl.exe, que viene con Windows 10 (2018) y 11")
    cmd = [str(exe), "--silent", "--show-error", "--fail", "--location",
           "--proto", "=https", "--proto-redir", "=https", "--tlsv1.2",
           "--connect-timeout", "15", "--max-time", str(timeout),
           "--user-agent", user_agent, *args]
    try:
        r = subprocess.run(cmd, capture_output=True, timeout=timeout + 15,
                           creationflags=CREATE_NO_WINDOW)
    except (OSError, subprocess.SubprocessError) as e:
        raise UpdateError("No se pudo conectar con GitHub. Revisa el internet de esta PC.",
                          repr(e)) from e
    if r.returncode != 0:
        detail = r.stderr.decode("utf-8", "replace").strip()[:300]
        if r.returncode == 22 and "404" in detail:  # --fail: la página no existe
            raise UpdateError("Todavía no hay ninguna versión publicada", f"curl 22: {detail}")
        raise UpdateError("No se pudo conectar con GitHub. Revisa el internet de esta PC.",
                          f"curl {r.returncode}: {detail}")
    return r.stdout


# ---- buscar ----------------------------------------------------------------

def latest(current_version, force=False) -> dict:
    """La última versión publicada. Se guarda 6 horas para no gastar consultas."""
    with _check_lock:
        if not force and _cache["data"] and time.time() - _cache["t"] < CHECK_TTL:
            return _cache["data"]
        ua = f"ControlEnvios/{current_version}"
        raw = _curl(["--max-filesize", "2000000",
                     "--header", "Accept: application/vnd.github+json",
                     "--header", "X-GitHub-Api-Version: 2022-11-28", API_LATEST], 30, ua)
        try:
            rel = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as e:
            raise UpdateError("GitHub respondió algo inesperado", repr(e)) from e
        if not isinstance(rel, dict):
            raise UpdateError("GitHub respondió algo inesperado", "no es un objeto")
        version = parse_version(rel.get("tag_name"))
        assets = [a for a in rel.get("assets") or [] if isinstance(a, dict)]
        pkg = next((a for a in assets if ASSET_RE.match(str(a.get("name", "")))), None)
        if not pkg:
            raise UpdateError("La versión publicada no trae el paquete del programa")
        url = str(pkg.get("browser_download_url") or "")
        if not url.startswith(DOWNLOAD_PREFIX):
            raise UpdateError("El paquete publicado no viene del lugar esperado", url[:200])
        data = {
            "version": short_version(version),
            "notas": str(rel.get("body") or "").strip()[:4000],
            "url": url,
            "size": int(pkg.get("size") or 0),
            "sha256": _published_sha256(pkg, assets, ua),
        }
        _cache.update(t=time.time(), data=data)
        return data


def _published_sha256(pkg, assets, ua) -> str:
    """La huella SHA-256 que GitHub calcula del paquete; si falta, el archivo .sha256 de al lado."""
    digest = str(pkg.get("digest") or "")
    if digest.startswith("sha256:"):
        sha = digest[7:].lower()
    else:
        side = next((a for a in assets if a.get("name") == f"{pkg.get('name')}.sha256"), None)
        url = str((side or {}).get("browser_download_url") or "")
        if not url.startswith(DOWNLOAD_PREFIX):
            raise UpdateError("La versión publicada no trae su huella SHA-256")
        text = _curl(["--max-filesize", "10000", url], 30, ua).decode("ascii", "replace").strip()
        sha = text.split()[0].lower() if text else ""
    if not re.fullmatch(r"[0-9a-f]{64}", sha):
        raise UpdateError("La versión publicada no trae su huella SHA-256", sha[:80])
    return sha


# ---- descargar y preparar --------------------------------------------------

def download_and_stage(info: dict, base: Path, current_version: str) -> Path:
    """Descarga el paquete, revisa su huella y lo descomprime en base/_actualizacion/nuevo."""
    if info["size"] > MAX_ZIP:
        raise UpdateError("El paquete publicado es demasiado grande", str(info["size"]))
    work = base / WORK_DIR
    shutil.rmtree(work, ignore_errors=True)
    work.mkdir(parents=True)
    zpath = work / "paquete.zip"
    _curl(["--max-filesize", str(MAX_ZIP), "--output", str(zpath), info["url"]], 900,
          f"ControlEnvios/{current_version}")

    h = hashlib.sha256()
    with open(zpath, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    if not hmac.compare_digest(h.hexdigest(), info["sha256"]):
        raise UpdateError("El archivo descargado llegó dañado. No se cambió nada; prueba otra vez.",
                          f"sha256 {h.hexdigest()} != {info['sha256']}")

    stage = work / "nuevo"
    _extract(zpath, stage)

    server_py = stage / "app" / "server.py"
    if not server_py.is_file() or not (stage / "Control de envios.exe").is_file():
        raise UpdateError("El paquete descargado está incompleto. No se cambió nada.")
    m = re.search(r'^VERSION = "([\d.]+)"', server_py.read_text("utf-8"), re.M)
    if not m or parse_version(m.group(1)) != parse_version(info["version"]):
        raise UpdateError("El paquete no corresponde a la versión publicada. No se cambió nada.",
                          m.group(1) if m else "sin VERSION")
    return stage


def _extract(zpath: Path, dest: Path):
    try:
        z = zipfile.ZipFile(zpath)
    except zipfile.BadZipFile as e:
        raise UpdateError("El archivo descargado no es un paquete válido", repr(e)) from e
    with z:
        infos = [i for i in z.infolist() if not i.is_dir()]
        if not infos or len(infos) > MAX_FILES:
            raise UpdateError("El paquete descargado no es válido", f"{len(infos)} archivos")
        if sum(i.file_size for i in infos) > MAX_UNZIPPED:
            raise UpdateError("El paquete descargado no es válido", "demasiado grande")
        names = [i.filename.replace("\\", "/") for i in infos]
        # El zip trae todo dentro de ControlEnvios/; se quita esa carpeta de arriba.
        tops = {n.split("/", 1)[0] for n in names}
        strip = len(tops) == 1 and all("/" in n for n in names)
        for info, name in zip(infos, names):
            if name.startswith("/") or ":" in name:
                raise UpdateError("El paquete descargado no es válido", name[:200])
            rel = name.split("/", 1)[1] if strip else name
            parts = [p for p in rel.split("/") if p not in ("", ".")]
            if not parts or ".." in parts:
                raise UpdateError("El paquete descargado no es válido", name[:200])
            if parts[0].lower() in SKIP_TOP or parts[-1].endswith(OLD_SUFFIX):
                continue
            target = dest.joinpath(*parts)
            target.parent.mkdir(parents=True, exist_ok=True)
            with z.open(info) as src, open(target, "wb") as out:
                shutil.copyfileobj(src, out)


# ---- instalar --------------------------------------------------------------

def apply(stage: Path, base: Path):
    """Pone los archivos nuevos en su lugar. Si algo falla, deja todo como estaba."""
    files = sorted(p for p in stage.rglob("*") if p.is_file())
    done = []  # (destino, archivo viejo renombrado o None)
    try:
        for src in files:
            target = base / src.relative_to(stage)
            target.parent.mkdir(parents=True, exist_ok=True)
            old = None
            if target.exists():
                old = target.with_name(target.name + OLD_SUFFIX)
                if old.exists():
                    old.unlink()
                os.replace(target, old)  # funciona aunque el archivo esté en uso
            done.append((target, old))
            os.replace(src, target)
    except OSError as e:
        for target, old in reversed(done):
            try:
                if old is not None and old.exists():
                    if target.exists():
                        target.unlink()
                    os.replace(old, target)
                elif old is None and target.exists():
                    target.unlink()
            except OSError:
                pass
        raise UpdateError("No se pudieron copiar los archivos nuevos. El programa quedó como estaba.",
                          repr(e)) from e
    shutil.rmtree(base / WORK_DIR, ignore_errors=True)


def cleanup(base: Path) -> int:
    """Al abrir: borra los *.viejo de la última actualización y la carpeta de trabajo."""
    removed = 0
    shutil.rmtree(base / WORK_DIR, ignore_errors=True)
    for root, dirs, files in os.walk(base):
        if Path(root) == base:
            dirs[:] = [d for d in dirs if d.lower() not in SKIP_TOP]
        for name in files:
            if name.endswith(OLD_SUFFIX):
                try:
                    os.unlink(os.path.join(root, name))
                    removed += 1
                except OSError:
                    pass  # sigue en uso; se intenta la próxima vez
    return removed
