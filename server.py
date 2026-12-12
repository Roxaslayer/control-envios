#!/usr/bin/env python3
"""Control de envíos: servidor local con SQLite.

Corre en la PC de la oficina. Los teléfonos en el mismo wifi lo abren con la
dirección que se muestra al iniciar. Solo usa la biblioteca estándar de Python.
"""
import argparse
import csv
import hashlib
import hmac
import io
import json
import os
import re
import secrets
import socket
import sqlite3
import sys
import tempfile
import threading
import time
import webbrowser
from datetime import date, datetime, timedelta
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import actualizar

APP_NAME = "Control de envíos"
VERSION = "1.3"

# Cómo se abrió el servidor; lo usa "Conectar un teléfono".
# "reiniciar" lo pone escritorio.py: cierra este proceso y abre la versión nueva.
RUNTIME = {"port": 8765, "lan": True, "reiniciar": None}


def base_dir() -> Path:
    """Carpeta donde vive el programa (y su carpeta datos/)."""
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent
    here = Path(__file__).resolve().parent
    # Carpeta portátil: "Control de envios.exe" (Python firmado) y el código en app/.
    # Los datos van junto al .exe, no dentro de app/.
    if here.name == "app" and any(here.parent.glob("python3*._pth")):
        return here.parent
    return here


def static_dir() -> Path:
    if getattr(sys, "frozen", False):
        return Path(getattr(sys, "_MEIPASS")) / "static"
    return Path(__file__).resolve().parent / "static"


DATA_DIR = base_dir() / "datos"
DB_PATH = DATA_DIR / "envios.db"
BACKUP_DIR = DATA_DIR / "respaldos"
BACKUPS_TO_KEEP = 30

TIPOS = ("salida", "entrada")
ESTADOS = ("pendiente", "enviado", "en_oficina", "entregado", "devuelto")
ESTADO_TXT = {
    "pendiente": "Pendiente",
    "enviado": "Enviado",
    "en_oficina": "Por retirar",
    "entregado": "Entregado",
    "devuelto": "Devuelto",
}
MONEDAS = ("USD", "Bs")
TEXT_FIELDS = {
    "guia": 40,
    "rem_nombre": 60,
    "rem_apellido": 60,
    "rem_cedula": 20,
    "rem_cel": 20,
    "destino": 80,
    "rem_paquete": 300,
    "des_nombre": 60,
    "des_apellido": 60,
    "des_cedula": 20,
    "des_cel": 20,
    "des_paquete": 300,
    "notas": 500,
}
MAX_BODY = 64 * 1024
SESSION_DAYS = 30
PIN_ITER = 240_000
COOKIE = "envios_sesion"
CSRF_HEADER = "X-Requested-With"
CSRF_VALUE = "control-envios"
DEFAULT_EMPRESAS = ("Zoom", "Tealca", "Next Cargo")

SCHEMA = """
CREATE TABLE IF NOT EXISTS empresas (
  id      INTEGER PRIMARY KEY,
  nombre  TEXT NOT NULL UNIQUE COLLATE NOCASE,
  orden   INTEGER NOT NULL DEFAULT 0,
  creado  TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS envios (
  id              INTEGER PRIMARY KEY,
  empresa_id      INTEGER NOT NULL REFERENCES empresas(id),
  tipo            TEXT NOT NULL CHECK (tipo IN ('salida','entrada')),
  fecha           TEXT NOT NULL,
  guia            TEXT NOT NULL DEFAULT '',
  estado          TEXT NOT NULL DEFAULT 'pendiente'
                  CHECK (estado IN ('pendiente','enviado','en_oficina','entregado','devuelto')),
  moneda          TEXT NOT NULL DEFAULT 'USD' CHECK (moneda IN ('USD','Bs')),
  rem_nombre      TEXT NOT NULL DEFAULT '',
  rem_apellido    TEXT NOT NULL DEFAULT '',
  rem_cedula      TEXT NOT NULL DEFAULT '',
  rem_cel         TEXT NOT NULL DEFAULT '',
  destino         TEXT NOT NULL DEFAULT '',
  cobro_destino   INTEGER NOT NULL DEFAULT 0 CHECK (cobro_destino IN (0,1)),
  rem_paquete     TEXT NOT NULL DEFAULT '',
  monto_total     INTEGER NOT NULL DEFAULT 0,   -- centavos
  des_nombre      TEXT NOT NULL DEFAULT '',
  des_apellido    TEXT NOT NULL DEFAULT '',
  des_cedula      TEXT NOT NULL DEFAULT '',
  des_cel         TEXT NOT NULL DEFAULT '',
  des_paquete     TEXT NOT NULL DEFAULT '',
  monto_cancelado INTEGER NOT NULL DEFAULT 0,   -- centavos
  notas           TEXT NOT NULL DEFAULT '',
  eliminado       INTEGER NOT NULL DEFAULT 0,
  creado          TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  actualizado     TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS envios_empresa_fecha ON envios (empresa_id, fecha);
CREATE INDEX IF NOT EXISTS envios_rem_cedula ON envios (rem_cedula);
CREATE INDEX IF NOT EXISTS envios_des_cedula ON envios (des_cedula);
CREATE TABLE IF NOT EXISTS ajustes (
  clave TEXT PRIMARY KEY,
  valor TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sesiones (
  token_hash TEXT PRIMARY KEY,
  expira     TEXT NOT NULL
);
"""

