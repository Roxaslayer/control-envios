#!/usr/bin/env python3
"""Pruebas del servidor. Solo biblioteca estándar: python pruebas.py

Arranca el servidor de verdad en un puerto libre, con una carpeta de datos
temporal (ENVIOS_DATOS), y lo usa como lo usa la página.
"""
import http.cookiejar
import io
import json
import os
import sqlite3
import tempfile
import threading
import unittest
from unittest import mock
import urllib.error
import urllib.request
import zipfile
from datetime import date, timedelta
from http.server import ThreadingHTTPServer
from pathlib import Path

TMP = tempfile.TemporaryDirectory()
os.environ["ENVIOS_DATOS"] = TMP.name

import server  # noqa: E402  (después de ENVIOS_DATOS)

JPG = b"\xff\xd8\xff\xe0" + b"\x00" * 200 + b"\xff\xd9"
HOY = date.today().isoformat()


class Cliente:
    """Un navegador: guarda su cookie y manda la cabecera de la página."""

    def __init__(self, base):
        self.base = base
        self.op = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))

    def pedir(self, metodo, ruta, datos=None, crudo=None, csrf=True, tipo="application/json"):
        cuerpo = crudo if crudo is not None else (json.dumps(datos).encode() if datos is not None else None)
        req = urllib.request.Request(self.base + ruta, data=cuerpo, method=metodo)
        if cuerpo is not None:
            req.add_header("Content-Type", tipo)
        if csrf:
            req.add_header("X-Requested-With", "control-envios")
        try:
            with self.op.open(req, timeout=30) as r:
                return r.status, r.read(), r.headers
        except urllib.error.HTTPError as e:
            with e:
                return e.code, e.read(), e.headers

    def json(self, metodo, ruta, datos=None, **kw):
        st, body, _ = self.pedir(metodo, ruta, datos, **kw)
        return st, (json.loads(body) if body and body[:1] in b"[{n" else body)


def formulario(e, **cambios):
    """Un envío como lo manda la página: los montos escritos, no en centavos."""
    d = dict(e)
    for k in ("monto_total", "monto_cancelado"):
        d[k] = f"{d[k] / 100:.2f}"
    d.update(cambios)
    return d


