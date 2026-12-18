// Prueba de static/respaldo.js: leer el respaldo de la PC (1.4) y el de la nube, y armar zips.
//
//   node nube/prueba-respaldo.mjs
//
// Arma respaldos de verdad con el código de la versión 1.4 (server.init_db y
// Handler.api_respaldo, en Python) y compara lo que lee respaldo.js con lo que
// da el sqlite3 de Python: cada tabla, cada fila, cada valor y los bytes de
// cada foto. Después arma zips con Respaldo.armarZip, los abre con el zipfile
// de Python (y en Windows con el de .NET), y prueba archivos dañados.
//   PYTHON=<Python 3>          si no, py -3, python3 o python
//   RESPALDO_TMP=<carpeta>     dónde armar los archivos (si no, la carpeta temporal)
//   RESPALDO_GUARDAR=1         no borrar esos archivos al terminar bien

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const AQUI = fileURLToPath(import.meta.url);
const RAIZ = path.resolve(path.dirname(AQUI), "..");
const ARCHIVO = path.join(RAIZ, "static", "respaldo.js");
const CODIGO = fs.readFileSync(ARCHIVO, "utf8");
const SISTEMA = "Control de envíos";

const CASOS = [
  { nombre: "1.4 con 5.000 envíos, páginas de 4096", tam: 4096, variante: "completa" },
  { nombre: "1.4 con 5.000 envíos, páginas de 1024", tam: 1024, variante: "completa" },
  { nombre: "1.4 con 5.000 envíos, páginas de 65536", tam: 65536, variante: "completa" },
  { nombre: "1.3 pasada a 1.4 por su propio migrate (ALTER TABLE)", tam: 4096, variante: "migrada" },
  { nombre: "1.4 recién instalada, sin datos", tam: 4096, variante: "vacia" },
];

// ---------------------------------------------------------------------------
// El ayudante en Python: la prueba lo escribe en su carpeta temporal
// ---------------------------------------------------------------------------