SEARCH_COLS = (
    "guia", "rem_nombre", "rem_apellido", "rem_cedula", "rem_cel",
    "des_nombre", "des_apellido", "des_cedula", "des_cel", "destino",
)
SEARCH_EXPR = "(" + "||' '||".join(f"e.{c}" for c in SEARCH_COLS) + ")"


class BadRequest(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


# --------------------------------------------------------------------------
# Base de datos
# --------------------------------------------------------------------------

def connect() -> sqlite3.Connection:
    con = sqlite3.connect(DB_PATH, timeout=10)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA foreign_keys = ON")
    con.execute("PRAGMA busy_timeout = 10000")
    return con


def init_db():
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    con = connect()
    try:
        con.execute("PRAGMA journal_mode = WAL")
        con.executescript(SCHEMA)
        if con.execute("SELECT COUNT(*) FROM empresas").fetchone()[0] == 0:
            con.executemany(
                "INSERT INTO empresas (nombre, orden) VALUES (?, ?)",
                [(n, i) for i, n in enumerate(DEFAULT_EMPRESAS)],
            )
        con.execute("DELETE FROM sesiones WHERE expira < ?", (now_iso(),))
        con.commit()
    finally:
        con.close()


def daily_backup():
    """Una copia por día en datos/respaldos, guarda las últimas 30."""
    BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    target = BACKUP_DIR / f"envios-{date.today().isoformat()}.db"
    if not target.exists():
        src = connect()
        dst = sqlite3.connect(target)
        try:
            src.backup(dst)
        finally:
            dst.close()
            src.close()
    olds = sorted(BACKUP_DIR.glob("envios-*.db"))
    for old in olds[:-BACKUPS_TO_KEEP]:
        try:
            old.unlink()
        except OSError:
            pass


def backup_before_update(new_version):
    """Copia de la base antes de cambiar de versión, aparte de la copia del día."""
    BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    target = BACKUP_DIR / f"antes-de-v{new_version}-{datetime.now():%Y%m%d-%H%M%S}.db"
    src = connect()
    dst = sqlite3.connect(target)
    try:
        src.backup(dst)
    finally:
        dst.close()
        src.close()


def get_setting(con, key, default=None):
    row = con.execute("SELECT valor FROM ajustes WHERE clave = ?", (key,)).fetchone()
    return row["valor"] if row else default


def set_setting(con, key, value):
    con.execute(
        "INSERT INTO ajustes (clave, valor) VALUES (?, ?) "
        "ON CONFLICT(clave) DO UPDATE SET valor = excluded.valor",
        (key, value),
    )


def now_iso():
    return datetime.now().isoformat(timespec="seconds")


# --------------------------------------------------------------------------
# PIN y sesiones
# --------------------------------------------------------------------------

def _pbkdf2_sha256_puro(password: bytes, salt: bytes, iterations: int) -> bytes:
    """PBKDF2-HMAC-SHA256 (RFC 8018) sin OpenSSL; mismo resultado que hashlib.pbkdf2_hmac."""
    if iterations < 1:
        raise ValueError("iterations")
    block = 64
    if len(password) > block:
        password = hashlib.sha256(password).digest()
    password = password.ljust(block, b"\0")
    inner = hashlib.sha256(bytes(b ^ 0x36 for b in password))
    outer = hashlib.sha256(bytes(b ^ 0x5C for b in password))

    def prf(msg: bytes) -> bytes:
        i = inner.copy()
        i.update(msg)
        o = outer.copy()
        o.update(i.digest())
        return o.digest()

    u = prf(salt + b"\x00\x00\x00\x01")  # 32 bytes de salida = un solo bloque
    acc = int.from_bytes(u, "big")
    for _ in range(iterations - 1):
        u = prf(u)
        acc ^= int.from_bytes(u, "big")
    return acc.to_bytes(32, "big")


def pbkdf2_sha256(password: bytes, salt: bytes, iterations: int) -> bytes:
    # La carpeta portátil no lleva OpenSSL (pesa 6 MB); ahí se usa la versión pura.
    fn = getattr(hashlib, "pbkdf2_hmac", None)
    if fn is not None:
        return fn("sha256", password, salt, iterations)
    return _pbkdf2_sha256_puro(password, salt, iterations)


def hash_pin(pin: str, salt: bytes = None, iterations: int = PIN_ITER) -> str:
    salt = salt or secrets.token_bytes(16)
    digest = pbkdf2_sha256(pin.encode("utf-8"), salt, iterations)
    return f"pbkdf2_sha256${iterations}${salt.hex()}${digest.hex()}"


def check_pin(pin: str, stored: str) -> bool:
    try:
        algo, iterations, salt_hex, digest_hex = stored.split("$")
        if algo != "pbkdf2_sha256":
            return False
        n = int(iterations)
        if not 1 <= n <= 2_000_000:
            return False
        candidate = pbkdf2_sha256(pin.encode("utf-8"), bytes.fromhex(salt_hex), n)
        return hmac.compare_digest(candidate.hex(), digest_hex)
    except (ValueError, TypeError, AttributeError):
        return False


def valid_pin(pin) -> str:
    if not isinstance(pin, str) or not (4 <= len(pin) <= 32):
        raise BadRequest("El PIN debe tener entre 4 y 32 caracteres")
    return pin


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


class LoginLimiter:
    """Frena los intentos de PIN: 5 fallos por equipo bloquean 5 minutos, luego el doble."""

    def __init__(self):
        self.lock = threading.Lock()
        self.state = {}  # ip -> [fallos, bloqueado_hasta, bloqueos]

    def blocked_for(self, ip) -> int:
        with self.lock:
            st = self.state.get(ip)
            if st and st[1] > time.time():
                return int(st[1] - time.time()) + 1
            return 0

    def fail(self, ip):
        with self.lock:
            st = self.state.setdefault(ip, [0, 0.0, 0])
            st[0] += 1
            if st[0] >= 5:
                st[2] += 1
                st[1] = time.time() + 300 * (2 ** min(st[2] - 1, 6))
                st[0] = 0

    def ok(self, ip):
        with self.lock:
            self.state.pop(ip, None)


LIMITER = LoginLimiter()


# --------------------------------------------------------------------------
# Validación
# --------------------------------------------------------------------------

def to_cents(value) -> int:
    if value is None or value == "":
        return 0
    if isinstance(value, bool):
        raise BadRequest("Monto inválido")
    if isinstance(value, (int, float)):
        s = repr(value)
    elif isinstance(value, str):
        s = value.strip().replace(" ", "").replace("$", "")
        if s.lower().startswith("bs"):
            s = s[2:]
        # Acepta 1.234,56 / 1,234.56 / 1234,56 / 1234.56
        if "," in s and "." in s:
            if s.rfind(",") > s.rfind("."):
                s = s.replace(".", "").replace(",", ".")
            else:
                s = s.replace(",", "")
        elif "," in s:
            s = s.replace(",", ".")
    else:
        raise BadRequest("Monto inválido")
    if len(s) > 16 or not re.fullmatch(r"[0-9]{1,13}(\.[0-9]{1,2})?", s):
        raise BadRequest("Monto inválido")
    try:
        d = Decimal(s)
    except InvalidOperation:
        raise BadRequest("Monto inválido")
    if d > Decimal("10000000000"):
        raise BadRequest("Monto demasiado grande")
    return int((d * 100).quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def clean_date(value, field="fecha") -> str:
    if not isinstance(value, str) or len(value) != 10:
        raise BadRequest(f"Fecha inválida ({field})")
    try:
        return date.fromisoformat(value).isoformat()
    except ValueError:
        raise BadRequest(f"Fecha inválida ({field})")


def clean_envio(data, con) -> dict:
    if not isinstance(data, dict):
        raise BadRequest("Datos inválidos")
    out = {}
    try:
        empresa_id = int(data.get("empresa_id"))
    except (TypeError, ValueError):
        raise BadRequest("Empresa inválida")
    if not con.execute("SELECT 1 FROM empresas WHERE id = ?", (empresa_id,)).fetchone():
        raise BadRequest("Empresa inválida")
    out["empresa_id"] = empresa_id

    tipo = data.get("tipo")
    if tipo not in TIPOS:
        raise BadRequest("Indica si el envío sale o llega")
    out["tipo"] = tipo
    estado = data.get("estado") or ("pendiente" if tipo == "salida" else "en_oficina")
    if estado not in ESTADOS:
        raise BadRequest("Estado inválido")
    out["estado"] = estado
    moneda = data.get("moneda") or "USD"
    if moneda not in MONEDAS:
        raise BadRequest("Moneda inválida")
    out["moneda"] = moneda
    out["fecha"] = clean_date(data.get("fecha") or date.today().isoformat())

    for field, max_len in TEXT_FIELDS.items():
        v = data.get(field, "")
        if v is None:
            v = ""
        if not isinstance(v, str):
            raise BadRequest(f"Valor inválido en {field}")
        v = v.strip()
        if len(v) > max_len:
            raise BadRequest(f"Texto demasiado largo en {field}")
        out[field] = v

    cd = data.get("cobro_destino")
    out["cobro_destino"] = 1 if cd in (True, 1, "1", "true", "si", "sí") else 0
    out["monto_total"] = to_cents(data.get("monto_total"))
    out["monto_cancelado"] = to_cents(data.get("monto_cancelado"))

    if not (out["rem_nombre"] or out["des_nombre"]):
        raise BadRequest("Escribe al menos el nombre del remitente o del destinatario")
    return out


def envio_dict(row) -> dict:
    d = dict(row)
    d["cobro_destino"] = bool(d["cobro_destino"])
    saldo = d["monto_total"] - d["monto_cancelado"] if d["cobro_destino"] else 0
    d["saldo"] = max(saldo, 0)
    d.pop("eliminado", None)
    return d


def qs_one(qs, key, default=""):
    v = qs.get(key, [default])[0]
    return v if isinstance(v, str) else default


def build_filter(qs):
    where, args = ["e.eliminado = 0"], []
    empresa = qs_one(qs, "empresa")
    if empresa:
        if not empresa.isdigit():
            raise BadRequest("Empresa inválida")
        where.append("e.empresa_id = ?")
        args.append(int(empresa))
    tipo = qs_one(qs, "tipo")
    if tipo:
        if tipo not in TIPOS:
            raise BadRequest("Tipo inválido")
        where.append("e.tipo = ?")
        args.append(tipo)
    estado = qs_one(qs, "estado")
    if estado:
        if estado not in ESTADOS:
            raise BadRequest("Estado inválido")
        where.append("e.estado = ?")
        args.append(estado)
    if qs_one(qs, "por_cobrar") == "1":
        where.append("e.cobro_destino = 1 AND e.monto_total > e.monto_cancelado")
    desde = qs_one(qs, "desde")
    if desde:
        where.append("e.fecha >= ?")
        args.append(clean_date(desde, "desde"))
    hasta = qs_one(qs, "hasta")
    if hasta:
        where.append("e.fecha <= ?")
        args.append(clean_date(hasta, "hasta"))
    q = qs_one(qs, "q").strip()[:80]
    for word in q.split()[:6]:
        esc = word.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        where.append(f"{SEARCH_EXPR} LIKE ? ESCAPE '\\'")
        args.append(f"%{esc}%")
    return " AND ".join(where), args


# --------------------------------------------------------------------------
# HTTP
# --------------------------------------------------------------------------

STATIC_ROUTES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/privacidad": ("privacidad.html", "text/html; charset=utf-8"),
    "/condiciones": ("condiciones.html", "text/html; charset=utf-8"),
    "/app.css": ("app.css", "text/css; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/theme.js": ("theme.js", "text/javascript; charset=utf-8"),
    "/favicon.svg": ("favicon.svg", "image/svg+xml"),
    "/manifest.webmanifest": ("manifest.webmanifest", "application/manifest+json"),
    "/icono-192.png": ("icono-192.png", "image/png"),
    "/icono-512.png": ("icono-512.png", "image/png"),
}

CSP = (
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; "
    "connect-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; "
    "form-action 'self'; object-src 'none'"
)


class Handler(BaseHTTPRequestHandler):
    server_version = "ControlEnvios/" + VERSION
    sys_version = ""
    protocol_version = "HTTP/1.1"

    # ---- utilidades de respuesta -----------------------------------------

    def log_message(self, fmt, *args):  # silencio: la consola es para la oficina
        pass

    def send_body(self, status, body: bytes, ctype, headers=()):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", CSP)
        self.send_header("Cache-Control", "no-store")
        for k, v in headers:
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def send_json(self, status, payload, headers=()):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_body(status, body, "application/json; charset=utf-8", headers)

    def send_error_json(self, status, message):
        self.send_json(status, {"error": message})

    # ---- lectura de la petición -----------------------------------------

    def read_json(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            raise BadRequest("Petición inválida")
        if length < 0 or length > MAX_BODY:
            raise BadRequest("Petición demasiado grande", 413)
        raw = self.rfile.read(length) if length else b""
        if not raw:
            return {}
        try:
            return json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise BadRequest("JSON inválido")

    def cookie_token(self):
        raw = self.headers.get("Cookie") or ""
        for part in raw.split(";"):
            k, _, v = part.strip().partition("=")
            if k == COOKIE and v:
                return v[:200]
        return None

    def session_valid(self, con) -> bool:
        tok = self.cookie_token()
        if not tok:
            return False
        row = con.execute(
            "SELECT expira FROM sesiones WHERE token_hash = ?", (token_hash(tok),)
        ).fetchone()
        return bool(row and row["expira"] > now_iso())

    def same_origin_ok(self) -> bool:
        if self.headers.get(CSRF_HEADER) != CSRF_VALUE:
            return False
        origin = self.headers.get("Origin")
        if origin:
            host = self.headers.get("Host", "")
            if urlparse(origin).netloc != host:
                return False
        return True

    def client_ip(self):
        # Sin proxy delante: la IP real de la conexión. No se confía en X-Forwarded-For.
        return self.client_address[0]

    # ---- métodos --------------------------------------------------------

    def do_HEAD(self):
        self.dispatch("GET")

    def do_GET(self):
        self.dispatch("GET")

    def do_POST(self):
        self.dispatch("POST")

    def do_PUT(self):
        self.dispatch("PUT")

    def do_DELETE(self):
        self.dispatch("DELETE")

    def dispatch(self, method):
        # Sin soporte para cuerpos "chunked": se rechazan para que no haya
        # ambigüedad sobre dónde termina una petición.
        if self.headers.get("Transfer-Encoding"):
            self.close_connection = True
            return self.send_error_json(411, "Petición no admitida")
        url = urlparse(self.path)
        path = url.path
        try:
            if method == "GET" and path in STATIC_ROUTES:
                return self.serve_static(path)
            if not path.startswith("/api/"):
                return self.send_error_json(404, "No encontrado")
            if method != "GET" and not self.same_origin_ok():
                return self.send_error_json(403, "Petición rechazada")
            con = connect()
            try:
                return self.route_api(method, path, parse_qs(url.query), con)
            finally:
                con.close()
        except BadRequest as e:
            self.send_error_json(e.status, str(e))
        except sqlite3.IntegrityError:
            self.send_error_json(409, "Ese dato ya existe o no es válido")
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:  # noqa: BLE001
            sys.stderr.write(f"[{now_iso()}] Error: {e!r}\n")
            self.send_error_json(500, "Error interno")

    def serve_static(self, path):
        name, ctype = STATIC_ROUTES[path]
        try:
            body = (static_dir() / name).read_bytes()
        except OSError:
            return self.send_error_json(404, "No encontrado")
        self.send_body(200, body, ctype)

    # ---- API ------------------------------------------------------------

    def route_api(self, method, path, qs, con):
        parts = path.strip("/").split("/")[1:]  # quita "api"
        key = (method, parts[0] if parts else "")
        pin_set = get_setting(con, "pin") is not None

        if key == ("GET", "estado"):
            return self.send_json(200, {
                "configurado": pin_set,
                "sesion": pin_set and self.session_valid(con),
                "oficina": get_setting(con, "oficina", ""),
                "version": VERSION,
            })
        if key == ("POST", "configurar"):
            if pin_set:
                raise BadRequest("El sistema ya tiene PIN", 409)
            data = self.read_json()
            pin = valid_pin(data.get("pin"))
            oficina = str(data.get("oficina") or "").strip()[:60]
            set_setting(con, "pin", hash_pin(pin))
            set_setting(con, "oficina", oficina)
            con.commit()
            return self.start_session(con)
        if key == ("POST", "entrar"):
            if not pin_set:
                raise BadRequest("Primero crea el PIN", 409)
            ip = self.client_ip()
            wait = LIMITER.blocked_for(ip)
            if wait:
                minutes = max(1, round(wait / 60))
                raise BadRequest(f"Demasiados intentos. Espera {minutes} min", 429)
            data = self.read_json()
            pin = data.get("pin")
            if isinstance(pin, str) and len(pin) <= 64 and check_pin(pin, get_setting(con, "pin")):
                LIMITER.ok(ip)
                return self.start_session(con)
            LIMITER.fail(ip)
            raise BadRequest("PIN incorrecto", 401)
        if key == ("POST", "salir"):
            tok = self.cookie_token()
            if tok:
                con.execute("DELETE FROM sesiones WHERE token_hash = ?", (token_hash(tok),))
                con.commit()
            return self.send_json(200, {"ok": True}, [("Set-Cookie", self.cookie_header("", 0))])

        # Todo lo demás necesita sesión
        if not (pin_set and self.session_valid(con)):
            raise BadRequest("Sesión vencida", 401)

        rid = None
        if len(parts) > 2:
            raise BadRequest("No encontrado", 404)
        if len(parts) == 2:
            if not parts[1].isdigit() or len(parts[1]) > 12:
                raise BadRequest("No encontrado", 404)
            rid = int(parts[1])

        if parts[0] == "empresas":
            return self.api_empresas(method, rid, con)
        if parts[0] == "envios":
            return self.api_envios(method, rid, qs, con)
        if key == ("GET", "resumen"):
            return self.api_resumen(qs, con)
        if key == ("GET", "cliente"):
            return self.api_cliente(qs, con)
        if key == ("GET", "exportar"):
            return self.api_exportar(qs, con)
        if key == ("GET", "respaldo"):
            return self.api_respaldo(con)
        if key == ("GET", "telefono"):
            return self.api_telefono()
        if key == ("GET", "actualizacion"):
            return self.api_buscar_actualizacion(qs)
        if key == ("POST", "actualizacion"):
            return self.api_instalar_actualizacion()
        if key == ("PUT", "ajustes"):
            data = self.read_json()
            oficina = str(data.get("oficina") or "").strip()[:60]
            set_setting(con, "oficina", oficina)
            con.commit()
            return self.send_json(200, {"oficina": oficina})
        if key == ("POST", "pin"):
            data = self.read_json()
            actual = data.get("actual")
            if not (isinstance(actual, str) and len(actual) <= 64
                    and check_pin(actual, get_setting(con, "pin"))):
                raise BadRequest("El PIN actual no es correcto", 400)
            set_setting(con, "pin", hash_pin(valid_pin(data.get("nuevo"))))
            con.execute("DELETE FROM sesiones")
            con.commit()
            return self.start_session(con)
        raise BadRequest("No encontrado", 404)

    # ---- actualizaciones -------------------------------------------------

    def is_this_pc(self) -> bool:
        return self.client_ip() in ("127.0.0.1", "::1")

    def update_blocker(self):
        """Por qué no se puede instalar desde aquí, o None si se puede."""
        if not self.is_this_pc():
            return "Se actualiza desde la PC principal de la oficina."
        if not actualizar.is_portable(base_dir()) or not callable(RUNTIME.get("reiniciar")):
            return "Esta copia del sistema no se actualiza sola."
        return None

    def api_buscar_actualizacion(self, qs):
        info = {"actual": VERSION, "ultima": None, "disponible": False, "notas": "",
                "puede_instalar": False, "motivo": self.update_blocker(), "error": None}
        try:
            rel = actualizar.latest(VERSION, force=qs_one(qs, "forzar") == "1")
        except actualizar.UpdateError as e:
            sys.stderr.write(f"[{now_iso()}] Buscar actualización: {e} {e.detail}\n")
            info["error"] = str(e)
            return self.send_json(200, info)
        info.update(ultima=rel["version"], notas=rel["notas"],
                    disponible=actualizar.is_newer(rel["version"], VERSION))
        info["puede_instalar"] = info["disponible"] and info["motivo"] is None
        return self.send_json(200, info)

    def api_instalar_actualizacion(self):
        blocker = self.update_blocker()
        if blocker:
            raise BadRequest(blocker, 403)
        if not actualizar.INSTALL_LOCK.acquire(blocking=False):
            raise BadRequest("Ya se está actualizando", 409)
        ok = False
        try:
            rel = actualizar.latest(VERSION, force=True)
            if not actualizar.is_newer(rel["version"], VERSION):
                raise BadRequest("Ya tienes la última versión", 409)
            backup_before_update(rel["version"])
            base = base_dir()
            stage = actualizar.download_and_stage(rel, base, VERSION)
            actualizar.apply(stage, base)
            ok = True
        except actualizar.UpdateError as e:
            sys.stderr.write(f"[{now_iso()}] Actualizar: {e} {e.detail}\n")
            raise BadRequest(str(e), 502)
        finally:
            if not ok:
                actualizar.INSTALL_LOCK.release()
        sys.stderr.write(f"[{now_iso()}] Actualizado de {VERSION} a {rel['version']}; reiniciando\n")
        self.send_json(200, {"ok": True, "version": rel["version"]})
        # El candado queda tomado: este proceso se cierra para abrir la versión nueva.
        threading.Timer(1.0, RUNTIME["reiniciar"]).start()

    def cookie_header(self, value, max_age):
        return f"{COOKIE}={value}; Path=/; HttpOnly; SameSite=Strict; Max-Age={max_age}"

    def start_session(self, con):
        token = secrets.token_urlsafe(32)
        expira = (datetime.now() + timedelta(days=SESSION_DAYS)).isoformat(timespec="seconds")
        con.execute(
            "INSERT INTO sesiones (token_hash, expira) VALUES (?, ?)", (token_hash(token), expira)
        )
        con.commit()
        return self.send_json(
            200, {"ok": True},
            [("Set-Cookie", self.cookie_header(token, SESSION_DAYS * 86400))],
        )

    def api_empresas(self, method, rid, con):
        if method == "GET" and rid is None:
            rows = con.execute(
                "SELECT m.id, m.nombre, m.orden, "
                "(SELECT COUNT(*) FROM envios e WHERE e.empresa_id = m.id AND e.eliminado = 0) AS envios "
                "FROM empresas m ORDER BY m.orden, m.id"
            ).fetchall()
            return self.send_json(200, [dict(r) for r in rows])
        if method == "POST" and rid is None:
            nombre = str(self.read_json().get("nombre") or "").strip()
            if not (1 <= len(nombre) <= 40):
                raise BadRequest("Escribe un nombre de 1 a 40 caracteres")
            orden = con.execute("SELECT COALESCE(MAX(orden), -1) + 1 FROM empresas").fetchone()[0]
            cur = con.execute("INSERT INTO empresas (nombre, orden) VALUES (?, ?)", (nombre, orden))
            con.commit()
            return self.send_json(201, {"id": cur.lastrowid, "nombre": nombre, "orden": orden, "envios": 0})
        if rid is None:
            raise BadRequest("No encontrado", 404)
        if not con.execute("SELECT 1 FROM empresas WHERE id = ?", (rid,)).fetchone():
            raise BadRequest("No encontrado", 404)
        if method == "PUT":
            nombre = str(self.read_json().get("nombre") or "").strip()
            if not (1 <= len(nombre) <= 40):
                raise BadRequest("Escribe un nombre de 1 a 40 caracteres")
            con.execute("UPDATE empresas SET nombre = ? WHERE id = ?", (nombre, rid))
            con.commit()
            return self.send_json(200, {"id": rid, "nombre": nombre})
        if method == "DELETE":
            n = con.execute("SELECT COUNT(*) FROM envios WHERE empresa_id = ?", (rid,)).fetchone()[0]
            if n:
                raise BadRequest("Esta empresa tiene envíos registrados y no se puede borrar", 409)
            con.execute("DELETE FROM empresas WHERE id = ?", (rid,))
            con.commit()
            return self.send_json(200, {"ok": True})
        raise BadRequest("No encontrado", 404)

    def api_envios(self, method, rid, qs, con):
        if method == "GET" and rid is None:
            where, args = build_filter(qs)
            rows = con.execute(
                f"SELECT e.* FROM envios e WHERE {where} ORDER BY e.fecha DESC, e.id DESC LIMIT 1000",
                args,
            ).fetchall()
            return self.send_json(200, [envio_dict(r) for r in rows])
        if method == "POST" and rid is None:
            data = clean_envio(self.read_json(), con)
            cols = ", ".join(data)  # nombres fijos de clean_envio, nunca del usuario
            marks = ", ".join("?" for _ in data)
            cur = con.execute(f"INSERT INTO envios ({cols}) VALUES ({marks})", list(data.values()))
            con.commit()
            row = con.execute("SELECT * FROM envios WHERE id = ?", (cur.lastrowid,)).fetchone()
            return self.send_json(201, envio_dict(row))
        if rid is None:
            raise BadRequest("No encontrado", 404)
        row = con.execute("SELECT * FROM envios WHERE id = ? AND eliminado = 0", (rid,)).fetchone()
        if not row:
            raise BadRequest("Ese envío no existe", 404)
        if method == "GET":
            return self.send_json(200, envio_dict(row))
        if method == "PUT":
            data = clean_envio(self.read_json(), con)
            sets = ", ".join(f"{k} = ?" for k in data)
            con.execute(
                f"UPDATE envios SET {sets}, actualizado = datetime('now','localtime') WHERE id = ?",
                [*data.values(), rid],
            )
            con.commit()
            row = con.execute("SELECT * FROM envios WHERE id = ?", (rid,)).fetchone()
            return self.send_json(200, envio_dict(row))
        if method == "DELETE":
            # Se marca como eliminado; la fila sigue en la base y en los respaldos.
            con.execute(
                "UPDATE envios SET eliminado = 1, actualizado = datetime('now','localtime') WHERE id = ?",
                (rid,),
            )
            con.commit()
            return self.send_json(200, {"ok": True})
        raise BadRequest("No encontrado", 404)

    def api_resumen(self, qs, con):
        empresa = qs_one(qs, "empresa")
        if not empresa.isdigit():
            raise BadRequest("Empresa inválida")
        eid = int(empresa)
        inicio_mes = date.today().replace(day=1).isoformat()
        mes = con.execute(
            "SELECT COUNT(*) AS total, "
            "COALESCE(SUM(tipo = 'salida'), 0) AS salidas, "
            "COALESCE(SUM(tipo = 'entrada'), 0) AS entradas "
            "FROM envios WHERE empresa_id = ? AND eliminado = 0 AND fecha >= ?",
            (eid, inicio_mes),
        ).fetchone()
        por_retirar = con.execute(
            "SELECT COUNT(*) FROM envios WHERE empresa_id = ? AND eliminado = 0 AND estado = 'en_oficina'",
            (eid,),
        ).fetchone()[0]
        cobrar = con.execute(
            "SELECT moneda, SUM(monto_total - monto_cancelado) AS saldo, COUNT(*) AS n FROM envios "
            "WHERE empresa_id = ? AND eliminado = 0 AND cobro_destino = 1 "
            "AND monto_total > monto_cancelado GROUP BY moneda",
            (eid,),
        ).fetchall()
        return self.send_json(200, {
            "mes": dict(mes),
            "por_retirar": por_retirar,
            "por_cobrar": {r["moneda"]: {"saldo": r["saldo"], "envios": r["n"]} for r in cobrar},
        })

    def api_cliente(self, qs, con):
        """Busca los últimos datos conocidos de una cédula para no escribirlos de nuevo."""
        cedula = qs_one(qs, "cedula").strip()[:20]
        if len(cedula) < 4:
            return self.send_json(200, None)
        row = con.execute(
            "SELECT nombre, apellido, cel FROM ("
            " SELECT rem_nombre AS nombre, rem_apellido AS apellido, rem_cel AS cel, actualizado, id"
            " FROM envios WHERE rem_cedula = ? AND eliminado = 0 AND rem_nombre <> ''"
            " UNION ALL"
            " SELECT des_nombre, des_apellido, des_cel, actualizado, id"
            " FROM envios WHERE des_cedula = ? AND eliminado = 0 AND des_nombre <> ''"
            ") ORDER BY actualizado DESC, id DESC LIMIT 1",
            (cedula, cedula),
        ).fetchone()
        return self.send_json(200, dict(row) if row else None)

    def api_exportar(self, qs, con):
        where, args = build_filter(qs)
        rows = con.execute(
            f"SELECT e.*, m.nombre AS empresa FROM envios e JOIN empresas m ON m.id = e.empresa_id "
            f"WHERE {where} ORDER BY e.fecha, e.id",
            args,
        ).fetchall()
        buf = io.StringIO()
        w = csv.writer(buf, delimiter=";", lineterminator="\r\n")
        w.writerow([
            "Empresa", "Fecha", "Tipo", "Guía", "Estado", "Moneda",
            "Remitente nombre", "Remitente apellido", "Remitente cédula", "Remitente celular",
            "Destino", "Cobro a destino", "Paquete (remitente)", "Monto total",
            "Destinatario nombre", "Destinatario apellido", "Destinatario cédula", "Destinatario celular",
            "Paquete (destinatario)", "Monto cancelado", "Saldo por cobrar", "Notas",
        ])

        def safe(text):
            # Evita que Excel ejecute fórmulas escritas en un campo de texto.
            return "'" + text if text[:1] in ("=", "+", "-", "@", "\t", "\r") else text

        def money(cents):
            return f"{cents / 100:.2f}".replace(".", ",")

        for r in rows:
            d = envio_dict(r)
            w.writerow([
                safe(r["empresa"]), d["fecha"], "Sale" if d["tipo"] == "salida" else "Llega",
                safe(d["guia"]), ESTADO_TXT[d["estado"]], d["moneda"],
                safe(d["rem_nombre"]), safe(d["rem_apellido"]), safe(d["rem_cedula"]), safe(d["rem_cel"]),
                safe(d["destino"]), "Sí" if d["cobro_destino"] else "No", safe(d["rem_paquete"]),
                money(d["monto_total"]),
                safe(d["des_nombre"]), safe(d["des_apellido"]), safe(d["des_cedula"]), safe(d["des_cel"]),
                safe(d["des_paquete"]), money(d["monto_cancelado"]), money(d["saldo"]), safe(d["notas"]),
            ])
        body = ("﻿" + buf.getvalue()).encode("utf-8")
        name = f"envios-{date.today().isoformat()}.csv"
        self.send_body(200, body, "text/csv; charset=utf-8",
                       [("Content-Disposition", f'attachment; filename="{name}"')])

    def api_respaldo(self, con):
        fd, tmp = tempfile.mkstemp(suffix=".db")
        os.close(fd)
        try:
            dst = sqlite3.connect(tmp)
            try:
                con.backup(dst)
            finally:
                dst.close()
            body = Path(tmp).read_bytes()
        finally:
            try:
                os.unlink(tmp)
            except OSError:
                pass
        name = f"respaldo-envios-{datetime.now().strftime('%Y-%m-%d-%H%M')}.db"
        self.send_body(200, body, "application/octet-stream",
                       [("Content-Disposition", f'attachment; filename="{name}"')])

    def api_telefono(self):
        """Direcciones de esta PC en la red y un QR de la principal.
        El QR sale solo de la dirección del propio servidor, nunca de la petición."""
        if not RUNTIME["lan"]:
            return self.send_json(200, {"lan": False, "urls": [], "qr": ""})
        urls = [f"http://{ip}:{RUNTIME['port']}" for ip in lan_addresses()]
        qr = ""
        if urls:
            try:
                import segno  # incluido en el .exe; opcional al correr desde el código
                qr = segno.make(urls[0], error="m").svg_inline(
                    dark="#0d2426", light="#f7f9f8", border=2, omitsize=True)
            except ImportError:
                qr = ""
        return self.send_json(200, {"lan": True, "urls": urls, "qr": qr})


# --------------------------------------------------------------------------
# Inicio
# --------------------------------------------------------------------------

def lan_addresses():
    """Direcciones IPv4 de esta PC. La primera es la de la tarjeta que sale a la red
    (wifi o cable); las demás pueden ser adaptadores virtuales."""
    bad = ("127.", "169.254.", "0.")
    primary = None
    try:
        # UDP sin enviar nada: solo pregunta al sistema qué tarjeta de red usaría.
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("10.255.255.255", 1))
        primary = s.getsockname()[0]
        s.close()
    except OSError:
        pass
    ips = set()
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ips.add(info[4][0])
    except OSError:
        pass
    rest = sorted(ip for ip in ips if not ip.startswith(bad) and ip != primary)
    out = ([primary] if primary and not primary.startswith(bad) else []) + rest
    # Los wifi de oficina casi siempre son 192.168.x; una VPN suele dar 10.x y quedaría primero.
    return sorted(out, key=lambda ip: 0 if ip.startswith("192.168.") else 1)


def main():
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8", line_buffering=True)
        except (OSError, ValueError):
            pass
    p = argparse.ArgumentParser(description=APP_NAME)
    p.add_argument("--puerto", type=int, default=8765)
    p.add_argument("--solo-esta-pc", action="store_true",
                   help="No aceptar conexiones de teléfonos ni de otras PCs")
    p.add_argument("--no-abrir", action="store_true", help="No abrir el navegador al iniciar")
    p.add_argument("--borrar-pin", action="store_true",
                   help="Quita el PIN para crear uno nuevo (si se olvidó)")
    args = p.parse_args()

    init_db()
    if args.borrar_pin:
        con = connect()
        con.execute("DELETE FROM ajustes WHERE clave = 'pin'")
        con.execute("DELETE FROM sesiones")
        con.commit()
        con.close()
        print("PIN borrado. Al abrir el sistema podrás crear uno nuevo.")
    try:
        daily_backup()
    except (OSError, sqlite3.Error) as e:
        print(f"Aviso: no se pudo hacer el respaldo del día ({e})")

    host = "127.0.0.1" if args.solo_esta_pc else "0.0.0.0"
    try:
        httpd = ThreadingHTTPServer((host, args.puerto), Handler)
    except OSError:
        print(f"El puerto {args.puerto} está ocupado. ¿Ya hay otra ventana del sistema abierta?")
        try:
            input("Pulsa Enter para cerrar...")
        except EOFError:
            pass
        return
    httpd.daemon_threads = True
    RUNTIME.update(port=args.puerto, lan=not args.solo_esta_pc)

    local = f"http://localhost:{args.puerto}"
    print()
    print(f"  {APP_NAME} {VERSION}")
    print()
    print(f"  En esta PC:            {local}")
    if not args.solo_esta_pc:
        for ip in lan_addresses():
            print(f"  Desde un teléfono:     http://{ip}:{args.puerto}   (mismo wifi)")
    print(f"  Datos guardados en:    {DB_PATH}")
    print()
    print("  No cierres esta ventana mientras se use el sistema.")
    print()
    if not args.no_abrir:
        threading.Timer(0.8, lambda: webbrowser.open(local)).start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
