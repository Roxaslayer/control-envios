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
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unicodedata
import webbrowser
import zipfile
from datetime import date, datetime, timedelta
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import actualizar

APP_NAME = "Control de envíos"
VERSION = "1.4"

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


# ENVIOS_DATOS solo lo usan las pruebas, para no tocar la carpeta datos de verdad.
DATA_DIR = Path(os.environ["ENVIOS_DATOS"]) if os.environ.get("ENVIOS_DATOS") else base_dir() / "datos"
DB_PATH = DATA_DIR / "envios.db"
BACKUP_DIR = DATA_DIR / "respaldos"
FOTOS_DIR = DATA_DIR / "fotos"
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
FORMAS_PAGO = {
    "": "Sin indicar",
    "efectivo": "Efectivo",
    "pago_movil": "Pago móvil",
    "transferencia": "Transferencia",
    "punto": "Punto de venta",
    "zelle": "Zelle",
    "otro": "Otro",
}
ROLES = ("admin", "empleado")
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
# Cómo se llama cada dato en la bitácora («Estado: Pendiente → Enviado»)
CAMPO_TXT = {
    "empresa_id": "Empresa", "tipo": "Tipo", "fecha": "Fecha", "guia": "Guía", "estado": "Estado",
    "moneda": "Moneda", "forma_pago": "Forma de pago",
    "rem_nombre": "Nombre del remitente", "rem_apellido": "Apellido del remitente",
    "rem_cedula": "Cédula del remitente", "rem_cel": "Celular del remitente", "destino": "Destino",
    "cobro_destino": "Cobro a destino", "rem_paquete": "Paquete (remitente)",
    "monto_total": "Monto total", "des_nombre": "Nombre del destinatario",
    "des_apellido": "Apellido del destinatario", "des_cedula": "Cédula del destinatario",
    "des_cel": "Celular del destinatario", "des_paquete": "Paquete (destinatario)",
    "monto_cancelado": "Monto cancelado", "notas": "Notas",
}
MAX_BODY = 64 * 1024
MAX_FOTO = 8 * 1024 * 1024
MAX_FOTOS_POR_ENVIO = 40
SESSION_DAYS = 30
PIN_ITER = 240_000
COOKIE = "envios_sesion"
CSRF_HEADER = "X-Requested-With"
CSRF_VALUE = "control-envios"
DEFAULT_EMPRESAS = ("Zoom", "Tealca", "Next Cargo")
DIAS_RETIRAR = 7  # desde cuántos días un paquete sin retirar sale en el aviso

SCHEMA = """
CREATE TABLE IF NOT EXISTS empresas (
  id      INTEGER PRIMARY KEY,
  nombre  TEXT NOT NULL UNIQUE COLLATE NOCASE,
  orden   INTEGER NOT NULL DEFAULT 0,
  creado  TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS personas (
  id      INTEGER PRIMARY KEY,
  nombre  TEXT NOT NULL UNIQUE COLLATE NOCASE,
  pin     TEXT NOT NULL DEFAULT '',
  rol     TEXT NOT NULL DEFAULT 'empleado' CHECK (rol IN ('admin','empleado')),
  activo  INTEGER NOT NULL DEFAULT 1 CHECK (activo IN (0,1)),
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
  actualizado     TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  forma_pago      TEXT NOT NULL DEFAULT '',
  estado_desde    TEXT NOT NULL DEFAULT '',
  avisado         TEXT NOT NULL DEFAULT '',
  creado_por      INTEGER REFERENCES personas(id),
  actualizado_por INTEGER REFERENCES personas(id)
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
  expira     TEXT NOT NULL,
  persona_id INTEGER REFERENCES personas(id)
);
CREATE TABLE IF NOT EXISTS bitacora (
  id         INTEGER PRIMARY KEY,
  momento    TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  persona_id INTEGER REFERENCES personas(id),
  persona    TEXT NOT NULL DEFAULT '',
  accion     TEXT NOT NULL,
  envio_id   INTEGER REFERENCES envios(id),
  detalle    TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS bitacora_envio ON bitacora (envio_id);
CREATE INDEX IF NOT EXISTS bitacora_momento ON bitacora (momento);
-- Lo que entra a la caja de esta oficina. Un cambio de monto deja otra fila
-- (negativa si baja), así el cierre de un día no cambia por lo que se toque después.
CREATE TABLE IF NOT EXISTS cobros (
  id         INTEGER PRIMARY KEY,
  envio_id   INTEGER NOT NULL REFERENCES envios(id),
  empresa_id INTEGER NOT NULL REFERENCES empresas(id),
  fecha      TEXT NOT NULL,
  momento    TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  monto      INTEGER NOT NULL,                -- centavos
  moneda     TEXT NOT NULL CHECK (moneda IN ('USD','Bs')),
  forma      TEXT NOT NULL DEFAULT '',
  persona_id INTEGER REFERENCES personas(id),
  nota       TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS cobros_fecha ON cobros (fecha);
CREATE TABLE IF NOT EXISTS tasas (
  fecha      TEXT PRIMARY KEY,                -- fecha valor: el día en que rige
  valor      TEXT NOT NULL,                   -- bolívares por dólar
  fuente     TEXT NOT NULL CHECK (fuente IN ('bcv','manual')),
  persona_id INTEGER REFERENCES personas(id),
  momento    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS fotos (
  id         INTEGER PRIMARY KEY,
  envio_id   INTEGER NOT NULL REFERENCES envios(id),
  clase      TEXT NOT NULL CHECK (clase IN ('paquete','guia','otra')),
  archivo    TEXT NOT NULL,
  bytes      INTEGER NOT NULL,
  clave      TEXT NOT NULL UNIQUE,
  persona_id INTEGER REFERENCES personas(id),
  subida     TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  descartada INTEGER NOT NULL DEFAULT 0 CHECK (descartada IN (0,1))
);
CREATE INDEX IF NOT EXISTS fotos_envio ON fotos (envio_id);
"""

SEARCH_COLS = (
    "guia", "rem_nombre", "rem_apellido", "rem_cedula", "rem_cel",
    "des_nombre", "des_apellido", "des_cedula", "des_cel", "destino",
)
SEARCH_EXPR = "(" + "||' '||".join(f"e.{c}" for c in SEARCH_COLS) + ")"

ENVIO_SELECT = (
    "SELECT e.*, pc.nombre AS creado_por_nombre, pa.nombre AS actualizado_por_nombre, "
    "(SELECT COUNT(*) FROM fotos f WHERE f.envio_id = e.id AND f.descartada = 0) AS fotos "
    "FROM envios e LEFT JOIN personas pc ON pc.id = e.creado_por "
    "LEFT JOIN personas pa ON pa.id = e.actualizado_por"
)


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


def _columns(con, table):
    return {r[1] for r in con.execute(f"PRAGMA table_info({table})")}


def _add_column(con, table, definition):
    name = definition.split()[0]
    if name not in _columns(con, table):
        con.execute(f"ALTER TABLE {table} ADD COLUMN {definition}")


def cobrado_aqui(tipo, cobro_destino, monto_total, monto_cancelado) -> int:
    """Lo que entra a la caja de ESTA oficina por un envío.
    Sale y paga aquí: el total. Sale con cobro a destino: lo cobra la otra oficina.
    Llega con cobro a destino: lo que se cobró aquí al entregarlo. Llega ya pagado: nada."""
    if tipo == "salida":
        return 0 if cobro_destino else monto_total
    return monto_cancelado if cobro_destino else 0