const AYUDA_PY = String.raw`"""Ayudante de nube/prueba-respaldo.mjs.

armar <repo> <tam_pagina> <variante> <zip>  base 1.4 en ENVIOS_DATOS y su respaldo, con el código de la 1.4
verdad <zip> <json> <copia.db>             lo que hay en el respaldo, según sqlite3 y zipfile
desinflar <zip> <zip_nuevo>                el mismo zip, comprimido (ZIP_DEFLATED)
revisar <zip>                              lo que ve zipfile en un zip
especial <tipo> <zip>                      bases raras para las pruebas de errores
"""
import hashlib
import json
import math
import os
import random
import shutil
import sqlite3
import sys
import zipfile
from pathlib import Path

# El esquema de la versión 1.3 (commit b4c920a), para pasar una base vieja a la 1.4.
ESQUEMA_13 = """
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

# Columnas que se agregan con ALTER TABLE a una tabla con filas: las viejas no se reescriben.
VIEJOS = [
    "texto_vacio TEXT NOT NULL DEFAULT ''",
    "cantidad INTEGER NOT NULL DEFAULT 0",
    "negativo INTEGER DEFAULT -7",
    "real_def REAL DEFAULT 2.5",
    "real_entero REAL DEFAULT 3",
    "comillas TEXT DEFAULT 'it''s ñandú'",
    "texto_numero TEXT DEFAULT 5",
    "texto_decimal TEXT DEFAULT 1.50",
    "texto_neg TEXT DEFAULT -2.5e3",
    "texto_hex TEXT DEFAULT 0x1F",
    "numero_texto INTEGER DEFAULT '42'",
    "numero_texto_dec NUMERIC DEFAULT ' 4.0 '",
    "nulo TEXT DEFAULT NULL",
    "sin_defecto INTEGER REFERENCES personas(id)",
    "entre_parentesis INTEGER DEFAULT (12)",
    "parentesis_neg REAL DEFAULT (-1.25)",
    "bytes BLOB DEFAULT x'00ff10'",
    "logico INTEGER DEFAULT TRUE",
    "logico_texto TEXT DEFAULT FALSE",
    "palabra TEXT DEFAULT pendiente",
    "\"con espacio\" TEXT DEFAULT 'x' /* comentario */",
    "sin_tipo DEFAULT 7.0",
    "sin_tipo_texto DEFAULT 'hola'",
    "grande INTEGER DEFAULT 9007199254740991",
    "decimal_raro TEXT DEFAULT .5",
    "corto VARCHAR(20) DEFAULT 'v'",
]

NOMBRES = ["José", "María", "Ñusta", "Begoña", "Zoë", "Iñaki", "Ana", "Luis", "Chloé", "Ángel"]
APELLIDOS = ["Núñez", "Pérez", "Muñoz", "D'Alessandro", 'O"Neil', "López", "Güell", "Peña"]
DESTINOS = ["Caracas", "Mérida", "Maracaibo", "Porlamar", "Ciudad Bolívar", "San Cristóbal"]
PAQUETES = ["Caja con ropa", "Repuestos 🚗", "Medicinas 💊", "Documentos", "Teléfono 📱", "Café ☕", ""]
TROZOS = ["Llamar antes de entregar.", "Frágil ⚠️", "ñandú", "pingüino", "📦🚚✈️", "🇻🇪", "👍🏽",
          "❤️", "「日本」", "Ελλάδα", "\\ barra", "comillas \" y '", "tab\taquí", "línea\r\nnueva",
          "€ 10,50", "100 % 😀", "😀🎄🎁", "señora Muñoz", "ok"]


def salir(datos):
    print(json.dumps(datos))


def valor(v):
    if isinstance(v, bytes):
        return {"$hex": v.hex()}
    if isinstance(v, float) and math.isinf(v):
        return {"$real": "inf" if v > 0 else "-inf"}
    return v


def insertar(con, tabla, filas):
    if filas:
        columnas = list(filas[0])
        sql = "INSERT INTO %s (%s) VALUES (%s)" % (tabla, ", ".join(columnas), ", ".join("?" * len(columnas)))
        con.executemany(sql, [tuple(f[c] for c in columnas) for f in filas])


def notas(r, i):
    """500 caracteres justos (el máximo de la 1.4), con acentos, ñ y emoji."""
    partes, total = [], 0
    while total < 500:
        t = r.choice(TROZOS)
        partes.append(t)
        total += len(t) + 1
    texto = " ".join(partes)[:500]
    if i % 97 == 0:
        texto = "﻿" + texto[1:]
    if i % 89 == 0:
        texto = texto[:10] + "\x00" + texto[11:]
    return texto


def un_envio(r, i, empresas, personas, nuevo=True):
    cobro = r.choice([0, 1])
    total = r.randint(0, 5_000_000)
    e = {
        "empresa_id": r.choice(empresas), "tipo": r.choice(["salida", "entrada"]),
        "fecha": "2026-%02d-%02d" % (r.randint(1, 12), r.randint(1, 28)),
        "guia": "ZM%d" % r.randint(10**8, 10**9 - 1) if r.random() < 0.9 else "",
        "estado": r.choice(["pendiente", "enviado", "en_oficina", "entregado", "devuelto"]),
        "moneda": r.choice(["USD", "Bs"]),
        "rem_nombre": r.choice(NOMBRES), "rem_apellido": r.choice(APELLIDOS),
        "rem_cedula": "V-%d" % r.randint(1_000_000, 30_000_000), "rem_cel": "0414-%07d" % r.randint(0, 9_999_999),
        "destino": r.choice(DESTINOS), "cobro_destino": cobro, "rem_paquete": r.choice(PAQUETES),
        "monto_total": total,
        "des_nombre": r.choice(NOMBRES), "des_apellido": r.choice(APELLIDOS),
        "des_cedula": "E-%d" % r.randint(80_000_000, 99_999_999), "des_cel": "0424-%07d" % r.randint(0, 9_999_999),
        "des_paquete": r.choice(PAQUETES), "monto_cancelado": r.randint(0, total) if cobro else 0,
        "notas": notas(r, i), "eliminado": 1 if i % 53 == 0 else 0,
        "creado": "2026-12-%02d %02d:%02d:00" % (r.randint(1, 17), r.randint(8, 18), r.randint(0, 59)),
        "actualizado": "2026-12-17 %02d:%02d:%02d" % (r.randint(8, 18), r.randint(0, 59), r.randint(0, 59)),
    }
    if nuevo:
        e.update({
            "forma_pago": r.choice(["", "efectivo", "pago_movil", "transferencia", "punto", "zelle", "otro"]),
            "estado_desde": e["fecha"], "avisado": r.choice(["", "2026-12-16 10:00:00"]),
            "creado_por": r.choice(personas + [None]), "actualizado_por": r.choice(personas + [None]),
        })
    return e


def llenar(con, r, cuantos, carpeta_fotos):
    ya = {f[0].lower() for f in con.execute("SELECT nombre FROM personas")}
    gente = [("Administración", "pbkdf2_sha256$240000$prueba$" + "ab" * 32, "admin", 1),
             ("Carla Peña", "pbkdf2_sha256$240000$prueba$" + "cd" * 32, "empleado", 1),
             ("José Núñez 👷", "", "empleado", 0)]
    con.executemany("INSERT INTO personas (nombre, pin, rol, activo) VALUES (?, ?, ?, ?)",
                    [g for g in gente if g[0].lower() not in ya])
    personas = [f[0] for f in con.execute("SELECT id FROM personas")]
    empresas = [f[0] for f in con.execute("SELECT id FROM empresas")]
    insertar(con, "envios", [un_envio(r, i, empresas, personas) for i in range(cuantos)])
    envios = [f[0] for f in con.execute("SELECT id FROM envios")]
    insertar(con, "cobros", [{
        "envio_id": r.choice(envios), "empresa_id": r.choice(empresas), "fecha": "2026-12-%02d" % r.randint(1, 17),
        "momento": "2026-12-17 10:00:00", "monto": r.randint(-50_000, 200_000), "moneda": r.choice(["USD", "Bs"]),
        "forma": r.choice(["", "efectivo", "zelle"]), "persona_id": r.choice(personas + [None]),
        "nota": r.choice(["", "Ajuste ↓", "Traído de la versión anterior"]),
    } for _ in range(cuantos // 2)])
    insertar(con, "bitacora", [{
        "momento": "2026-12-17 %02d:%02d:%02d" % (r.randint(8, 18), r.randint(0, 59), r.randint(0, 59)),
        "persona_id": r.choice(personas + [None]), "persona": r.choice(NOMBRES),
        "accion": r.choice(["crear", "editar", "foto", "respaldo"]), "envio_id": r.choice(envios + [None]),
        "detalle": ("Estado: Pendiente → Enviado. " * r.randint(0, 25))[:600],
    } for _ in range(cuantos // 2)])
    insertar(con, "tasas", [{
        "fecha": "2026-%02d-%02d" % (m, d), "valor": "%d.%04d" % (r.randint(30, 950), r.randint(0, 9999)),
        "fuente": r.choice(["bcv", "manual"]), "persona_id": r.choice(personas + [None]),
    } for m in range(10, 13) for d in range(1, 29)])
    insertar(con, "ajustes", [{"clave": "oficina", "valor": "Next Cargo · Atamo"},
                              {"clave": "whatsapp", "valor": "Hola {nombre}, su paquete 📦 ya llegó."}])
    insertar(con, "sesiones", [{"token_hash": hashlib.sha256(b"s%d" % k).hexdigest(),
                                "expira": "2027-01-16T10:00:00", "persona_id": personas[k % len(personas)]}
                               for k in range(3)])
    fotos(con, r, envios, personas, Path(carpeta_fotos))


def fotos(con, r, envios, personas, carpeta):
    """Fotos como las guarda la 1.4: fotos/<envío>/<clase>-<fecha>-<hora>-<8 hex>.jpg."""
    filas = []
    for eid in r.sample(envios, 12):
        for n in range(r.randint(1, 3)):
            clase = r.choice(["paquete", "guia", "otra"])
            nombre = "%s-202612%02d-%06d-%s.jpg" % (clase, r.randint(1, 17), r.randint(0, 235959), r.randbytes(4).hex())
            datos = b"\xff\xd8\xff\xe0" + r.randbytes(r.choice([600, 5_000, 40_000, 250_000])) + b"\xff\xd9"
            (carpeta / str(eid)).mkdir(parents=True, exist_ok=True)
            (carpeta / str(eid) / nombre).write_bytes(datos)
            filas.append({"envio_id": eid, "clase": clase, "archivo": "%d/%s" % (eid, nombre), "bytes": len(datos),
                          "clave": r.randbytes(12).hex(), "persona_id": r.choice(personas),
                          "descartada": 1 if n == 2 else 0})
    # Lo que queda en la carpeta y la 1.4 no mete en el respaldo.
    (carpeta / str(envios[0])).mkdir(parents=True, exist_ok=True)
    (carpeta / str(envios[0]) / "paquete-20261217-101500-00000000.jpg.subiendo").write_bytes(b"\xff\xd8")
    (carpeta / "Thumbs.db").write_bytes(b"no")
    insertar(con, "fotos", filas)


def extras(con, r):
    # Cada tamaño de entero, reales, rowid negativo y grande, y valores en columnas sin tipo.
    con.execute("CREATE TABLE numeros (id INTEGER PRIMARY KEY, entero INTEGER, real REAL, sin_tipo, "
                "numerico NUMERIC, texto TEXT, datos BLOB)")
    enteros = [0, 1, -1, 127, -128, 128, -129, 32767, -32768, 32768, 8388607, -8388608, 8388608,
               2**31 - 1, -2**31, 2**31, 2**47 - 1, -2**47, 2**47, 2**53 - 1, -(2**53 - 1), 2**52 + 7]
    reales = [0.1, -2.5, 1e-300, 1.7976931348623157e308, 5e-324, 3.0, -0.0, 2.0**62, 1e18, -1e18,
              123456789.125, float("inf"), float("-inf"), 2.0**53 + 2]
    ids = [-5, 0, 2**40, 7, 1 << 33]
    insertar(con, "numeros", [{
        "id": ids[k] if k < len(ids) else None, "entero": enteros[k % len(enteros)],
        "real": reales[k % len(reales)], "sin_tipo": [1.5, "texto", b"\x00\x01", None, 42, -0.0][k % 6],
        "numerico": ["12.0", "7", "1e3", "abc", 3.25, None][k % 6], "texto": [12, "", "ñ", None, 1.5][k % 5],
        "datos": [b"", b"\x00", bytes(range(256)), None][k % 4],
    } for k in range(len(enteros))])
    # Un texto de 20 KB y un blob de 100 KB: desbordan la página en todos los tamaños.
    con.execute("CREATE TABLE grandes (id INTEGER PRIMARY KEY, nombre TEXT, texto TEXT, datos BLOB)")
    textos = [("20 KB", "ñ😀" * 3413 + "fin"), ("70 KB", ("Llamar antes. " * 5200)[:70_000]),
              ("vacío", ""), ("3 KB", "a" * 3000)]
    insertar(con, "grandes", [{"id": None, "nombre": n, "texto": t,
                               "datos": r.randbytes(100 * 1024) if n == "20 KB" else r.randbytes(len(t) % 5000)}
                              for n, t in textos])


def viejos(con):
    insertar(con, "viejos", [{"nombre": "viejo %d ñ" % k} for k in range(300)])
    for c in VIEJOS:
        con.execute("ALTER TABLE viejos ADD COLUMN " + c)
    insertar(con, "viejos", [{"nombre": "nuevo %d" % k, "texto_vacio": "lleno", "cantidad": k, "negativo": None,
                              "real_def": k / 3, "bytes": bytes([k % 256])} for k in range(50)])
    con.execute("UPDATE viejos SET cantidad = 99 WHERE id = 3")


def armar(repo, tam, variante, zip_salida):
    datos = Path(os.environ["ENVIOS_DATOS"])
    datos.mkdir(parents=True, exist_ok=True)
    db = datos / "envios.db"
    r = random.Random("%s-%s" % (variante, tam))
    con = sqlite3.connect(db)
    if variante == "migrada":
        # Una base de la 1.3, como la de la oficina antes de pasar a la 1.4.
        con.executescript(ESQUEMA_13)
        con.execute("PRAGMA journal_mode = WAL")
        insertar(con, "empresas", [{"nombre": n, "orden": k} for k, n in enumerate(("Zoom", "Tealca", "Next Cargo"))])
        insertar(con, "ajustes", [{"clave": "pin", "valor": "pbkdf2_sha256$240000$viejo$" + "ef" * 32}])
        insertar(con, "sesiones", [{"token_hash": "%064x" % k, "expira": "2026-12-20T00:00:00"} for k in range(2)])
        insertar(con, "envios", [un_envio(r, i, [1, 2, 3], [], nuevo=False) for i in range(300)])
    elif variante == "completa":
        # El tamaño de página queda fijo con la primera tabla, antes de pasar a WAL.
        con.execute("PRAGMA page_size = %d" % tam)
        con.execute("CREATE TABLE viejos (id INTEGER PRIMARY KEY, nombre TEXT)")
    con.commit()
    con.close()

    sys.path.insert(0, repo)
    import server
    server.init_db()

    con = sqlite3.connect(db)
    con.execute("PRAGMA wal_autocheckpoint = 0")  # lo nuevo se queda en el WAL
    if variante == "completa":
        llenar(con, r, 5000, server.FOTOS_DIR)
        extras(con, r)
        viejos(con)
    elif variante == "migrada":
        llenar(con, r, 200, server.FOTOS_DIR)
    else:
        # Recién instalada: solo quien la puso en marcha (sin sesión no se baja un respaldo).
        con.execute("INSERT INTO personas (nombre, pin, rol) VALUES ('Administración', ?, 'admin')",
                    ("pbkdf2_sha256$240000$prueba$" + "ab" * 32,))
    con.commit()
    wal = db.with_name("envios.db-wal")
    en_wal = wal.stat().st_size if wal.exists() else 0

    class Pagina:  # lo único de la página que usa api_respaldo
        def send_file(self, path, ctype, headers=()):
            shutil.copyfile(path, zip_salida)

    lector = server.connect()
    yo = lector.execute("SELECT * FROM personas ORDER BY id LIMIT 1").fetchone()
    server.Handler.api_respaldo(Pagina(), lector, yo)
    lector.close()
    salir({"wal": en_wal, "tam_pagina": con.execute("PRAGMA page_size").fetchone()[0],
           "modo": con.execute("PRAGMA journal_mode").fetchone()[0]})
    con.close()


def verdad(zip_entrada, salida, copia):
    with zipfile.ZipFile(zip_entrada) as z:
        nombres = z.namelist()
        fotos_zip = {n[6:]: hashlib.sha256(z.read(n)).hexdigest()
                     for n in nombres if n.startswith("fotos/") and not n.endswith("/")}
        Path(copia).write_bytes(z.read("envios.db"))
    con = sqlite3.connect(Path(copia).resolve().as_uri() + "?immutable=1", uri=True)
    tablas, raices = {}, {}
    for nombre, raiz in con.execute("SELECT name, rootpage FROM sqlite_master WHERE type = 'table' ORDER BY rowid"):
        raices[nombre] = raiz
        if nombre.lower().startswith("sqlite_"):
            continue
        cur = con.execute('SELECT * FROM "%s" ORDER BY rowid' % nombre.replace('"', '""'))
        tablas[nombre] = {"columnas": [d[0] for d in cur.description],
                          "filas": [[valor(v) for v in fila] for fila in cur]}
    info = {
        "tablas": tablas, "fotos": fotos_zip, "nombres": nombres, "raices": raices,
        "tam_pagina": con.execute("PRAGMA page_size").fetchone()[0],
        "integridad": con.execute("PRAGMA integrity_check").fetchone()[0],
        "mayor_nota": con.execute("SELECT max(length(CAST(notas AS BLOB))) FROM envios").fetchone()[0],
    }
    con.close()
    Path(salida).write_text(json.dumps(info), encoding="utf-8")
    salir({"tablas": len(tablas)})


def desinflar(entrada, salida):
    with zipfile.ZipFile(entrada) as zi, zipfile.ZipFile(salida, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as zo:
        for info in zi.infolist():
            zo.writestr(info.filename, zi.read(info))
    salir({"ok": True})


def revisar(entrada):
    with zipfile.ZipFile(entrada) as z:
        malo = z.testzip()
        entradas = [{"nombre": i.filename, "sha256": hashlib.sha256(z.read(i)).hexdigest(),
                     "banderas": i.flag_bits, "metodo": i.compress_type, "fecha": list(i.date_time),
                     "sistema": i.create_system, "version": i.extract_version, "tam": i.file_size}
                    for i in z.infolist()]
    salir({"testzip": malo, "entradas": entradas})


def especial(tipo, salida):
    db = Path(salida).with_suffix(".db")
    con = sqlite3.connect(db)
    extra = {}
    if tipo == "utf16":
        con.execute("PRAGMA encoding = 'UTF-16le'")
        con.execute("CREATE TABLE envios (id INTEGER PRIMARY KEY, guia TEXT)")
        con.execute("INSERT INTO envios (guia) VALUES ('ñandú')")
    elif tipo == "entero-enorme":
        con.execute("CREATE TABLE envios (id INTEGER PRIMARY KEY, monto INTEGER)")
        con.execute("INSERT INTO envios (monto) VALUES (?)", (2**60,))
    elif tipo == "rowid-enorme":
        con.execute("CREATE TABLE envios (id INTEGER PRIMARY KEY, guia TEXT)")
        con.execute("INSERT INTO envios (id, guia) VALUES (?, 'x')", (2**60,))
    elif tipo == "sin-envios":
        con.execute("CREATE TABLE otra (x)")
        con.execute("INSERT INTO otra VALUES (1)")
    elif tipo == "sin-rowid":
        con.execute("CREATE TABLE envios (id INTEGER PRIMARY KEY, guia TEXT)")
        con.execute("CREATE TABLE claves (k TEXT PRIMARY KEY, v) WITHOUT ROWID")
        con.execute("INSERT INTO claves VALUES ('a', 1)")
    elif tipo == "calculada":
        con.execute("CREATE TABLE envios (id INTEGER PRIMARY KEY, a INTEGER, "
                    "b INTEGER GENERATED ALWAYS AS (a * 2) VIRTUAL)")
        con.execute("INSERT INTO envios (a) VALUES (21)")
    elif tipo == "numero-largo":
        # Una fila de antes del ALTER TABLE con un DEFAULT de 40.000 dígitos que no es número.
        con.execute("CREATE TABLE envios (id INTEGER PRIMARY KEY, guia TEXT)")
        con.execute("INSERT INTO envios (guia) VALUES ('x')")
        con.execute("ALTER TABLE envios ADD COLUMN raro NUMERIC DEFAULT '%s'" % ("1" * 40000 + "x"))
        con.commit()
        extra["raro"] = con.execute("SELECT raro FROM envios").fetchone()[0]
    elif tipo == "desborde":
        # Página 1: el esquema. Página 2: la hoja de envios. De la 3 en adelante: el desborde.
        con.execute("PRAGMA page_size = 1024")
        con.execute("CREATE TABLE envios (id INTEGER PRIMARY KEY, notas TEXT)")
        con.execute("INSERT INTO envios (notas) VALUES (?)", ("ñ" * 3000,))
    con.commit()
    con.close()
    with zipfile.ZipFile(salida, "w", zipfile.ZIP_STORED) as z:
        z.write(db, "envios.db")
    salir({"db": str(db), **extra})


if __name__ == "__main__":
    accion, args = sys.argv[1], sys.argv[2:]
    if accion == "armar":
        armar(args[0], int(args[1]), args[2], args[3])
    else:
        {"verdad": verdad, "desinflar": desinflar, "revisar": revisar, "especial": especial}[accion](*args)
`;