class Base(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        server.init_db()
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        cls.httpd.daemon_threads = True
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()
        cls.base = f"http://127.0.0.1:{cls.httpd.server_address[1]}"
        cls.admin = Cliente(cls.base)
        estado = cls.admin.json("GET", "/api/estado")[1]
        if not estado["configurado"]:
            st, r = cls.admin.json("POST", "/api/configurar",
                                   {"nombre": "Ana", "pin": "1234", "oficina": "Atamo"})
            assert st == 200, r
        else:
            server.LIMITER.state.clear()
            cls.entrar(cls.admin, "Ana", "1234")
        cls.empresa = cls.admin.json("GET", "/api/empresas")[1][0]["id"]

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    @classmethod
    def entrar(cls, cliente, nombre, pin):
        personas = cliente.json("GET", "/api/estado")[1]["personas"]
        pid = next(p["id"] for p in personas if p["nombre"] == nombre)
        return cliente.json("POST", "/api/entrar", {"persona_id": pid, "pin": pin})

    def setUp(self):
        server.LIMITER.state.clear()

    def nuevo_envio(self, cliente=None, **campos):
        datos = {"empresa_id": self.empresa, "tipo": "salida", "fecha": HOY, "rem_nombre": "Luis",
                 "rem_apellido": "Pérez", "rem_cel": "0414-1234567", "monto_total": "10",
                 "moneda": "USD", "forma_pago": "efectivo"}
        datos.update(campos)
        st, r = (cliente or self.admin).json("POST", "/api/envios", datos)
        self.assertEqual(st, 201, r)
        return r

    def empleado(self, nombre="Beto"):
        st, lista = self.admin.json("GET", "/api/personas")
        if not any(p["nombre"] == nombre for p in lista):
            st, r = self.admin.json("POST", "/api/personas", {"nombre": nombre, "pin": "5678"})
            self.assertEqual(st, 201, r)
        c = Cliente(self.base)
        st, r = self.entrar(c, nombre, "5678")
        self.assertEqual(st, 200, r)
        return c


class Personas(Base):
    def test_el_pin_de_la_administracion_solo_desde_la_pc(self):
        # Un teléfono del wifi no puede crear el PIN de la administración
        with mock.patch.object(server.Handler, "is_this_pc", lambda self: False):
            c = Cliente(self.base)
            self.assertFalse(c.json("GET", "/api/estado")[1]["esta_pc"])
            st, _ = c.json("POST", "/api/configurar", {"nombre": "Intruso", "pin": "9999"})
            self.assertEqual(st, 403)
        self.assertTrue(Cliente(self.base).json("GET", "/api/estado")[1]["esta_pc"])

    def test_nombres_iguales_aunque_se_escriban_distinto(self):
        st, r = self.admin.json("POST", "/api/personas", {"nombre": "Ángela", "pin": "5678"})
        self.assertEqual(st, 201, r)
        # Otra mayúscula, la tilde escrita como letra + tilde, todo en mayúsculas: es la misma
        for otro in ("ángela", "A\u0301ngela", "ÁNGELA"):
            st, _ = self.admin.json("POST", "/api/personas", {"nombre": otro, "pin": "5678"})
            self.assertEqual(st, 409, otro)
        # Un carácter invisible que da vuelta el texto
        st, _ = self.admin.json("POST", "/api/personas", {"nombre": "Ana\u202eLuz", "pin": "5678"})
        self.assertEqual(st, 400)
        # Se guarda en una sola forma
        st, r = self.admin.json("POST", "/api/personas", {"nombre": "Jose\u0301 Luis", "pin": "5678"})
        self.assertEqual(st, 201, r)
        self.assertEqual(r["nombre"], "Jos\u00e9 Luis")
        # Renombrar a un nombre que ya existe escrito de otra forma
        st, _ = self.admin.json("PUT", f"/api/personas/{r['id']}", {"nombre": "\u00c1NGELA"})
        self.assertEqual(st, 409)

    def test_sin_sesion_no_entra(self):
        st, _ = Cliente(self.base).json("GET", "/api/envios")
        self.assertEqual(st, 401)

    def test_estado_no_dice_mas_de_la_cuenta(self):
        st, r = Cliente(self.base).json("GET", "/api/estado")
        self.assertEqual(st, 200)
        self.assertTrue(r["configurado"])
        self.assertFalse(r["sesion"])
        for p in r["personas"]:
            self.assertEqual(set(p), {"id", "nombre"})

    def test_pin_equivocado_y_freno(self):
        c = Cliente(self.base)
        for _ in range(5):
            st, _ = self.entrar(c, "Ana", "0000")
            self.assertEqual(st, 401)
        st, r = self.entrar(c, "Ana", "1234")
        self.assertEqual(st, 429, r)

    def test_empleado_no_hace_cosas_de_administracion(self):
        c = self.empleado()
        e = self.nuevo_envio(c)
        self.assertEqual(c.json("DELETE", f"/api/envios/{e['id']}")[0], 403)
        self.assertEqual(c.json("GET", "/api/personas")[0], 403)
        self.assertEqual(c.json("POST", "/api/empresas", {"nombre": "X"})[0], 403)
        self.assertEqual(c.json("GET", "/api/bitacora")[0], 403)
        self.assertEqual(c.json("GET", "/api/respaldo")[0], 403)
        self.assertEqual(c.json("PUT", "/api/ajustes", {"oficina": "X"})[0], 403)
        # Lo de todos los días sí
        self.assertEqual(c.json("PUT", f"/api/envios/{e['id']}", formulario(e, estado="enviado"))[0], 200)
        self.assertEqual(c.json("GET", "/api/cierre")[0], 200)

    def test_desactivar_corta_la_sesion(self):
        c = self.empleado("Carla")
        pid = next(p["id"] for p in self.admin.json("GET", "/api/personas")[1] if p["nombre"] == "Carla")
        self.assertEqual(self.admin.json("PUT", f"/api/personas/{pid}", {"activo": False})[0], 200)
        self.assertEqual(c.json("GET", "/api/envios")[0], 401)
        nombres = [p["nombre"] for p in Cliente(self.base).json("GET", "/api/estado")[1]["personas"]]
        self.assertNotIn("Carla", nombres)
        self.admin.json("PUT", f"/api/personas/{pid}", {"activo": True})

    def test_queda_una_administracion(self):
        yo = self.admin.json("GET", "/api/estado")[1]["yo"]
        st, r = self.admin.json("PUT", f"/api/personas/{yo['id']}", {"rol": "empleado"})
        self.assertEqual(st, 400, r)
        st, r = self.admin.json("PUT", f"/api/personas/{yo['id']}", {"activo": False})
        self.assertEqual(st, 400, r)

    def test_nombre_repetido(self):
        st, _ = self.admin.json("POST", "/api/personas", {"nombre": "ana", "pin": "9999"})
        self.assertEqual(st, 409)

    def test_cambiar_mi_pin(self):
        c = self.empleado("Dora")
        self.assertEqual(c.json("POST", "/api/pin", {"actual": "mal", "nuevo": "4321"})[0], 400)
        self.assertEqual(c.json("POST", "/api/pin", {"actual": "5678", "nuevo": "4321"})[0], 200)
        self.assertEqual(c.json("GET", "/api/envios")[0], 200)  # sigue dentro con la sesión nueva
        self.assertEqual(self.entrar(Cliente(self.base), "Dora", "4321")[0], 200)

    def test_sin_cabecera_no_escribe(self):
        st, _ = self.admin.json("POST", "/api/envios", {"empresa_id": self.empresa}, csrf=False)
        self.assertEqual(st, 403)


class Bitacora(Base):
    def test_cambios_quedan_con_su_nombre(self):
        c = self.empleado()
        e = self.nuevo_envio(c, guia="")
        self.assertEqual(e["creado_por_nombre"], "Beto")
        st, e2 = self.admin.json("PUT", f"/api/envios/{e['id']}", formulario(e, estado="enviado", guia="Z-1"))
        self.assertEqual(st, 200)
        self.assertEqual(e2["actualizado_por_nombre"], "Ana")
        hist = self.admin.json("GET", f"/api/envios/{e['id']}/historial")[1]
        self.assertEqual(hist[0]["persona"], "Ana")
        self.assertIn("Estado: Pendiente → Enviado", hist[0]["detalle"])
        self.assertIn("Guía: vacío → «Z-1»", hist[0]["detalle"])
        self.assertEqual(hist[-1]["accion"], "crear")
        self.assertEqual(hist[-1]["persona"], "Beto")

    def test_guardar_sin_cambios_no_anota(self):
        e = self.nuevo_envio()
        self.admin.json("PUT", f"/api/envios/{e['id']}", formulario(e))
        hist = self.admin.json("GET", f"/api/envios/{e['id']}/historial")[1]
        self.assertEqual([h["accion"] for h in hist], ["crear"])

    def test_aviso(self):
        e = self.nuevo_envio(tipo="entrada", estado="en_oficina", des_nombre="Rosa", des_cel="04121112233")
        st, r = self.admin.json("POST", f"/api/envios/{e['id']}/aviso", {"a": "des"})
        self.assertEqual(st, 200, r)
        self.assertTrue(r["avisado"])
        hist = self.admin.json("GET", f"/api/envios/{e['id']}/historial")[1]
        self.assertIn("Rosa", hist[0]["detalle"])


class Cierre(Base):
    def caja(self, dia=HOY, empresa=None):
        ruta = f"/api/cierre?fecha={dia}" + (f"&empresa={empresa}" if empresa else "")
        return self.admin.json("GET", ruta)[1]

    def test_cobros_por_cambio_y_eliminacion(self):
        otra = self.admin.json("POST", "/api/empresas", {"nombre": "Caja prueba"})[1]["id"]
        e = self.nuevo_envio(empresa_id=otra, monto_total="10")
        self.assertEqual(self.caja(empresa=otra)["totales"]["USD"]["total"], 1000)
        self.admin.json("PUT", f"/api/envios/{e['id']}", formulario(e, monto_total="12,50"))
        c = self.caja(empresa=otra)
        self.assertEqual(c["totales"]["USD"]["total"], 1250)
        self.assertEqual(len(c["movimientos"]), 2)
        self.assertEqual(c["totales"]["USD"]["formas"]["efectivo"], 1250)
        self.admin.json("DELETE", f"/api/envios/{e['id']}")
        self.assertEqual(self.caja(empresa=otra)["totales"]["USD"]["total"], 0)

    def test_cambio_de_moneda(self):
        otra = self.admin.json("POST", "/api/empresas", {"nombre": "Caja moneda"})[1]["id"]
        e = self.nuevo_envio(empresa_id=otra, monto_total="10")
        self.admin.json("PUT", f"/api/envios/{e['id']}", formulario(e, moneda="Bs", monto_total="3500"))
        t = self.caja(empresa=otra)["totales"]
        self.assertEqual(t["USD"]["total"], 0)
        self.assertEqual(t["Bs"]["total"], 350000)

    def test_que_se_cobra_aqui(self):
        otra = self.admin.json("POST", "/api/empresas", {"nombre": "Caja reglas"})[1]["id"]
        # Sale con cobro a destino: lo cobra la otra oficina
        self.nuevo_envio(empresa_id=otra, cobro_destino=True, monto_total="20")
        # Llega con cobro a destino y aquí se cobraron 5
        self.nuevo_envio(empresa_id=otra, tipo="entrada", estado="en_oficina", des_nombre="Rosa",
                         cobro_destino=True, monto_total="20", monto_cancelado="5")
        # Llega ya pagado: nada
        self.nuevo_envio(empresa_id=otra, tipo="entrada", estado="en_oficina", monto_total="30")
        c = self.caja(empresa=otra)
        self.assertEqual(c["totales"]["USD"]["total"], 500)
        self.assertEqual(c["registrados"], {"salidas": 1, "entradas": 2})

    def test_fecha_pasada_va_a_su_dia(self):
        otra = self.admin.json("POST", "/api/empresas", {"nombre": "Caja ayer"})[1]["id"]
        ayer = (date.today() - timedelta(days=1)).isoformat()
        self.nuevo_envio(empresa_id=otra, fecha=ayer, monto_total="7")
        self.assertEqual(self.caja(ayer, otra)["totales"]["USD"]["total"], 700)
        self.assertEqual(self.caja(HOY, otra)["totales"], {})

    def test_entregados_del_dia(self):
        otra = self.admin.json("POST", "/api/empresas", {"nombre": "Caja entregas"})[1]["id"]
        vacia = self.admin.json("POST", "/api/empresas", {"nombre": "Caja sin entregas"})[1]["id"]
        # Uno se registra ya entregado y otro pasa a entregado después
        self.nuevo_envio(empresa_id=otra, tipo="entrada", estado="entregado", monto_total="3")
        e = self.nuevo_envio(empresa_id=otra, tipo="entrada", estado="en_oficina", monto_total="4")
        self.assertEqual(self.caja(empresa=otra)["entregados"], 1)
        self.admin.json("PUT", f"/api/envios/{e['id']}", formulario(e, estado="entregado"))
        self.assertEqual(self.caja(empresa=otra)["entregados"], 2)
        self.assertEqual(self.caja(empresa=vacia)["entregados"], 0)

    def test_la_bcv_repetida_no_se_anota_dos_veces(self):
        con = server.connect()
        try:
            self.assertTrue(server.guardar_tasa(con, "2026-01-09", "70.0000", "bcv"))
            self.assertFalse(server.guardar_tasa(con, "2026-01-09", "70.0000", "bcv"))
            self.assertTrue(server.guardar_tasa(con, "2026-01-09", "71.0000", "bcv"))
            con.commit()
        finally:
            con.close()

    def test_tasa_y_equivalente(self):
        otra = self.admin.json("POST", "/api/empresas", {"nombre": "Caja tasa"})[1]["id"]
        st, r = self.admin.json("POST", "/api/tasa", {"valor": "100,5", "fecha": HOY})
        self.assertEqual(st, 200, r)
        self.assertEqual(r["hoy"]["valor"], "100.5000")
        self.nuevo_envio(empresa_id=otra, monto_total="10")
        self.nuevo_envio(empresa_id=otra, moneda="Bs", monto_total="201")
        c = self.caja(empresa=otra)
        self.assertEqual(c["equivalente"]["en_bs"], 120600)   # 10 × 100,5 + 201
        self.assertEqual(c["equivalente"]["en_usd"], 1200)    # 10 + 201 / 100,5
        self.assertEqual(self.admin.json("POST", "/api/tasa", {"valor": "abc"})[0], 400)

    def test_la_del_bcv_no_pisa_la_escrita(self):
        con = server.connect()
        try:
            server.guardar_tasa(con, "2026-01-02", "50.0000", "manual")
            self.assertFalse(server.guardar_tasa(con, "2026-01-02", "60.0000", "bcv"))
            self.assertEqual(server.tasa_de(con, "2026-01-05")["valor"], "50.0000")
            con.commit()
        finally:
            con.close()


class Tasa(unittest.TestCase):
    MUESTRA = ('<div id="dolar" class="col-sm-12"><div class="field-content"><div class="row">'
               '<div class="col-sm-6"><span> USD</span></div><div class="col-sm-6 centrado">'
               '<strong> 286,56860000 </strong></div></div></div></div>'
               '<span>Fecha Valor:</span> <span class="date-display-single" property="dc:date" '
               'datatype="xsd:dateTime" content="2026-12-18T00:00:00-04:00">Jueves, 18 Diciembre 2026</span>')

    def test_lee_la_pagina(self):
        self.assertEqual(server.leer_tasa_bcv(self.MUESTRA), {"valor": "286.5686", "fecha": "2026-12-18"})

    def test_pagina_rara(self):
        self.assertIsNone(server.leer_tasa_bcv("<html>mantenimiento</html>"))
        self.assertIsNone(server.leer_tasa_bcv(self.MUESTRA.replace("286,56860000", "0")))

    def test_pagina_guardada(self):
        p = Path(os.environ.get("BCV_HTML", ""))
        if not p.is_file():
            self.skipTest("sin página del BCV guardada (BCV_HTML)")
        self.assertIsNotNone(server.leer_tasa_bcv(p.read_text("utf-8", "replace")))


class Fotos(Base):
    def test_subir_ver_repetir_y_quitar(self):
        e = self.nuevo_envio()
        clave = "a" * 24
        st, r = self.admin.json("POST", f"/api/envios/{e['id']}/fotos?clase=guia&clave={clave}",
                                crudo=JPG, tipo="image/jpeg")
        self.assertEqual(st, 201, r)
        fid = r["id"]
        st, r = self.admin.json("POST", f"/api/envios/{e['id']}/fotos?clase=guia&clave={clave}",
                                crudo=JPG, tipo="image/jpeg")
        self.assertEqual((st, r["repetida"]), (200, True))
        lista = self.admin.json("GET", f"/api/envios/{e['id']}/fotos")[1]
        self.assertEqual(len(lista), 1)
        self.assertEqual(lista[0]["persona"], "Ana")
        st, body, h = self.admin.pedir("GET", f"/api/fotos/{fid}")
        self.assertEqual((st, body), (200, JPG))
        self.assertEqual(h["Content-Type"], "image/jpeg")
        uno = next(x for x in self.admin.json("GET", "/api/envios")[1] if x["id"] == e["id"])
        self.assertEqual(uno["fotos"], 1)
        # Otra persona no puede quitarla; la administración sí
        c = self.empleado()
        self.assertEqual(c.json("DELETE", f"/api/fotos/{fid}")[0], 403)
        self.assertEqual(self.admin.json("DELETE", f"/api/fotos/{fid}")[0], 200)
        self.assertEqual(self.admin.pedir("GET", f"/api/fotos/{fid}")[0], 404)
        # Descartada, no borrada
        self.assertTrue(any((Path(TMP.name) / "fotos" / str(e["id"])).glob("guia-*.jpg")))

    def test_solo_jpg(self):
        e = self.nuevo_envio()
        st, _ = self.admin.json("POST", f"/api/envios/{e['id']}/fotos?clase=paquete&clave={'b' * 24}",
                                crudo=b"<svg onload=alert(1)>" + b" " * 200, tipo="image/jpeg")
        self.assertEqual(st, 400)
        st, _ = self.admin.json("POST", f"/api/envios/{e['id']}/fotos?clase=x&clave={'c' * 24}",
                                crudo=JPG, tipo="image/jpeg")
        self.assertEqual(st, 400)
        st, _ = self.admin.json("POST", f"/api/envios/{e['id']}/fotos?clase=paquete&clave=corta",
                                crudo=JPG, tipo="image/jpeg")
        self.assertEqual(st, 400)

    def test_demasiado_grande(self):
        e = self.nuevo_envio()
        st, _, _ = self.admin.pedir("POST", f"/api/envios/{e['id']}/fotos?clase=paquete&clave={'d' * 24}",
                                    crudo=JPG + b"\x00" * server.MAX_FOTO, tipo="image/jpeg")
        self.assertEqual(st, 413)

    def test_respaldo_trae_fotos(self):
        e = self.nuevo_envio()
        self.admin.json("POST", f"/api/envios/{e['id']}/fotos?clase=paquete&clave={'e' * 24}",
                        crudo=JPG, tipo="image/jpeg")
        st, body, h = self.admin.pedir("GET", "/api/respaldo")
        self.assertEqual(st, 200)
        z = zipfile.ZipFile(io.BytesIO(body))
        nombres = z.namelist()
        self.assertIn("envios.db", nombres)
        self.assertTrue(any(n.startswith(f"fotos/{e['id']}/paquete-") for n in nombres))


class PorRetirar(Base):
    def test_viejos(self):
        otra = self.admin.json("POST", "/api/empresas", {"nombre": "Retiro"})[1]["id"]
        hace = (date.today() - timedelta(days=10)).isoformat()
        self.nuevo_envio(empresa_id=otra, tipo="entrada", estado="en_oficina", fecha=hace, des_nombre="Rosa")
        self.nuevo_envio(empresa_id=otra, tipo="entrada", estado="en_oficina", des_nombre="Juan")
        r = self.admin.json("GET", f"/api/resumen?empresa={otra}")[1]
        self.assertEqual((r["por_retirar"], r["viejos"], r["dias_retirar"]), (2, 1, 7))
        lista = self.admin.json("GET", f"/api/envios?empresa={otra}&viejos=1")[1]
        self.assertEqual([x["des_nombre"] for x in lista], ["Rosa"])
        self.admin.json("PUT", "/api/ajustes", {"dias_retirar": 20})
        self.assertEqual(self.admin.json("GET", f"/api/resumen?empresa={otra}")[1]["viejos"], 0)
        self.admin.json("PUT", "/api/ajustes", {"dias_retirar": 7})
        self.assertEqual(self.admin.json("PUT", "/api/ajustes", {"dias_retirar": 0})[0], 400)


class Migracion(unittest.TestCase):
    """Una base de la versión 1.3 se pone al día sin perder nada."""

    V13 = """
    CREATE TABLE empresas (id INTEGER PRIMARY KEY, nombre TEXT NOT NULL UNIQUE COLLATE NOCASE,
      orden INTEGER NOT NULL DEFAULT 0, creado TEXT NOT NULL DEFAULT (datetime('now','localtime')));
    CREATE TABLE envios (id INTEGER PRIMARY KEY, empresa_id INTEGER NOT NULL REFERENCES empresas(id),
      tipo TEXT NOT NULL, fecha TEXT NOT NULL, guia TEXT NOT NULL DEFAULT '',
      estado TEXT NOT NULL DEFAULT 'pendiente', moneda TEXT NOT NULL DEFAULT 'USD',
      rem_nombre TEXT NOT NULL DEFAULT '', rem_apellido TEXT NOT NULL DEFAULT '',
      rem_cedula TEXT NOT NULL DEFAULT '', rem_cel TEXT NOT NULL DEFAULT '', destino TEXT NOT NULL DEFAULT '',
      cobro_destino INTEGER NOT NULL DEFAULT 0, rem_paquete TEXT NOT NULL DEFAULT '',
      monto_total INTEGER NOT NULL DEFAULT 0, des_nombre TEXT NOT NULL DEFAULT '',
      des_apellido TEXT NOT NULL DEFAULT '', des_cedula TEXT NOT NULL DEFAULT '',
      des_cel TEXT NOT NULL DEFAULT '', des_paquete TEXT NOT NULL DEFAULT '',
      monto_cancelado INTEGER NOT NULL DEFAULT 0, notas TEXT NOT NULL DEFAULT '',
      eliminado INTEGER NOT NULL DEFAULT 0,
      creado TEXT NOT NULL DEFAULT (datetime('now','localtime')),
      actualizado TEXT NOT NULL DEFAULT (datetime('now','localtime')));
    CREATE TABLE ajustes (clave TEXT PRIMARY KEY, valor TEXT NOT NULL);
    CREATE TABLE sesiones (token_hash TEXT PRIMARY KEY, expira TEXT NOT NULL);
    """

    def test_de_13_a_14(self):
        viejo = server.hash_pin("2468", iterations=1000)
        with tempfile.TemporaryDirectory() as d:
            db = Path(d) / "envios.db"
            con = sqlite3.connect(db)
            con.executescript(self.V13)
            con.execute("INSERT INTO empresas (id, nombre) VALUES (1, 'Zoom')")
            con.execute("INSERT INTO envios (empresa_id, tipo, fecha, rem_nombre, monto_total) "
                        "VALUES (1, 'salida', '2026-12-10', 'Luis', 1500)")
            con.execute("INSERT INTO envios (empresa_id, tipo, fecha, des_nombre, cobro_destino, monto_total, "
                        "monto_cancelado, estado) VALUES (1, 'entrada', '2026-12-11', 'Rosa', 1, 900, 400, 'en_oficina')")
            con.execute("INSERT INTO ajustes VALUES ('pin', ?), ('oficina', 'Atamo')", (viejo,))
            con.execute("INSERT INTO sesiones VALUES ('x', '2099-01-01T00:00:00')")
            con.commit()
            con.close()
            antes = (server.DATA_DIR, server.DB_PATH)
            server.DATA_DIR, server.DB_PATH = Path(d), db
            try:
                server.init_db()
                server.init_db()  # dos veces: no repite nada
            finally:
                server.DATA_DIR, server.DB_PATH = antes
            con = sqlite3.connect(db)
            con.row_factory = sqlite3.Row
            try:
                self.assertEqual(con.execute("PRAGMA user_version").fetchone()[0], 1)
                p = con.execute("SELECT * FROM personas").fetchall()
                self.assertEqual(len(p), 1)
                self.assertEqual((p[0]["nombre"], p[0]["rol"]), ("Administración", "admin"))
                self.assertTrue(server.check_pin("2468", p[0]["pin"]))
                self.assertIsNone(con.execute("SELECT 1 FROM ajustes WHERE clave = 'pin'").fetchone())
                self.assertEqual(con.execute("SELECT valor FROM ajustes WHERE clave = 'oficina'").fetchone()[0],
                                 "Atamo")
                self.assertEqual(con.execute("SELECT COUNT(*) FROM sesiones").fetchone()[0], 0)
                cobros = con.execute("SELECT fecha, monto FROM cobros ORDER BY fecha").fetchall()
                self.assertEqual([tuple(c) for c in cobros], [("2026-12-10", 1500), ("2026-12-11", 400)])
                desde = [r[0] for r in con.execute("SELECT estado_desde FROM envios ORDER BY id")]
                self.assertEqual(desde, ["2026-12-10", "2026-12-11"])
            finally:
                con.close()


class Montos(unittest.TestCase):
    def test_formas(self):
        for texto, c in (("1.234,56", 123456), ("1,234.56", 123456), ("12,5", 1250), ("Bs 3", 300), ("", 0)):
            self.assertEqual(server.to_cents(texto), c, texto)
        for malo in ("abc", "1e5", "-3", True):
            with self.assertRaises(server.BadRequest):
                server.to_cents(malo)

    def test_tasa(self):
        self.assertEqual(server.to_tasa("886,2271"), "886.2271")
        self.assertEqual(server.to_tasa("1.234,5"), "1234.5000")
        for malo in ("0", "", "-1", "x"):
            with self.assertRaises(server.BadRequest):
                server.to_tasa(malo)


if __name__ == "__main__":
    unittest.main(verbosity=1)