def migrate(con):
    """Pone al día una base de una versión anterior. Cada paso se hace una sola vez."""
    v = con.execute("PRAGMA user_version").fetchone()[0]
    if v < 1:
        # 1.4: personas con su propio PIN, bitácora, cobros, tasa, fotos y avisos.
        _add_column(con, "sesiones", "persona_id INTEGER REFERENCES personas(id)")
        for col in ("forma_pago TEXT NOT NULL DEFAULT ''", "estado_desde TEXT NOT NULL DEFAULT ''",
                    "avisado TEXT NOT NULL DEFAULT ''",
                    "creado_por INTEGER REFERENCES personas(id)",
                    "actualizado_por INTEGER REFERENCES personas(id)"):
            _add_column(con, "envios", col)
        con.execute("UPDATE envios SET estado_desde = fecha WHERE estado_desde = ''")
        # Las sesiones de antes no sabían quién entró: todos entran de nuevo una vez.
        con.execute("DELETE FROM sesiones")
        viejo = con.execute("SELECT valor FROM ajustes WHERE clave = 'pin'").fetchone()
        if viejo and not con.execute("SELECT 1 FROM personas").fetchone():
            con.execute("INSERT INTO personas (nombre, pin, rol) VALUES ('Administración', ?, 'admin')",
                        (viejo["valor"],))
        con.execute("DELETE FROM ajustes WHERE clave = 'pin'")
        # Lo cobrado antes de esta versión queda en el día del envío.
        if not con.execute("SELECT 1 FROM cobros").fetchone():
            for e in con.execute("SELECT * FROM envios WHERE eliminado = 0").fetchall():
                m = cobrado_aqui(e["tipo"], e["cobro_destino"], e["monto_total"], e["monto_cancelado"])
                if m:
                    con.execute(
                        "INSERT INTO cobros (envio_id, empresa_id, fecha, momento, monto, moneda, nota) "
                        "VALUES (?, ?, ?, ?, ?, ?, 'Traído de la versión anterior')",
                        (e["id"], e["empresa_id"], e["fecha"], e["actualizado"], m, e["moneda"]))
        if con.execute("SELECT 1 FROM envios").fetchone():
            con.execute("INSERT INTO bitacora (accion, detalle) VALUES ('sistema', ?)",
                        (f"Se pasó a la versión {VERSION}",))
        con.execute("PRAGMA user_version = 1")


def init_db():
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    con = connect()
    try:
        con.execute("PRAGMA journal_mode = WAL")
        con.executescript(SCHEMA)
        with con:
            migrate(con)
        if con.execute("SELECT COUNT(*) FROM empresas").fetchone()[0] == 0:
            con.executemany(
                "INSERT INTO empresas (nombre, orden) VALUES (?, ?)",
                [(n, i) for i, n in enumerate(DEFAULT_EMPRESAS)],
            )
        con.execute("DELETE FROM sesiones WHERE expira < ?", (now_iso(),))
        con.commit()
    finally:
        con.close()


def borrar_pin():
    """Para «se me olvidó el PIN»: quita el PIN de la administración. Al abrir el
    sistema pide crear uno. Los envíos y las demás personas no se tocan."""
    init_db()
    con = connect()
    try:
        con.execute("UPDATE personas SET pin = '' WHERE rol = 'admin'")
        con.execute("DELETE FROM sesiones")
        con.execute("INSERT INTO bitacora (accion, detalle) VALUES ('sistema', "
                    "'Se borró el PIN de la administración desde la PC')")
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


def dias_retirar(con) -> int:
    try:
        n = int(get_setting(con, "dias_retirar", DIAS_RETIRAR))
    except (TypeError, ValueError):
        n = DIAS_RETIRAR
    return min(max(n, 1), 90)


def now_iso():
    return datetime.now().isoformat(timespec="seconds")


def now_db():
    """La misma forma que datetime('now','localtime') de SQLite."""
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def tasa_legible(fecha, valor):
    """«del 17/12/2026: Bs 939,9151», como se lee en la oficina."""
    d = f"{fecha[8:10]}/{fecha[5:7]}/{fecha[:4]}" if len(fecha) == 10 else fecha
    return f"del {d}: Bs {str(valor).replace('.', ',')}"


def log(con, persona, accion, detalle="", envio_id=None):
    """Una línea en la bitácora. persona es la fila de quien lo hizo (o None: el sistema)."""
    con.execute(
        "INSERT INTO bitacora (persona_id, persona, accion, envio_id, detalle) VALUES (?, ?, ?, ?, ?)",
        (persona["id"] if persona else None, persona["nombre"] if persona else "",
         accion, envio_id, str(detalle)[:600]),
    )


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


def clave_nombre(nombre: str) -> str:
    """Para comparar nombres sin importar mayúsculas, cómo se escribió la tilde
    (una letra o letra + tilde) ni letras de ancho completo."""
    return unicodedata.normalize("NFKC", unicodedata.normalize("NFKC", nombre).casefold())


def valid_nombre(nombre) -> str:
    """El nombre de una persona, en una sola forma (NFC) para guardarlo y mostrarlo."""
    nombre = unicodedata.normalize("NFC", " ".join(str(nombre or "").split()))
    if not (2 <= len(nombre) <= 40):
        raise BadRequest("Escribe un nombre de 2 a 40 letras")
    # Nada invisible ni de control: cambiaría cómo se ve el nombre en la lista de entrada
    clave = clave_nombre(nombre)
    if any(unicodedata.category(c)[0] == "C" for c in nombre) or clave_nombre(clave) != clave:
        raise BadRequest("El nombre tiene caracteres que no se pueden usar")
    return nombre


def persona_con_nombre(con, nombre, salvo=None):
    """La persona que ya tiene ese nombre (comparado con clave_nombre), o None."""
    clave = clave_nombre(nombre)
    for r in con.execute("SELECT * FROM personas"):
        if r["id"] != salvo and clave_nombre(r["nombre"]) == clave:
            return r
    return None


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


class LoginLimiter:
    """Frena los intentos de PIN: 5 fallos bloquean 5 minutos, luego el doble.
    Se cuenta por equipo y también por persona."""

    def __init__(self):
        self.lock = threading.Lock()
        self.state = {}  # clave -> [fallos, bloqueado_hasta, bloqueos]

    def blocked_for(self, key) -> int:
        with self.lock:
            st = self.state.get(key)
            if st and st[1] > time.time():
                return int(st[1] - time.time()) + 1
            return 0

    def fail(self, key):
        with self.lock:
            st = self.state.setdefault(key, [0, 0.0, 0])
            st[0] += 1
            if st[0] >= 5:
                st[2] += 1
                st[1] = time.time() + 300 * (2 ** min(st[2] - 1, 6))
                st[0] = 0

    def ok(self, key):
        with self.lock:
            self.state.pop(key, None)


LIMITER = LoginLimiter()


# --------------------------------------------------------------------------
# Tasa del BCV
# --------------------------------------------------------------------------

BCV_URL = "https://www.bcv.org.ve/"
BCV_LOCK = threading.Lock()
BCV_ESTADO = {"ultimo_intento": None, "error": None}


def leer_tasa_bcv(html):
    """De la página del BCV: {"valor": "886.2271", "fecha": "AAAA-MM-DD"} o None.
    La página muestra el dólar con 8 decimales y la «Fecha Valor» en que rige."""
    texto = (html or "")[:3_000_000]
    m = re.search(r'id="dolar"[\s\S]{0,2000}?<strong[^>]{0,200}>\s{0,40}([\d.,]{1,30})\s{0,40}</strong>', texto, re.I)
    f = re.search(r'Fecha Valor:[\s\S]{0,200}?content="(\d{4}-\d{2}-\d{2})', texto, re.I)
    if not m or not f:
        return None
    try:
        valor = Decimal(m.group(1).replace(".", "").replace(",", ".")).quantize(Decimal("0.0001"))
        date.fromisoformat(f.group(1))
    except (InvalidOperation, ValueError):
        return None
    if not (Decimal("0.0001") <= valor <= Decimal("100000000")):
        return None
    return {"valor": str(valor), "fecha": f.group(1)}