// ---------------------------------------------------------------------------
// Cuenta y utilidades
// ---------------------------------------------------------------------------

let bien = 0;
const fallas = [];

function revisar(ok, que, detalle = "") {
  if (ok) {
    bien++;
    console.log(`  bien  ${que}`);
  } else {
    fallas.push(que);
    console.log(`  MAL   ${que}${detalle ? `\n          ${detalle}` : ""}`);
  }
}

const titulo = (t) => console.log(`\n${t}`);
const hex = (b) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("hex");
const sha = (b) => createHash("sha256").update(typeof b === "string" ? Buffer.from(b, "utf8") : b).digest("hex");
const conHex = (k, v) => (v instanceof Uint8Array ? { $hex: hex(v) } : v);

function mostrar(v) {
  const s = String(JSON.stringify(v, (k, x) => (x instanceof Uint8Array ? `<${x.length} bytes>` : x)));
  return s.length > 90 ? `${s.slice(0, 87)}...` : s;
}

// Un valor de respaldo.js contra el de Python (bytes como {$hex}, infinito como {$real}).
function igual(mio, suyo) {
  if (suyo === null) return mio === null;
  if (typeof suyo === "object" && "$hex" in suyo) return mio instanceof Uint8Array && hex(mio) === suyo.$hex;
  if (typeof suyo === "object" && "$real" in suyo) return mio === (suyo.$real === "inf" ? Infinity : -Infinity);
  if (typeof suyo === "number") return typeof mio === "number" && Object.is(mio, suyo);
  return mio === suyo;
}

function compararTablas(que, tablas, verdad) {
  const esperadas = Object.keys(verdad.tablas);
  revisar(JSON.stringify(Object.keys(tablas)) === JSON.stringify(esperadas),
    `${que}: las ${esperadas.length} tablas, en el mismo orden`,
    `respaldo.js: ${Object.keys(tablas).join(", ")}\n          Python: ${esperadas.join(", ")}`);
  const distintos = [];
  const anotar = (t) => distintos.length < 50 && distintos.push(t);
  let filas = 0;
  let valores = 0;
  for (const nombre of esperadas) {
    const { columnas, filas: suyas } = verdad.tablas[nombre];
    const mias = tablas[nombre] || [];
    if (mias.length !== suyas.length) {
      anotar(`${nombre}: ${mias.length} filas en vez de ${suyas.length}`);
      continue;
    }
    mias.forEach((fila, i) => {
      const claves = Object.keys(fila);
      if (claves.join("\u0000") !== columnas.join("\u0000")) {
        anotar(`${nombre} fila ${i}: columnas ${claves.join(",")} en vez de ${columnas.join(",")}`);
        return;
      }
      claves.forEach((c, k) => {
        valores++;
        if (!igual(fila[c], suyas[i][k])) anotar(`${nombre} fila ${i} ${c}: ${mostrar(fila[c])} en vez de ${mostrar(suyas[i][k])}`);
      });
      filas++;
    });
  }
  revisar(distintos.length === 0, `${que}: ${filas} filas y ${valores} valores iguales a los de Python`,
    distintos.slice(0, 6).join("\n          "));
}