def consultar_bcv(espera=25):
    """Pide la página del BCV con el curl.exe de Windows (la carpeta portátil no lleva SSL)."""
    exe = Path(os.environ.get("SystemRoot") or r"C:\Windows") / "System32" / "curl.exe"
    if not exe.is_file():
        raise BadRequest("Esta PC no puede consultar el BCV. Escribe la tasa a mano.", 502)
    cmd = [str(exe), "--silent", "--show-error", "--fail", "--location", "--max-time", str(espera),
           "--max-filesize", "3000000", "--ssl-revoke-best-effort",
           "--user-agent", f"Mozilla/5.0 (Windows NT 10.0; Win64; x64) ControlEnvios/{VERSION}",
           BCV_URL]
    try:
        r = subprocess.run(cmd, capture_output=True, timeout=espera + 10,
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except (OSError, subprocess.SubprocessError):
        raise BadRequest("No se pudo consultar el BCV. Escribe la tasa a mano.", 502)
    if r.returncode != 0:
        raise BadRequest("No hay conexión con el BCV en este momento. Escribe la tasa a mano.", 502)
    tasa = leer_tasa_bcv(r.stdout.decode("utf-8", "replace"))
    if not tasa:
        raise BadRequest("No se encontró la tasa en la página del BCV. Escribe la tasa a mano.", 502)
    return tasa


def guardar_tasa(con, fecha, valor, fuente, persona=None):
    """Guarda la tasa de un día. Una escrita a mano no la pisa la del BCV del mismo día."""
    actual = con.execute("SELECT valor, fuente FROM tasas WHERE fecha = ?", (fecha,)).fetchone()
    if actual and actual["fuente"] == "manual" and fuente == "bcv":
        return False
    # La misma tasa del BCV otra vez (cada tres horas): no se anota de nuevo en la bitácora
    if actual and fuente == "bcv" and actual["fuente"] == "bcv" and actual["valor"] == valor:
        return False
    con.execute(
        "INSERT INTO tasas (fecha, valor, fuente, persona_id, momento) VALUES (?, ?, ?, ?, ?) "
        "ON CONFLICT(fecha) DO UPDATE SET valor = excluded.valor, fuente = excluded.fuente, "
        "persona_id = excluded.persona_id, momento = excluded.momento",
        (fecha, valor, fuente, persona["id"] if persona else None, now_db()),
    )
    return True


def actualizar_tasa_bcv():
    """Busca la tasa del BCV y la guarda. Devuelve la tasa o lanza BadRequest."""
    with BCV_LOCK:
        BCV_ESTADO["ultimo_intento"] = now_iso()
        try:
            tasa = consultar_bcv()
        except BadRequest as e:
            BCV_ESTADO["error"] = str(e)
            raise
        BCV_ESTADO["error"] = None
        con = connect()
        try:
            if guardar_tasa(con, tasa["fecha"], tasa["valor"], "bcv"):
                log(con, None, "tasa", f"Tasa BCV {tasa_legible(tasa['fecha'], tasa['valor'])}")
            con.commit()
        finally:
            con.close()
        return tasa


def vigilar_bcv(cada_horas=3):
    """Hilo: busca la tasa al abrir y cada pocas horas. Sin internet, no pasa nada."""
    time.sleep(8)
    while True:
        try:
            actualizar_tasa_bcv()
        except Exception:  # noqa: BLE001 - sin red o sin curl: se reintenta luego
            pass
        time.sleep(cada_horas * 3600)


def tasa_de(con, dia):
    """La tasa que rige un día: la de fecha valor más reciente que no pase de ese día."""
    row = con.execute("SELECT * FROM tasas WHERE fecha <= ? ORDER BY fecha DESC LIMIT 1", (dia,)).fetchone()
    return dict(row) if row else None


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


def to_tasa(value) -> str:
    """Bolívares por dólar, hasta 4 decimales. Acepta 886,2271 o 886.2271."""
    s = str(value or "").strip().replace(" ", "")
    if s.count(",") == 1 and "." in s and s.rfind(",") > s.rfind("."):
        s = s.replace(".", "").replace(",", ".")
    else:
        s = s.replace(",", ".")
    if len(s) > 20 or not re.fullmatch(r"[0-9]{1,9}(\.[0-9]{1,8})?", s):
        raise BadRequest("Escribe la tasa así: 886,2271")
    d = Decimal(s).quantize(Decimal("0.0001"), rounding=ROUND_HALF_UP)
    if d <= 0:
        raise BadRequest("La tasa tiene que ser mayor que cero")
    return str(d)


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
    forma = data.get("forma_pago") or ""
    if forma not in FORMAS_PAGO:
        raise BadRequest("Forma de pago inválida")
    out["forma_pago"] = forma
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


def _valor_txt(campo, v, con):
    if campo == "estado":
        return ESTADO_TXT.get(v, v)
    if campo == "tipo":
        return "Sale" if v == "salida" else "Llega"
    if campo == "forma_pago":
        return FORMAS_PAGO.get(v, v)
    if campo == "cobro_destino":
        return "Sí" if v else "No"
    if campo in ("monto_total", "monto_cancelado"):
        return f"{(v or 0) / 100:.2f}".replace(".", ",")
    if campo == "empresa_id":
        r = con.execute("SELECT nombre FROM empresas WHERE id = ?", (v,)).fetchone()
        return r["nombre"] if r else str(v)
    return f"«{v}»" if v else "vacío"


def cambios_txt(old, new, con) -> str:
    """«Estado: Pendiente → Enviado; Guía: vacío → «123»» para la bitácora."""
    partes = []
    for k, v in new.items():
        antes = old[k]
        if k == "cobro_destino":
            antes = int(antes)
        if antes != v:
            partes.append(f"{CAMPO_TXT.get(k, k)}: {_valor_txt(k, antes, con)} → {_valor_txt(k, v, con)}")
    return "; ".join(partes)


def anotar_cobro(con, persona, envio_id, empresa_id, fecha, antes, despues, forma):
    """Deja en cobros la diferencia entre lo cobrado aquí antes y después de un cambio.
    antes/despues: (monto en centavos, moneda)."""
    filas = []
    if antes[1] == despues[1]:
        if despues[0] != antes[0]:
            filas.append((despues[0] - antes[0], despues[1]))
    else:
        if antes[0]:
            filas.append((-antes[0], antes[1]))
        if despues[0]:
            filas.append((despues[0], despues[1]))
    for monto, moneda in filas:
        con.execute(
            "INSERT INTO cobros (envio_id, empresa_id, fecha, monto, moneda, forma, persona_id) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            (envio_id, empresa_id, fecha, monto, moneda, forma, persona["id"] if persona else None),
        )


def qs_one(qs, key, default=""):
    v = qs.get(key, [default])[0]
    return v if isinstance(v, str) else default


def build_filter(qs, con=None):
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
    if qs_one(qs, "viejos") == "1" and con is not None:
        limite = (date.today() - timedelta(days=dias_retirar(con))).isoformat()
        where.append("e.estado = 'en_oficina' AND e.estado_desde <= ?")
        args.append(limite)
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


def es_imagen(data: bytes) -> bool:
    """Solo JPEG: el teléfono achica y convierte cada foto antes de enviarla."""
    return len(data) > 100 and data[:3] == b"\xff\xd8\xff"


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
    "/qr.js": ("qr.js", "text/javascript; charset=utf-8"),
    "/respaldo.js": ("respaldo.js", "text/javascript; charset=utf-8"),
    "/traer.js": ("traer.js", "text/javascript; charset=utf-8"),
    "/favicon.svg": ("favicon.svg", "image/svg+xml"),
    "/manifest.webmanifest": ("manifest.webmanifest", "application/manifest+json"),
    "/icono-192.png": ("icono-192.png", "image/png"),
    "/icono-512.png": ("icono-512.png", "image/png"),
}