function compararFotos(que, fotos, esperadas) {
  const mias = [...fotos].map(([k, v]) => `${k} ${sha(v)}`).sort();
  const suyas = Object.entries(esperadas).map(([k, s]) => `${k} ${s}`).sort();
  revisar(JSON.stringify(mias) === JSON.stringify(suyas), `${que}: ${fotos.size} fotos, con la misma ruta y los mismos bytes`,
    `respaldo.js ${mias.length}, zipfile ${suyas.length}`);
}

// Huella de todo lo que devuelve leer, para comparar dos lecturas.
function firma(r) {
  const h = createHash("sha256").update(r.formato).update(JSON.stringify(r.tablas, conHex));
  for (const [k, v] of [...r.fotos].sort(([a], [b]) => (a < b ? -1 : 1))) h.update(k).update(v);
  return h.digest("hex");
}

// Cuántos niveles tiene el árbol de una tabla, bajando por la izquierda.
function niveles(db, raiz) {
  const tam = db.readUInt16BE(16) === 1 ? 65536 : db.readUInt16BE(16);
  let pagina = raiz;
  for (let n = 1; ; n++) {
    const inicio = (pagina - 1) * tam;
    const cab = inicio + (pagina === 1 ? 100 : 0);
    if (db[cab] !== 0x05) return n;
    pagina = db.readUInt32BE(inicio + db.readUInt16BE(cab + 12));
  }
}

// Cuántas filas de una tabla no caben en su página y siguen en páginas de desborde.
function desbordes(db, raiz) {
  const tam = db.readUInt16BE(16) === 1 ? 65536 : db.readUInt16BE(16);
  const util = tam - db[20];
  const pendientes = [raiz];
  let cuenta = 0;
  while (pendientes.length) {
    const pagina = pendientes.pop();
    const inicio = (pagina - 1) * tam;
    const cab = inicio + (pagina === 1 ? 100 : 0);
    const celdas = db.readUInt16BE(cab + 3);
    if (db[cab] === 0x05) {
      pendientes.push(db.readUInt32BE(cab + 8));
      for (let k = 0; k < celdas; k++) pendientes.push(db.readUInt32BE(inicio + db.readUInt16BE(cab + 12 + 2 * k)));
      continue;
    }
    for (let k = 0; k < celdas; k++) {
      let i = inicio + db.readUInt16BE(cab + 8 + 2 * k);
      let largo = 0;
      for (let n = 0; n < 9; n++) {
        const x = db[i++];
        largo = largo * 128 + (x & 0x7f);
        if (x < 0x80) break;
      }
      if (largo > util - 35) cuenta++;
    }
  }
  return cuenta;
}

// Dónde empiezan los datos de una entrada del zip, después de su cabecera local.
const datosDe = (z, e) => e.local + 30 + z.readUInt16LE(e.local + 26) + z.readUInt16LE(e.local + 28);

// El índice de un zip, para tocarlo a mano.
function indiceZip(z) {
  let fin = z.length - 22;
  while (fin > 0 && z.readUInt32LE(fin) !== 0x06054b50) fin--;
  const entradas = [];
  let p = z.readUInt32LE(fin + 16);
  for (let k = 0; k < z.readUInt16LE(fin + 10); k++) {
    const n = z.readUInt16LE(p + 28);
    entradas.push({ nombre: z.toString("utf8", p + 46, p + 46 + n), central: p, local: z.readUInt32LE(p + 42) });
    p += 46 + n + z.readUInt16LE(p + 30) + z.readUInt16LE(p + 32);
  }
  return { fin, entradas };
}

// mulberry32: números al azar que se repiten igual en cada corrida.
function azar(semilla) {
  let s = semilla >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), s | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function esperarFalla(que, codigo, fn) {
  try {
    await fn();
    revisar(false, que, "no dio error");
  } catch (e) {
    const limpia = e instanceof Error && e.constructor === Error && e.codigo === codigo && !e.inesperado &&
      /respaldo/.test(e.message);
    revisar(limpia, `${que}: «${e && e.message}»`,
      `${e && e.constructor && e.constructor.name}, código ${e && e.codigo}${e && e.inesperado ? `, inesperado: ${e.cause}` : ""}`);
  }
}

// ---------------------------------------------------------------------------
// Python
// ---------------------------------------------------------------------------

function buscarPython() {
  const candidatos = process.env.PYTHON ? [[process.env.PYTHON]] : [["py", "-3"], ["python3"], ["python"]];
  for (const [exe, ...antes] of candidatos) {
    try {
      execFileSync(exe, [...antes, "-c", "import sqlite3, sys, zipfile; sys.exit(sys.version_info < (3, 9))"],
        { stdio: "ignore" });
      return [exe, ...antes];
    } catch {
      // probar el siguiente
    }
  }
  return null;
}

const PY = buscarPython();
if (!PY) {
  console.log("Falta Python 3 con sqlite3: indíquelo con PYTHON=<ruta de python>.");
  process.exit(1);
}
const BASE_TMP = process.env.RESPALDO_TMP || path.join(os.tmpdir(), "control-envios-respaldo");
fs.mkdirSync(BASE_TMP, { recursive: true });
const TMP = fs.mkdtempSync(path.join(BASE_TMP, "prueba-"));
const TMP_PY = path.join(TMP, "tmp");
fs.mkdirSync(TMP_PY);
const AYUDA = path.join(TMP, "ayuda.py");
fs.writeFileSync(AYUDA, AYUDA_PY, "utf8");

function py(args, env = {}) {
  const salida = execFileSync(PY[0], [...PY.slice(1), "-I", "-X", "utf8", AYUDA, ...args], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, TMP: TMP_PY, TEMP: TMP_PY, TMPDIR: TMP_PY, ...env },
  });
  return JSON.parse(salida.trim().split(/\r?\n/).pop());
}

// ---------------------------------------------------------------------------
// Las pruebas
// ---------------------------------------------------------------------------

function elArchivo() {
  titulo("El archivo static/respaldo.js");
  const propio = fs.readFileSync(AQUI, "utf8");
  revisar(CODIGO.startsWith('"use strict";'), 'empieza con "use strict"');
  revisar(!/\beval\s*\(|\bnew\s+Function\b|\bFunction\s*\(/.test(CODIGO),
    "no usa eval ni new Function (la página tiene una política de contenido estricta)");
  revisar(![CODIGO, propio].some((t) => t.includes(String.fromCharCode(0x2014))), "sin rayas largas, ni en respaldo.js ni en esta prueba");
  new vm.Script(CODIGO, { filename: ARCHIVO }).runInThisContext();
  const R = globalThis.Respaldo;
  revisar(Boolean(R) && typeof R.leer === "function" && typeof R.armarZip === "function" && Object.isFrozen(R),
    "como <script> deja globalThis.Respaldo con leer y armarZip");
  const modulo = { exports: {} };
  vm.compileFunction(CODIGO, ["module", "exports"], { filename: ARCHIVO })(modulo, modulo.exports);
  revisar(typeof modulo.exports.leer === "function" && typeof modulo.exports.armarZip === "function",
    "con module (Node) también va en module.exports");
  return R;
}

async function respaldosDeLaPc(R) {
  const hechos = {};
  for (const caso of CASOS) {
    titulo(caso.nombre);
    const dir = path.join(TMP, `${caso.variante}-${caso.tam}`);
    fs.mkdirSync(dir, { recursive: true });
    const zip = path.join(dir, "respaldo.zip");
    const t0 = performance.now();
    const hecho = py(["armar", RAIZ, String(caso.tam), caso.variante, zip], { ENVIOS_DATOS: path.join(dir, "datos") });
    const copia = path.join(dir, "envios-del-zip.db");
    py(["verdad", zip, path.join(dir, "verdad.json"), copia]);
    const armado = Math.round(performance.now() - t0);
    const verdad = JSON.parse(fs.readFileSync(path.join(dir, "verdad.json"), "utf8"));
    const db = fs.readFileSync(copia);
    const bytes = fs.readFileSync(zip);
    revisar(verdad.integridad === "ok" && verdad.tam_pagina === caso.tam && hecho.modo === "wal",
      `la base de la 1.4 (armada en ${armado} ms): integrity_check ${verdad.integridad}, páginas de ${verdad.tam_pagina}, modo ${hecho.modo}; zip de ${bytes.length} bytes`);
    if (caso.variante !== "vacia") {
      revisar(hecho.wal > 0, `al respaldar, ${hecho.wal} bytes seguían en el WAL y el respaldo tiene que traerlos`);
    }
    const t1 = performance.now();
    const r = await R.leer(bytes);
    revisar(r.formato === "pc", `formato "pc", leído en ${Math.round(performance.now() - t1)} ms`);
    compararTablas("tablas", r.tablas, verdad);
    compararFotos("fotos", r.fotos, verdad.fotos);
    if (caso.variante !== "vacia") {
      const archivos = r.tablas.fotos.map((f) => f.archivo);
      revisar(archivos.length > 0 && archivos.every((a) => r.fotos.has(a)),
        `cada fila de la tabla fotos (${archivos.length}) encuentra su foto por la columna archivo`);
    }
    if (caso.variante === "completa") {
      const n = niveles(db, verdad.raices.envios);
      revisar(verdad.tablas.envios.filas.length === 5000 && n >= (caso.tam === 65536 ? 2 : 3),
        `5000 envíos en un árbol de ${n} niveles`);
      const blob = verdad.tablas.grandes.filas[0][3].$hex.length / 2;
      const largas = desbordes(db, verdad.raices.envios);
      const envios = largas ? `, ni ${largas} de los envíos` : "; los envíos sí caben";
      revisar(blob > caso.tam - 35 && (caso.tam !== 1024 || largas > 0),
        `páginas de desborde: el blob de ${blob} bytes no cabe en una página de ${caso.tam}${envios} (notas de hasta ${verdad.mayor_nota} bytes)`);
      const viejas = r.tablas.viejos.filter((f) => f.nombre.startsWith("viejo"));
      revisar(viejas.length === 300 && viejas[0].texto_hex === "31" && viejas[0].numero_texto === 42 &&
        viejas[0]["con espacio"] === "x" && hex(viejas[0].bytes) === "00ff10",
        "las 300 filas de antes del ALTER TABLE salen con el DEFAULT de cada columna nueva");
    }
    hechos[`${caso.variante}-${caso.tam}`] = { r, zip, bytes, db, dir };
  }

  titulo("Otras formas de entregar el mismo respaldo");
  const a = hechos["completa-4096"];
  const comprimido = path.join(a.dir, "respaldo-comprimido.zip");
  py(["desinflar", a.zip, comprimido]);
  const metodos = py(["revisar", comprimido]).entradas.map((e) => e.metodo);
  const r2 = await R.leer(fs.readFileSync(comprimido));
  revisar(metodos.every((m) => m === 8) && firma(r2) === firma(a.r),
    `el mismo zip comprimido con ZIP_DEFLATED (${a.bytes.length} -> ${fs.statSync(comprimido).size} bytes) da lo mismo`);
  const sola = await R.leer(a.db);
  revisar(sola.formato === "pc" && sola.fotos.size === 0 &&
    JSON.stringify(sola.tablas, conHex) === JSON.stringify(a.r.tablas, conHex), "la base envios.db sola, sin zip, da las mismas tablas");
  const m = hechos["migrada-4096"];
  const comoBlob = await R.leer(new Blob([m.bytes]));
  const comoBuffer = await R.leer(m.bytes.buffer.slice(m.bytes.byteOffset, m.bytes.byteOffset + m.bytes.length));
  revisar(firma(comoBlob) === firma(m.r) && firma(comoBuffer) === firma(m.r), "como Blob y como ArrayBuffer da lo mismo que como Uint8Array");
  return hechos;
}

async function respaldoDeLaNube(R, a) {
  titulo("armarZip y el respaldo de la nube");
  const tablas = JSON.parse(JSON.stringify(a.r.tablas, (k, v) => (v instanceof Uint8Array ? hex(v) : v)));
  const archivos = [
    { nombre: "datos.json", datos: JSON.stringify({ sistema: SISTEMA, version: "1.5", fecha: new Date().toISOString(), tablas }) },
    ...[...a.r.fotos].slice(0, 8).map(([k, v]) => ({ nombre: `fotos/${k}`, datos: v })),
    { nombre: "fotos/7/señal ñandú € 😀.jpg", datos: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]) },
    { nombre: "fotos/8/vacía.jpg", datos: new Uint8Array(0) },
    { nombre: "LÉAME.txt", datos: "Respaldo de Control de envíos, ñ y 😀.\r\n" },
  ];
  const zip = R.armarZip(archivos);
  const ruta = path.join(TMP, "respaldo-nube.zip");
  fs.writeFileSync(ruta, zip);
  const visto = py(["revisar", ruta]);
  revisar(visto.testzip === null, `zipfile de Python: testzip() no encuentra errores (zip de ${zip.length} bytes)`);
  revisar(JSON.stringify(visto.entradas.map((e) => e.nombre)) === JSON.stringify(archivos.map((x) => x.nombre)),
    "zipfile lee los mismos nombres, en orden, con ñ, tildes, € y emoji");
  revisar(visto.entradas.every((e, k) => e.sha256 === sha(archivos[k].datos) && e.tam === bytesDe(archivos[k].datos)),
    "zipfile saca los mismos bytes de cada archivo, también el vacío");
  revisar(visto.entradas.every((e) => e.banderas === 0x800 && e.metodo === 0 && e.sistema === 0 && e.version === 20),
    "sin comprimir, nombres marcados UTF-8 (bit 11), hecho en MS-DOS, versión 2.0");
  const [y, mes, d, h, mi, s] = visto.entradas[0].fecha;
  const diferencia = Math.abs(new Date(y, mes - 1, d, h, mi, s).getTime() - Date.now()) / 1000;
  revisar(diferencia < 120, `fecha y hora de ahora, en hora local (${visto.entradas[0].fecha.join("-")})`);
  if (process.platform === "win32") {
    const destino = path.join(TMP, "abierto-con-windows");
    let ok = false;
    let detalle = "";
    try {
      execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        "Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory($env:ZIP_ORIGEN, $env:ZIP_DESTINO)"],
      { env: { ...process.env, ZIP_ORIGEN: ruta, ZIP_DESTINO: destino }, stdio: ["ignore", "pipe", "pipe"] });
      ok = archivos.every((x) => {
        const f = path.join(destino, ...x.nombre.split("/"));
        return fs.existsSync(f) && sha(fs.readFileSync(f)) === sha(x.datos);
      });
    } catch (e) {
      detalle = String(e.stderr || e.message).trim();
    }
    revisar(ok, "Windows (System.IO.Compression de .NET) lo abre y saca los mismos archivos", detalle);
  }
  const r = await R.leer(zip);
  revisar(r.formato === "nube" && JSON.stringify(r.tablas) === JSON.stringify(tablas),
    `Respaldo.leer lo lee como "nube", con las mismas ${Object.keys(tablas).length} tablas`);
  const fotos = archivos.filter((x) => x.nombre.startsWith("fotos/"));
  revisar(r.fotos.size === fotos.length && fotos.every((x) => {
    const b = r.fotos.get(x.nombre.slice(6));
    return b && sha(b) === sha(x.datos);
  }), `y sus ${fotos.length} fotos, con las rutas sin "fotos/"`);
}