CSP = (
    "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; "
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

    def send_head(self, status, ctype, length, headers=(), cache="no-store"):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(length))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", CSP)
        self.send_header("Cache-Control", cache)
        for k, v in headers:
            self.send_header(k, v)
        self.end_headers()

    def send_body(self, status, body: bytes, ctype, headers=(), cache="no-store"):
        self.send_head(status, ctype, len(body), headers, cache)
        if self.command != "HEAD":
            self.wfile.write(body)

    def send_file(self, path: Path, ctype, headers=(), cache="no-store"):
        size = path.stat().st_size
        self.send_head(200, ctype, size, headers, cache)
        if self.command == "HEAD":
            return
        with path.open("rb") as fh:
            shutil.copyfileobj(fh, self.wfile, 256 * 1024)

    def send_json(self, status, payload, headers=()):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_body(status, body, "application/json; charset=utf-8", headers)

    def send_error_json(self, status, message):
        self.send_json(status, {"error": message})

    # ---- lectura de la petición -----------------------------------------

    def body_length(self, limit):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            raise BadRequest("Petición inválida")
        if length < 0 or length > limit:
            raise BadRequest("Petición demasiado grande", 413)
        return length

    def read_json(self):
        length = self.body_length(MAX_BODY)
        raw = self.rfile.read(length) if length else b""
        self._leido = True
        if not raw:
            return {}
        try:
            data = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise BadRequest("JSON inválido")
        if not isinstance(data, dict):
            raise BadRequest("Datos inválidos")
        return data

    def read_raw(self, limit):
        length = self.body_length(limit)
        data = self.rfile.read(length) if length else b""
        self._leido = True
        return data

    def drain_body(self):
        """Lee y tira lo que mandaron y no se usó (una petición rechazada).
        Si queda sin leer, Windows corta la conexión y la respuesta no llega."""
        if getattr(self, "_leido", True):
            return
        self._leido = True
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            self.close_connection = True
            return
        if length <= 0:
            return
        if length > 4 * MAX_FOTO:
            self.close_connection = True
            return
        while length > 0:
            chunk = self.rfile.read(min(length, 256 * 1024))
            if not chunk:
                break
            length -= len(chunk)

    def cookie_token(self):
        raw = self.headers.get("Cookie") or ""
        for part in raw.split(";"):
            k, _, v = part.strip().partition("=")
            if k == COOKIE and v:
                return v[:200]
        return None

    def session_persona(self, con):
        """La persona de la sesión, o None. Una persona desactivada pierde la sesión."""
        tok = self.cookie_token()
        if not tok:
            return None
        row = con.execute(
            "SELECT p.* FROM sesiones s JOIN personas p ON p.id = s.persona_id "
            "WHERE s.token_hash = ? AND s.expira > ? AND p.activo = 1 AND p.pin <> ''",
            (token_hash(tok), now_iso()),
        ).fetchone()
        return row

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
        self._leido = False
        try:
            self.handle_request(method, url, path)
        finally:
            try:
                self.drain_body()
            except OSError:
                self.close_connection = True

    def handle_request(self, method, url, path):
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
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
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
        configurado = con.execute(
            "SELECT 1 FROM personas WHERE rol = 'admin' AND activo = 1 AND pin <> ''").fetchone() is not None

        if key == ("GET", "estado"):
            yo = self.session_persona(con) if configurado else None
            personas = []
            if configurado:
                personas = [dict(r) for r in con.execute(
                    "SELECT id, nombre FROM personas WHERE activo = 1 AND pin <> '' ORDER BY nombre")]
            return self.send_json(200, {
                "configurado": configurado,
                "sesion": yo is not None,
                "yo": {"id": yo["id"], "nombre": yo["nombre"], "rol": yo["rol"]} if yo else None,
                "personas": personas,
                "oficina": get_setting(con, "oficina", ""),
                "version": VERSION,
                # Sin PIN todavía, solo la PC donde corre el sistema puede crearlo
                "esta_pc": self.is_this_pc(),
            })
        if key == ("POST", "configurar"):
            # Mientras no hay PIN (la primera vez, o tras --borrar-pin), nadie del wifi
            # puede adelantarse a crearlo desde su teléfono
            if not self.is_this_pc():
                raise BadRequest("El PIN de la administración se crea en la computadora de la oficina", 403)
            if configurado:
                raise BadRequest("El sistema ya tiene PIN", 409)
            data = self.read_json()
            nombre = valid_nombre(data.get("nombre") or "Administración")
            pin = valid_pin(data.get("pin"))
            oficina = str(data.get("oficina") or "").strip()[:60]
            existe = persona_con_nombre(con, nombre)
            if existe:
                con.execute("UPDATE personas SET pin = ?, rol = 'admin', activo = 1 WHERE id = ?",
                            (hash_pin(pin), existe["id"]))
                pid = existe["id"]
            else:
                pid = con.execute("INSERT INTO personas (nombre, pin, rol) VALUES (?, ?, 'admin')",
                                  (nombre, hash_pin(pin))).lastrowid
            if oficina or get_setting(con, "oficina") is None:
                set_setting(con, "oficina", oficina)
            persona = con.execute("SELECT * FROM personas WHERE id = ?", (pid,)).fetchone()
            log(con, persona, "pin", "Creó el PIN de la administración")
            con.commit()
            return self.start_session(con, persona)
        if key == ("POST", "entrar"):
            if not configurado:
                raise BadRequest("Primero crea el PIN", 409)
            data = self.read_json()
            try:
                pid = int(data.get("persona_id"))
            except (TypeError, ValueError):
                raise BadRequest("Elige quién eres")
            ip = self.client_ip()
            wait = max(LIMITER.blocked_for(ip), LIMITER.blocked_for(f"persona:{pid}"))
            if wait:
                minutes = max(1, round(wait / 60))
                raise BadRequest(f"Demasiados intentos. Espera {minutes} min", 429)
            persona = con.execute(
                "SELECT * FROM personas WHERE id = ? AND activo = 1 AND pin <> ''", (pid,)).fetchone()
            pin = data.get("pin")
            if (persona is not None and isinstance(pin, str) and len(pin) <= 64
                    and check_pin(pin, persona["pin"])):
                LIMITER.ok(ip)
                LIMITER.ok(f"persona:{pid}")
                log(con, persona, "entrar", "Entró al sistema")
                con.commit()
                return self.start_session(con, persona)
            LIMITER.fail(ip)
            LIMITER.fail(f"persona:{pid}")
            raise BadRequest("PIN incorrecto", 401)
        if key == ("POST", "salir"):
            tok = self.cookie_token()
            if tok:
                con.execute("DELETE FROM sesiones WHERE token_hash = ?", (token_hash(tok),))
                con.commit()
            return self.send_json(200, {"ok": True}, [("Set-Cookie", self.cookie_header("", 0))])

        # Todo lo demás necesita sesión
        yo = self.session_persona(con) if configurado else None
        if yo is None:
            raise BadRequest("Sesión vencida", 401)

        if len(parts) > 3:
            raise BadRequest("No encontrado", 404)
        rid = None
        if len(parts) >= 2:
            if not parts[1].isdigit() or len(parts[1]) > 12:
                raise BadRequest("No encontrado", 404)
            rid = int(parts[1])
        sub = parts[2] if len(parts) == 3 else None
        if sub is not None and parts[0] != "envios":
            raise BadRequest("No encontrado", 404)

        if parts[0] == "empresas":
            return self.api_empresas(method, rid, con, yo)
        if parts[0] == "envios":
            if sub == "fotos":
                return self.api_fotos_envio(method, rid, qs, con, yo)
            if sub == "aviso":
                return self.api_aviso(method, rid, con, yo)
            if sub == "historial":
                return self.api_historial(method, rid, con)
            if sub is not None:
                raise BadRequest("No encontrado", 404)
            return self.api_envios(method, rid, qs, con, yo)
        if parts[0] == "fotos" and rid is not None:
            return self.api_foto(method, rid, con, yo)
        if parts[0] == "personas":
            return self.api_personas(method, rid, con, yo)
        if rid is not None:
            raise BadRequest("No encontrado", 404)
        if key == ("GET", "resumen"):
            return self.api_resumen(qs, con)
        if key == ("GET", "cliente"):
            return self.api_cliente(qs, con)
        if key == ("GET", "exportar"):
            return self.api_exportar(qs, con)
        if key == ("GET", "cierre"):
            return self.api_cierre(qs, con)
        if key == ("GET", "tasa"):
            return self.api_tasa(con)
        if key == ("POST", "tasa"):
            return self.api_tasa_manual(con, yo)
        if key == ("POST", "tasa-bcv"):
            try:
                tasa = actualizar_tasa_bcv()
            except BadRequest as e:
                raise BadRequest(str(e), 502)
            return self.api_tasa(con, extra={"buscada": tasa})
        if key == ("GET", "bitacora"):
            self.require_admin(yo)
            return self.api_bitacora(qs, con)
        if key == ("GET", "respaldo"):
            self.require_admin(yo)
            return self.api_respaldo(con, yo)
        if key == ("GET", "telefono"):
            return self.api_telefono()
        if key == ("GET", "actualizacion"):
            return self.api_buscar_actualizacion(qs, yo)
        if key == ("POST", "actualizacion"):
            self.require_admin(yo)
            return self.api_instalar_actualizacion()
        if key == ("GET", "ajustes"):
            return self.send_json(200, {"oficina": get_setting(con, "oficina", ""),
                                        "dias_retirar": dias_retirar(con)})
        if key == ("PUT", "ajustes"):
            self.require_admin(yo)
            data = self.read_json()
            out = {}
            if "oficina" in data:
                out["oficina"] = str(data.get("oficina") or "").strip()[:60]
                set_setting(con, "oficina", out["oficina"])
            if "dias_retirar" in data:
                try:
                    n = int(data.get("dias_retirar"))
                except (TypeError, ValueError):
                    raise BadRequest("Escribe un número de días")
                if not 1 <= n <= 90:
                    raise BadRequest("Escribe entre 1 y 90 días")
                set_setting(con, "dias_retirar", str(n))
                out["dias_retirar"] = n
            log(con, yo, "ajustes", "Cambió los ajustes de la oficina")
            con.commit()
            return self.send_json(200, {"oficina": get_setting(con, "oficina", ""),
                                        "dias_retirar": dias_retirar(con)})
        if key == ("POST", "pin"):
            data = self.read_json()
            actual = data.get("actual")
            if not (isinstance(actual, str) and len(actual) <= 64 and check_pin(actual, yo["pin"])):
                raise BadRequest("El PIN actual no es correcto", 400)
            con.execute("UPDATE personas SET pin = ? WHERE id = ?", (hash_pin(valid_pin(data.get("nuevo"))), yo["id"]))
            con.execute("DELETE FROM sesiones WHERE persona_id = ?", (yo["id"],))
            log(con, yo, "pin", "Cambió su PIN")
            con.commit()
            yo = con.execute("SELECT * FROM personas WHERE id = ?", (yo["id"],)).fetchone()
            return self.start_session(con, yo)
        raise BadRequest("No encontrado", 404)

    def require_admin(self, yo):
        if yo["rol"] != "admin":
            raise BadRequest("Solo la administración puede hacer esto", 403)

    # ---- actualizaciones -------------------------------------------------

    def is_this_pc(self) -> bool:
        return self.client_ip() in ("127.0.0.1", "::1")

    def update_blocker(self, yo=None):
        """Por qué no se puede instalar desde aquí, o None si se puede."""
        if yo is not None and yo["rol"] != "admin":
            return "Solo la administración puede actualizar."
        if not self.is_this_pc():
            return "Se actualiza desde la PC principal de la oficina."
        if not actualizar.is_portable(base_dir()) or not callable(RUNTIME.get("reiniciar")):
            return "Esta copia del sistema no se actualiza sola."
        return None

    def api_buscar_actualizacion(self, qs, yo):
        info = {"actual": VERSION, "ultima": None, "disponible": False, "notas": "",
                "puede_instalar": False, "motivo": self.update_blocker(yo), "error": None}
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

    def start_session(self, con, persona):
        token = secrets.token_urlsafe(32)
        expira = (datetime.now() + timedelta(days=SESSION_DAYS)).isoformat(timespec="seconds")
        con.execute(
            "INSERT INTO sesiones (token_hash, expira, persona_id) VALUES (?, ?, ?)",
            (token_hash(token), expira, persona["id"]),
        )
        con.commit()
        return self.send_json(
            200, {"ok": True, "yo": {"id": persona["id"], "nombre": persona["nombre"], "rol": persona["rol"]}},
            [("Set-Cookie", self.cookie_header(token, SESSION_DAYS * 86400))],
        )

    # ---- personas -------------------------------------------------------

    def api_personas(self, method, rid, con, yo):
        self.require_admin(yo)
        if method == "GET" and rid is None:
            rows = con.execute(
                "SELECT p.id, p.nombre, p.rol, p.activo, p.creado, p.pin <> '' AS tiene_pin, "
                "(SELECT MAX(b.momento) FROM bitacora b WHERE b.persona_id = p.id AND b.accion = 'entrar') AS ultima "
                "FROM personas p ORDER BY p.activo DESC, p.nombre"
            ).fetchall()
            return self.send_json(200, [dict(r) for r in rows])
        if method == "POST" and rid is None:
            data = self.read_json()
            nombre = valid_nombre(data.get("nombre"))
            rol = data.get("rol") or "empleado"
            if rol not in ROLES:
                raise BadRequest("Rol inválido")
            pin = valid_pin(data.get("pin"))
            if persona_con_nombre(con, nombre):
                raise BadRequest("Ya hay una persona con ese nombre", 409)
            pid = con.execute("INSERT INTO personas (nombre, pin, rol) VALUES (?, ?, ?)",
                              (nombre, hash_pin(pin), rol)).lastrowid
            log(con, yo, "persona", f"Agregó a {nombre} ({'administración' if rol == 'admin' else 'empleado'})")
            con.commit()
            return self.send_json(201, {"id": pid, "nombre": nombre, "rol": rol, "activo": 1})
        if rid is None or method != "PUT":
            raise BadRequest("No encontrado", 404)
        p = con.execute("SELECT * FROM personas WHERE id = ?", (rid,)).fetchone()
        if not p:
            raise BadRequest("Esa persona no existe", 404)
        data = self.read_json()
        cambios, notas = {}, []
        if "nombre" in data:
            nombre = valid_nombre(data.get("nombre"))
            if nombre != p["nombre"]:
                if persona_con_nombre(con, nombre, salvo=rid):
                    raise BadRequest("Ya hay una persona con ese nombre", 409)
                cambios["nombre"] = nombre
                notas.append(f"nombre: {p['nombre']} → {nombre}")
        if "rol" in data:
            if data["rol"] not in ROLES:
                raise BadRequest("Rol inválido")
            if data["rol"] != p["rol"]:
                cambios["rol"] = data["rol"]
                notas.append("ahora es " + ("administración" if data["rol"] == "admin" else "empleado"))
        if "activo" in data:
            activo = 1 if data["activo"] in (True, 1) else 0
            if activo != p["activo"]:
                if not activo and rid == yo["id"]:
                    raise BadRequest("No puedes desactivarte a ti mismo")
                cambios["activo"] = activo
                notas.append("activada de nuevo" if activo else "desactivada")
        if data.get("pin"):
            cambios["pin"] = hash_pin(valid_pin(data.get("pin")))
            notas.append("PIN nuevo")
        if not cambios:
            return self.send_json(200, {"ok": True})
        nuevo_rol = cambios.get("rol", p["rol"])
        nuevo_activo = cambios.get("activo", p["activo"])
        if p["rol"] == "admin" and p["activo"] and (nuevo_rol != "admin" or not nuevo_activo):
            otros = con.execute(
                "SELECT COUNT(*) FROM personas WHERE rol = 'admin' AND activo = 1 AND pin <> '' AND id <> ?",
                (rid,)).fetchone()[0]
            if not otros:
                raise BadRequest("Tiene que quedar al menos una persona de la administración")
        sets = ", ".join(f"{k} = ?" for k in cambios)  # claves fijas de arriba
        con.execute(f"UPDATE personas SET {sets} WHERE id = ?", [*cambios.values(), rid])
        if "pin" in cambios or cambios.get("activo") == 0 or "rol" in cambios:
            con.execute("DELETE FROM sesiones WHERE persona_id = ?", (rid,))
        log(con, yo, "persona", f"{cambios.get('nombre', p['nombre'])}: " + ", ".join(notas))
        con.commit()
        return self.send_json(200, {"ok": True})

    # ---- empresas -------------------------------------------------------

    def api_empresas(self, method, rid, con, yo):
        if method == "GET" and rid is None:
            rows = con.execute(
                "SELECT m.id, m.nombre, m.orden, "
                "(SELECT COUNT(*) FROM envios e WHERE e.empresa_id = m.id AND e.eliminado = 0) AS envios "
                "FROM empresas m ORDER BY m.orden, m.id"
            ).fetchall()
            return self.send_json(200, [dict(r) for r in rows])
        self.require_admin(yo)
        if method == "POST" and rid is None:
            nombre = str(self.read_json().get("nombre") or "").strip()
            if not (1 <= len(nombre) <= 40):
                raise BadRequest("Escribe un nombre de 1 a 40 caracteres")
            orden = con.execute("SELECT COALESCE(MAX(orden), -1) + 1 FROM empresas").fetchone()[0]
            cur = con.execute("INSERT INTO empresas (nombre, orden) VALUES (?, ?)", (nombre, orden))
            log(con, yo, "empresa", f"Agregó la empresa {nombre}")
            con.commit()
            return self.send_json(201, {"id": cur.lastrowid, "nombre": nombre, "orden": orden, "envios": 0})
        if rid is None:
            raise BadRequest("No encontrado", 404)
        emp = con.execute("SELECT * FROM empresas WHERE id = ?", (rid,)).fetchone()
        if not emp:
            raise BadRequest("No encontrado", 404)
        if method == "PUT":
            nombre = str(self.read_json().get("nombre") or "").strip()
            if not (1 <= len(nombre) <= 40):
                raise BadRequest("Escribe un nombre de 1 a 40 caracteres")
            con.execute("UPDATE empresas SET nombre = ? WHERE id = ?", (nombre, rid))
            log(con, yo, "empresa", f"Cambió el nombre de {emp['nombre']} a {nombre}")
            con.commit()
            return self.send_json(200, {"id": rid, "nombre": nombre})
        if method == "DELETE":
            n = con.execute("SELECT COUNT(*) FROM envios WHERE empresa_id = ?", (rid,)).fetchone()[0]
            if n:
                raise BadRequest("Esta empresa tiene envíos registrados y no se puede borrar", 409)
            con.execute("DELETE FROM empresas WHERE id = ?", (rid,))
            log(con, yo, "empresa", f"Borró la pestaña {emp['nombre']} (no tenía envíos)")
            con.commit()
            return self.send_json(200, {"ok": True})
        raise BadRequest("No encontrado", 404)

    # ---- envíos ---------------------------------------------------------

    def get_envio(self, con, rid):
        row = con.execute(f"{ENVIO_SELECT} WHERE e.id = ? AND e.eliminado = 0", (rid,)).fetchone()
        if not row:
            raise BadRequest("Ese envío no existe", 404)
        return row

    def api_envios(self, method, rid, qs, con, yo):
        if method == "GET" and rid is None:
            where, args = build_filter(qs, con)
            rows = con.execute(
                f"{ENVIO_SELECT} WHERE {where} ORDER BY e.fecha DESC, e.id DESC LIMIT 1000",
                args,
            ).fetchall()
            return self.send_json(200, [envio_dict(r) for r in rows])
        if method == "POST" and rid is None:
            data = clean_envio(self.read_json(), con)
            data["estado_desde"] = date.today().isoformat() if data["fecha"] > date.today().isoformat() else data["fecha"]
            data["creado_por"] = data["actualizado_por"] = yo["id"]
            cols = ", ".join(data)  # nombres fijos de clean_envio, nunca del usuario
            marks = ", ".join("?" for _ in data)
            cur = con.execute(f"INSERT INTO envios ({cols}) VALUES ({marks})", list(data.values()))
            eid = cur.lastrowid
            hoy = date.today().isoformat()
            dia = data["fecha"] if data["fecha"] <= hoy else hoy
            m = cobrado_aqui(data["tipo"], data["cobro_destino"], data["monto_total"], data["monto_cancelado"])
            anotar_cobro(con, yo, eid, data["empresa_id"], dia, (0, data["moneda"]), (m, data["moneda"]),
                         data["forma_pago"])
            quien = fullname(data["rem_nombre"], data["rem_apellido"]) if data["tipo"] == "salida" \
                else fullname(data["des_nombre"], data["des_apellido"])
            log(con, yo, "crear",
                f"Registró un envío que {'sale' if data['tipo'] == 'salida' else 'llega'}"
                + (f", guía {data['guia']}" if data["guia"] else "") + (f", de {quien}" if quien else ""), eid)
            con.commit()
            return self.send_json(201, envio_dict(self.get_envio(con, eid)))
        if rid is None:
            raise BadRequest("No encontrado", 404)
        row = self.get_envio(con, rid)
        if method == "GET":
            return self.send_json(200, envio_dict(row))
        if method == "PUT":
            data = clean_envio(self.read_json(), con)
            detalle = cambios_txt(row, data, con)
            extra = {"actualizado_por": yo["id"]}
            if data["estado"] != row["estado"]:
                extra["estado_desde"] = date.today().isoformat()
            todo = {**data, **extra}
            sets = ", ".join(f"{k} = ?" for k in todo)
            con.execute(
                f"UPDATE envios SET {sets}, actualizado = datetime('now','localtime') WHERE id = ?",
                [*todo.values(), rid],
            )
            antes = (cobrado_aqui(row["tipo"], row["cobro_destino"], row["monto_total"], row["monto_cancelado"]),
                     row["moneda"])
            despues = (cobrado_aqui(data["tipo"], data["cobro_destino"], data["monto_total"],
                                    data["monto_cancelado"]), data["moneda"])
            anotar_cobro(con, yo, rid, data["empresa_id"], date.today().isoformat(), antes, despues,
                         data["forma_pago"])
            if detalle:
                log(con, yo, "cambiar", detalle, rid)
            con.commit()
            return self.send_json(200, envio_dict(self.get_envio(con, rid)))
        if method == "DELETE":
            self.require_admin(yo)
            # Se marca como eliminado; la fila sigue en la base y en los respaldos.
            con.execute(
                "UPDATE envios SET eliminado = 1, actualizado = datetime('now','localtime'), "
                "actualizado_por = ? WHERE id = ?",
                (yo["id"], rid),
            )
            antes = (cobrado_aqui(row["tipo"], row["cobro_destino"], row["monto_total"], row["monto_cancelado"]),
                     row["moneda"])
            anotar_cobro(con, yo, rid, row["empresa_id"], date.today().isoformat(), antes, (0, row["moneda"]),
                         row["forma_pago"])
            log(con, yo, "eliminar", "Eliminó el envío" + (f" con guía {row['guia']}" if row["guia"] else ""), rid)
            con.commit()
            return self.send_json(200, {"ok": True})
        raise BadRequest("No encontrado", 404)

    def api_aviso(self, method, rid, con, yo):
        """Anota que se le avisó a alguien por WhatsApp. El mensaje lo arma el navegador."""
        if method != "POST":
            raise BadRequest("No encontrado", 404)
        row = self.get_envio(con, rid)
        data = self.read_json()
        a = data.get("a")
        if a not in ("rem", "des"):
            raise BadRequest("¿A quién se avisó?")
        nombre = fullname(row[f"{a}_nombre"], row[f"{a}_apellido"]) or ("remitente" if a == "rem" else "destinatario")
        con.execute("UPDATE envios SET avisado = ? WHERE id = ?", (now_db(), rid))
        log(con, yo, "aviso", f"Avisó por WhatsApp a {nombre} ({ESTADO_TXT[row['estado']].lower()})", rid)
        con.commit()
        return self.send_json(200, envio_dict(self.get_envio(con, rid)))

    def api_historial(self, method, rid, con):
        if method != "GET":
            raise BadRequest("No encontrado", 404)
        self.get_envio(con, rid)
        rows = con.execute(
            "SELECT momento, persona, accion, detalle FROM bitacora WHERE envio_id = ? ORDER BY id DESC LIMIT 200",
            (rid,)).fetchall()
        return self.send_json(200, [dict(r) for r in rows])

    # ---- fotos ----------------------------------------------------------

    def api_fotos_envio(self, method, rid, qs, con, yo):
        row = self.get_envio(con, rid)
        if method == "GET":
            rows = con.execute(
                "SELECT f.id, f.clase, f.bytes, f.subida, p.nombre AS persona FROM fotos f "
                "LEFT JOIN personas p ON p.id = f.persona_id "
                "WHERE f.envio_id = ? AND f.descartada = 0 ORDER BY f.id", (rid,)).fetchall()
            return self.send_json(200, [dict(r) for r in rows])
        if method != "POST":
            raise BadRequest("No encontrado", 404)
        clase = qs_one(qs, "clase") or "otra"
        if clase not in ("paquete", "guia", "otra"):
            raise BadRequest("Tipo de foto inválido")
        clave = qs_one(qs, "clave")
        if not re.fullmatch(r"[A-Za-z0-9_-]{16,64}", clave or ""):
            raise BadRequest("Falta la clave de la foto")
        ya = con.execute("SELECT id, envio_id FROM fotos WHERE clave = ?", (clave,)).fetchone()
        if ya:
            # El mismo envío repetido (se cortó la señal): no se guarda dos veces.
            self.read_raw(MAX_FOTO)
            if ya["envio_id"] != rid:
                raise BadRequest("Clave de foto repetida", 409)
            return self.send_json(200, {"id": ya["id"], "repetida": True})
        n = con.execute("SELECT COUNT(*) FROM fotos WHERE envio_id = ? AND descartada = 0", (rid,)).fetchone()[0]
        if n >= MAX_FOTOS_POR_ENVIO:
            self.read_raw(MAX_FOTO)
            raise BadRequest(f"Este envío ya tiene {MAX_FOTOS_POR_ENVIO} fotos", 409)
        data = self.read_raw(MAX_FOTO)
        if not es_imagen(data):
            raise BadRequest("Eso no es una foto JPG")
        carpeta = FOTOS_DIR / str(rid)
        carpeta.mkdir(parents=True, exist_ok=True)
        nombre = f"{clase}-{datetime.now():%Y%m%d-%H%M%S}-{secrets.token_hex(4)}.jpg"
        tmp = carpeta / (nombre + ".subiendo")
        tmp.write_bytes(data)
        os.replace(tmp, carpeta / nombre)
        fid = con.execute(
            "INSERT INTO fotos (envio_id, clase, archivo, bytes, clave, persona_id) VALUES (?, ?, ?, ?, ?, ?)",
            (rid, clase, f"{rid}/{nombre}", len(data), clave, yo["id"])).lastrowid
        txt = {"paquete": "del paquete", "guia": "de la guía", "otra": ""}[clase]
        log(con, yo, "foto", f"Subió una foto {txt}".strip(), row["id"])
        con.commit()
        return self.send_json(201, {"id": fid, "clase": clase})

    def api_foto(self, method, rid, con, yo):
        f = con.execute("SELECT * FROM fotos WHERE id = ? AND descartada = 0", (rid,)).fetchone()
        if not f:
            raise BadRequest("Esa foto no existe", 404)
        if method == "GET":
            path = (FOTOS_DIR / f["archivo"]).resolve()
            if FOTOS_DIR.resolve() not in path.parents or not path.is_file():
                raise BadRequest("Esa foto no existe", 404)
            return self.send_file(path, "image/jpeg", [("Content-Disposition", "inline")],
                                  cache="private, max-age=86400")
        if method == "DELETE":
            # No se borra: se descarta. El archivo sigue en datos/fotos.
            if yo["rol"] != "admin" and f["persona_id"] != yo["id"]:
                raise BadRequest("Solo quien la subió o la administración puede quitarla", 403)
            con.execute("UPDATE fotos SET descartada = 1 WHERE id = ?", (rid,))
            log(con, yo, "foto", "Quitó una foto", f["envio_id"])
            con.commit()
            return self.send_json(200, {"ok": True})
        raise BadRequest("No encontrado", 404)

    # ---- resumen, clientes, tasa y cierre --------------------------------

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
        dias = dias_retirar(con)
        viejos = con.execute(
            "SELECT COUNT(*) FROM envios WHERE empresa_id = ? AND eliminado = 0 AND estado = 'en_oficina' "
            "AND estado_desde <= ?",
            (eid, (date.today() - timedelta(days=dias)).isoformat()),
        ).fetchone()[0]
        cobrar = con.execute(
            "SELECT moneda, SUM(monto_total - monto_cancelado) AS saldo, COUNT(*) AS n FROM envios "
            "WHERE empresa_id = ? AND eliminado = 0 AND cobro_destino = 1 "
            "AND monto_total > monto_cancelado GROUP BY moneda",
            (eid,),
        ).fetchall()
        hoy = con.execute(
            "SELECT moneda, SUM(monto) AS total FROM cobros WHERE fecha = ? GROUP BY moneda",
            (date.today().isoformat(),)).fetchall()
        return self.send_json(200, {
            "mes": dict(mes),
            "por_retirar": por_retirar,
            "viejos": viejos,
            "dias_retirar": dias,
            "por_cobrar": {r["moneda"]: {"saldo": r["saldo"], "envios": r["n"]} for r in cobrar},
            "caja_hoy": {r["moneda"]: r["total"] for r in hoy if r["total"]},
            "tasa": tasa_de(con, date.today().isoformat()),
        })

    def api_cliente(self, qs, con):
        """Busca los últimos datos conocidos de una cédula para no escribirlos de nuevo."""
        cedula = qs_one(qs, "cedula").strip()[:20]
        if len(cedula) < 4:
            return self.send_json(200, None)
        row = con.execute(
            "SELECT nombre, apellido, cel, (SELECT COUNT(*) FROM envios WHERE eliminado = 0 "
            " AND (rem_cedula = ? OR des_cedula = ?)) AS envios FROM ("
            " SELECT rem_nombre AS nombre, rem_apellido AS apellido, rem_cel AS cel, actualizado, id"
            " FROM envios WHERE rem_cedula = ? AND eliminado = 0 AND rem_nombre <> ''"
            " UNION ALL"
            " SELECT des_nombre, des_apellido, des_cel, actualizado, id"
            " FROM envios WHERE des_cedula = ? AND eliminado = 0 AND des_nombre <> ''"
            ") ORDER BY actualizado DESC, id DESC LIMIT 1",
            (cedula, cedula, cedula, cedula),
        ).fetchone()
        return self.send_json(200, dict(row) if row else None)

    def api_tasa(self, con, extra=None):
        hoy = date.today().isoformat()
        rows = con.execute(
            "SELECT t.fecha, t.valor, t.fuente, t.momento, p.nombre AS persona FROM tasas t "
            "LEFT JOIN personas p ON p.id = t.persona_id ORDER BY t.fecha DESC LIMIT 10").fetchall()
        out = {"hoy": tasa_de(con, hoy), "recientes": [dict(r) for r in rows],
               "bcv": dict(BCV_ESTADO)}
        if extra:
            out.update(extra)
        return self.send_json(200, out)

    def api_tasa_manual(self, con, yo):
        data = self.read_json()
        valor = to_tasa(data.get("valor"))
        fecha = clean_date(data.get("fecha") or date.today().isoformat())
        guardar_tasa(con, fecha, valor, "manual", yo)
        log(con, yo, "tasa", f"Escribió la tasa {tasa_legible(fecha, valor)}")
        con.commit()
        return self.api_tasa(con)

    def api_cierre(self, qs, con):
        dia = clean_date(qs_one(qs, "fecha") or date.today().isoformat())
        where, args = "c.fecha = ?", [dia]
        empresa = qs_one(qs, "empresa")
        if empresa:
            if not empresa.isdigit():
                raise BadRequest("Empresa inválida")
            where += " AND c.empresa_id = ?"
            args.append(int(empresa))
        movs = con.execute(
            "SELECT c.id, c.momento, c.monto, c.moneda, c.forma, c.nota, c.envio_id, "
            "m.nombre AS empresa, p.nombre AS persona, e.guia, e.tipo, e.eliminado, "
            "CASE WHEN e.tipo = 'salida' THEN e.rem_nombre || ' ' || e.rem_apellido "
            "ELSE e.des_nombre || ' ' || e.des_apellido END AS cliente "
            f"FROM cobros c JOIN envios e ON e.id = c.envio_id JOIN empresas m ON m.id = c.empresa_id "
            f"LEFT JOIN personas p ON p.id = c.persona_id WHERE {where} ORDER BY c.momento, c.id",
            args).fetchall()
        totales = {}
        for r in movs:
            t = totales.setdefault(r["moneda"], {"total": 0, "formas": {}})
            t["total"] += r["monto"]
            t["formas"][r["forma"]] = t["formas"].get(r["forma"], 0) + r["monto"]
        reg_where, reg_args = "fecha = ? AND eliminado = 0", [dia]
        if empresa:
            reg_where += " AND empresa_id = ?"
            reg_args.append(int(empresa))
        reg = con.execute(
            f"SELECT COALESCE(SUM(tipo = 'salida'), 0) AS salidas, COALESCE(SUM(tipo = 'entrada'), 0) AS entradas "
            f"FROM envios WHERE {reg_where}", reg_args).fetchone()
        # Entregados ese día: los que pasaron a «Entregado» ese día (o se registraron ya entregados)
        ent_where, ent_args = "estado = 'entregado' AND estado_desde = ? AND eliminado = 0", [dia]
        if empresa:
            ent_where += " AND empresa_id = ?"
            ent_args.append(int(empresa))
        entregados = con.execute(f"SELECT COUNT(*) FROM envios WHERE {ent_where}", ent_args).fetchone()[0]
        tasa = tasa_de(con, dia)
        equivalente = None
        if tasa and totales:
            t = Decimal(tasa["valor"])
            usd = Decimal(totales.get("USD", {}).get("total", 0)) / 100
            bs = Decimal(totales.get("Bs", {}).get("total", 0)) / 100
            equivalente = {
                "en_bs": int(((usd * t + bs) * 100).quantize(Decimal("1"), rounding=ROUND_HALF_UP)),
                "en_usd": int(((usd + bs / t) * 100).quantize(Decimal("1"), rounding=ROUND_HALF_UP)),
            }
        return self.send_json(200, {
            "fecha": dia,
            "movimientos": [dict(r) for r in movs],
            "totales": totales,
            "registrados": dict(reg),
            "entregados": entregados,
            "tasa": tasa,
            "equivalente": equivalente,
            "formas": FORMAS_PAGO,
        })

    def api_bitacora(self, qs, con):
        where, args = ["1 = 1"], []
        persona = qs_one(qs, "persona")
        if persona:
            if not persona.isdigit():
                raise BadRequest("Persona inválida")
            where.append("b.persona_id = ?")
            args.append(int(persona))
        dia = qs_one(qs, "fecha")
        if dia:
            where.append("substr(b.momento, 1, 10) = ?")
            args.append(clean_date(dia))
        rows = con.execute(
            "SELECT b.id, b.momento, b.persona, b.accion, b.detalle, b.envio_id, e.guia "
            "FROM bitacora b LEFT JOIN envios e ON e.id = b.envio_id "
            f"WHERE {' AND '.join(where)} ORDER BY b.id DESC LIMIT 400", args).fetchall()
        return self.send_json(200, [dict(r) for r in rows])

    def api_exportar(self, qs, con):
        where, args = build_filter(qs, con)
        rows = con.execute(
            f"SELECT e.*, m.nombre AS empresa FROM envios e JOIN empresas m ON m.id = e.empresa_id "
            f"WHERE {where} ORDER BY e.fecha, e.id",
            args,
        ).fetchall()
        buf = io.StringIO()
        w = csv.writer(buf, delimiter=";", lineterminator="\r\n")
        w.writerow([
            "Empresa", "Fecha", "Tipo", "Guía", "Estado", "Moneda", "Forma de pago",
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
                safe(d["guia"]), ESTADO_TXT[d["estado"]], d["moneda"], FORMAS_PAGO.get(d["forma_pago"], ""),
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

    def api_respaldo(self, con, yo):
        """Un zip con la base y las fotos. Las fotos ya vienen comprimidas: se guardan tal cual."""
        fd, tmp_db = tempfile.mkstemp(suffix=".db")
        os.close(fd)
        fd, tmp_zip = tempfile.mkstemp(suffix=".zip")
        os.close(fd)
        try:
            dst = sqlite3.connect(tmp_db)
            try:
                con.backup(dst)
            finally:
                dst.close()
            with zipfile.ZipFile(tmp_zip, "w", zipfile.ZIP_STORED) as z:
                z.write(tmp_db, "envios.db")
                if FOTOS_DIR.is_dir():
                    for f in sorted(FOTOS_DIR.rglob("*.jpg")):
                        z.write(f, "fotos/" + f.relative_to(FOTOS_DIR).as_posix())
            log(con, yo, "respaldo", "Descargó un respaldo")
            con.commit()
            name = f"respaldo-envios-{datetime.now().strftime('%Y-%m-%d-%H%M')}.zip"
            self.send_file(Path(tmp_zip), "application/zip",
                           [("Content-Disposition", f'attachment; filename="{name}"')])
        finally:
            for t in (tmp_db, tmp_zip):
                try:
                    os.unlink(t)
                except OSError:
                    pass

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


def fullname(n, a):
    return " ".join(x for x in (n, a) if x).strip()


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


def start_bcv_thread():
    threading.Thread(target=vigilar_bcv, name="tasa-bcv", daemon=True).start()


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
    p.add_argument("--sin-bcv", action="store_true", help="No buscar la tasa del BCV en internet")
    p.add_argument("--borrar-pin", action="store_true",
                   help="Quita el PIN de la administración para crear uno nuevo (si se olvidó)")
    args = p.parse_args()

    init_db()
    if args.borrar_pin:
        borrar_pin()
        print("PIN de la administración borrado. Al abrir el sistema podrás crear uno nuevo.")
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
    if not args.sin_bcv:
        start_bcv_thread()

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