function bytesDe(datos) {
  return typeof datos === "string" ? Buffer.byteLength(datos, "utf8") : datos.length;
}

async function errores(R, hechos) {
  titulo("Lo que no es un respaldo, o está dañado: siempre el aviso en español");
  const al = azar(17122026);
  const basura = Buffer.alloc(20000).map(() => Math.floor(al() * 256));
  await esperarFalla("basura al azar", "no-es", () => R.leer(basura));
  await esperarFalla("un archivo vacío", "no-es", () => R.leer(new Uint8Array(0)));
  await esperarFalla("null", "no-es", () => R.leer(null));
  await esperarFalla("un texto en vez de bytes", "no-es", () => R.leer("hola"));
  await esperarFalla("un número", "no-es", () => R.leer(42));
  await esperarFalla("un zip sin envios.db ni datos.json", "no-es",
    () => R.leer(R.armarZip([{ nombre: "otra.txt", datos: "hola" }])));
  await esperarFalla("datos.json que no es JSON", "no-es",
    () => R.leer(R.armarZip([{ nombre: "datos.json", datos: "hola" }])));
  await esperarFalla("datos.json de otro sistema", "no-es",
    () => R.leer(R.armarZip([{ nombre: "datos.json", datos: JSON.stringify({ sistema: "Otro", tablas: {} }) }])));
  await esperarFalla("datos.json con una tabla que no es lista", "no-es",
    () => R.leer(R.armarZip([{ nombre: "datos.json", datos: JSON.stringify({ sistema: SISTEMA, tablas: { envios: 3 } }) }])));

  const m = hechos["migrada-4096"].bytes;
  await esperarFalla("zip cortado a la mitad", "danado", () => R.leer(m.subarray(0, m.length >> 1)));
  await esperarFalla("zip cortado con el final pegado", "danado",
    () => R.leer(Buffer.concat([m.subarray(0, Math.floor(m.length * 0.6)), m.subarray(m.length - 1500)])));
  const tocar = (cambio) => {
    const z = Buffer.from(m);
    const indice = indiceZip(z);
    cambio(z, indice, indice.entradas.find((e) => e.nombre === "envios.db"));
    return z;
  };
  await esperarFalla("un byte cambiado dentro de envios.db (CRC)", "danado", () => R.leer(tocar((z, i, e) => {
    z[datosDe(z, e) + 5000] ^= 0xff;
  })));
  await esperarFalla("zip con contraseña", "clave", () => R.leer(tocar((z, i, e) => {
    z[e.central + 8] |= 1;
    z[e.local + 6] |= 1;
  })));
  await esperarFalla("compresión desconocida (bzip2)", "formato", () => R.leer(tocar((z, i, e) => {
    z.writeUInt16LE(12, e.central + 10);
    z.writeUInt16LE(12, e.local + 8);
  })));
  await esperarFalla("zip64", "formato", () => R.leer(tocar((z, i) => {
    z.writeUInt16LE(0xffff, i.fin + 10);
  })));
  await esperarFalla("un archivo que dice medir 3 GB", "grande", () => R.leer(tocar((z, i, e) => {
    z.writeUInt32LE(3e9, e.central + 24);
  })));
  const muchos = R.armarZip(Array.from({ length: 50001 }, (_, k) => ({ nombre: `fotos/1/${k}.jpg`, datos: "" })));
  await esperarFalla("50.001 archivos en el zip", "grande", () => R.leer(muchos));
  const comprimido = Buffer.from(fs.readFileSync(path.join(hechos["completa-4096"].dir, "respaldo-comprimido.zip")));
  const e = indiceZip(comprimido).entradas.find((x) => x.nombre === "envios.db");
  for (let k = 0; k < 64; k++) comprimido[datosDe(comprimido, e) + 2000 + k] = k * 37;
  await esperarFalla("deflate dañado", "danado", () => R.leer(comprimido));

  titulo("Bases que la 1.4 nunca arma");
  const especial = (tipo) => {
    const zip = path.join(TMP, `especial-${tipo}.zip`);
    const hecho = py(["especial", tipo, zip]);
    return { zip: fs.readFileSync(zip), db: fs.readFileSync(hecho.db), hecho };
  };
  await esperarFalla("base en UTF-16", "formato", () => R.leer(especial("utf16").zip));
  await esperarFalla("tabla WITHOUT ROWID", "formato", () => R.leer(especial("sin-rowid").zip));
  await esperarFalla("columna calculada (GENERATED)", "formato", () => R.leer(especial("calculada").zip));
  await esperarFalla("un entero de 2^60", "numero", () => R.leer(especial("entero-enorme").zip));
  await esperarFalla("un id (rowid) de 2^60", "numero", () => R.leer(especial("rowid-enorme").zip));
  await esperarFalla("una base sin la tabla envios", "no-es", () => R.leer(especial("sin-envios").zip));
  const raro = especial("numero-largo");
  const t0 = performance.now();
  const leida = await R.leer(raro.zip);
  const ms = Math.round(performance.now() - t0);
  revisar(leida.tablas.envios[0].raro === raro.hecho.raro && raro.hecho.raro === `${"1".repeat(40000)}x` && ms < 1000,
    `un DEFAULT de 40.000 dígitos sale como texto, igual que en SQLite, en ${ms} ms (sin quedarse pensando)`);

  titulo("Páginas dañadas a propósito (base de páginas de 1024 con una fila que desborda)");
  const { db } = especial("desborde");
  const sana = await R.leer(R.armarZip([{ nombre: "envios.db", datos: db }]));
  const puntero = 2 * 1024 - 4;  // la única celda de la página 2 termina al final de la página
  revisar(sana.tablas.envios[0].notas === "ñ".repeat(3000) && db.readUInt32BE(puntero) === 3,
    "sana: la fila de 6.000 bytes se junta bien desde sus páginas de desborde");
  const danar = (que, cambio) => esperarFalla(que, "danado", () => {
    const copia = Buffer.from(db);
    cambio(copia);
    return R.leer(R.armarZip([{ nombre: "envios.db", datos: copia }]));
  });
  await danar("tipo de página desconocido", (b) => { b[1024] = 0; });
  await danar("demasiadas celdas para la página", (b) => { b.writeUInt16BE(0xffff, 1024 + 3); });
  await danar("una celda fuera de la página", (b) => { b.writeUInt16BE(0xfffe, 1024 + 8); });
  await danar("desborde que vuelve a su propia página (ciclo)", (b) => { b.writeUInt32BE(2, puntero); });
  await danar("desborde hacia una página que no existe", (b) => { b.writeUInt32BE(0x7fffffff, puntero); });
  await danar("cadena de desborde cortada", (b) => { b.writeUInt32BE(0, puntero); });
  await danar("tamaño de página imposible", (b) => { b.writeUInt16BE(3000, 16); });
  await danar("base cortada", (b) => { b.fill(0, 3 * 1024); });
  await esperarFalla("base cortada de verdad (menos páginas que las que dice)", "danado",
    () => R.leer(R.armarZip([{ nombre: "envios.db", datos: db.subarray(0, 3 * 1024) }])));
  await danar("texto que no es UTF-8", (b) => { b[2 * 1024 + 4 + 10] = 0xff; });
  await danar("CREATE TABLE sin paréntesis", (b) => { b[b.indexOf("CREATE TABLE envios (") + 20] = 0x20; });

  titulo("armarZip con datos que no sirven");
  await esperarFalla("un nombre con ..", "nombre", () => R.armarZip([{ nombre: "fotos/../x.jpg", datos: "" }]));
  await esperarFalla("un nombre repetido", "nombre",
    () => R.armarZip([{ nombre: "a.txt", datos: "" }, { nombre: "a.txt", datos: "" }]));
  await esperarFalla("datos que no son bytes ni texto", "datos", () => R.armarZip([{ nombre: "a.txt", datos: 5 }]));
  await esperarFalla("sin lista de archivos", "datos", () => R.armarZip("hola"));
}

async function alAzar(R, hechos) {
  titulo("Archivos dañados al azar (nunca un error crudo de JavaScript)");
  const m = hechos["migrada-4096"];
  const al = azar(20261217);
  const tam = 4096;
  const paginas = Math.floor(m.db.length / tam);
  const cuenta = { leidos: 0, avisos: {}, crudos: [] };
  const probar = async (bytes, que) => {
    try {
      await R.leer(bytes);
      cuenta.leidos++;
    } catch (e) {
      if (e && e.constructor === Error && e.codigo && !e.inesperado) cuenta.avisos[e.codigo] = (cuenta.avisos[e.codigo] || 0) + 1;
      else cuenta.crudos.push(`${que}: ${e && e.constructor && e.constructor.name} ${e && e.codigo} ${e && e.cause ? e.cause.stack : e && e.stack}`);
    }
  };
  const t0 = performance.now();
  for (let k = 0; k < 400; k++) {
    const copia = Buffer.from(m.db);
    for (let j = 1 + Math.floor(al() * 6); j > 0; j--) {
      const pagina = Math.floor(al() * paginas);
      // Más de la mitad cae en las cabeceras y punteros de las páginas, donde más daño hace.
      const pos = al() < 0.6 ? pagina * tam + (pagina === 0 ? 100 : 0) + Math.floor(al() * 40) : Math.floor(al() * copia.length);
      copia[pos] = Math.floor(al() * 256);
    }
    await probar(copia, `base ${k}`);
  }
  for (let k = 0; k < 200; k++) {
    const copia = Buffer.from(m.bytes);
    for (let j = 1 + Math.floor(al() * 4); j > 0; j--) {
      const pos = al() < 0.7 ? copia.length - 1 - Math.floor(al() * 4096) : Math.floor(al() * copia.length);
      copia[pos] = Math.floor(al() * 256);
    }
    await probar(copia, `zip ${k}`);
  }
  revisar(cuenta.crudos.length === 0,
    `600 archivos dañados en ${Math.round(performance.now() - t0)} ms: ${cuenta.leidos} se leyeron sin error, avisos ${JSON.stringify(cuenta.avisos)}, ${cuenta.crudos.length} errores crudos`,
    cuenta.crudos.slice(0, 4).join("\n          "));
}

async function principal() {
  const R = elArchivo();
  const hechos = await respaldosDeLaPc(R);
  await respaldoDeLaNube(R, hechos["completa-4096"]);
  await errores(R, hechos);
  await alAzar(R, hechos);
}

try {
  await principal();
} catch (e) {
  revisar(false, "la prueba se cortó", e && e.stack);
}

const tam = fs.statSync(ARCHIVO).size;
console.log(`\nstatic/respaldo.js: ${tam} bytes, ${CODIGO.split("\n").length} líneas. Python: ${PY.join(" ")}.`);
console.log(`${bien + fallas.length} comprobaciones: ${bien} bien, ${fallas.length} mal.`);
if (fallas.length) {
  console.log("Fallaron:");
  for (const f of fallas) console.log(`  - ${f}`);
  console.log(`Los archivos quedaron en ${TMP}`);
} else if (!process.env.RESPALDO_GUARDAR) {
  fs.rmSync(TMP, { recursive: true, force: true });
}
process.exitCode = fallas.length ? 1 : 0;
