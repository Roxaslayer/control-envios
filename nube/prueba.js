/* Control de envíos · prueba de la nube, sin Cloudflare: worker.js entero en esta computadora, con un depósito R2 de
   mentira y la base en el SQLite de Node (el mismo motor que usa Cloudflare por dentro).

     node nube/prueba.js                 todas las pruebas (no abre puertos ni sale a internet)
     node nube/prueba.js --pc            además arranca la versión de la PC (server.py, con una carpeta de datos temporal)
                                         y les hace los mismos pedidos a las dos: tienen que contestar lo mismo. Al final
                                         trae a una nube nueva el respaldo que da la PC, como lo haría la oficina, y
                                         compara lo que muestran las dos. Abre un puerto en 127.0.0.1 y pide Python 3
                                         (o la variable PYTHON). Con --guardar-respaldo <archivo> deja ese respaldo de
                                         la PC en un archivo, para probar «Traer los datos de la PC» en la página.
     node nube/prueba.js --servir 8790   deja una nube de prueba abierta en http://127.0.0.1:8790, para verla en el
                                         navegador. La clave de registro es la de CODIGO, aquí abajo. */
import fs from "fs";
import os from "os";
import net from "net";
import path from "path";
import http from "http";
import assert from "assert";
import crypto from "crypto";
import { spawn, spawnSync } from "child_process";
import { createRequire } from "module";
import { fileURLToPath } from "url";
import { DatabaseSync } from "node:sqlite";
import worker, { equivalencia } from "./worker.js";
import { Oficina } from "./worker.js";
import { reloj, hoy, veIso, aCentavos, aTasa, fechaValida, nombreValido, claveNombre } from "./base.js";
import { sha256, comprobarPin } from "./acceso.js";
import { leerTasaBcv, BCV_URL } from "./bcv.js";
import { VERSION } from "./reglas.js";

const AQUI = path.dirname(fileURLToPath(import.meta.url)), RAIZ = path.join(AQUI, ".."), PUB = path.join(AQUI, "publico");
const ARGS = process.argv.slice(2);
createRequire(import.meta.url)("../static/respaldo.js");
createRequire(import.meta.url)("../static/traer.js");
const { Respaldo, Traer } = globalThis;

/* Valores de estas pruebas (no son de ninguna oficina ni de ninguna nube de verdad). */
const CODIGO = "codigo-de-registro-de-prueba";
const PIN_ADMIN = "4826", PIN_ANA = "1357", PIN_LUIS = "2580";
const JPG = (n) => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...Array.from({ length: 400 }, (_, i) => (i * n + 7) % 256)]);
const JPG1 = JPG(3), JPG2 = JPG(5), JPG3 = JPG(11);
const TEXTO = new TextEncoder().encode("esto no es una foto ".repeat(20));
const BCV_PAGINA = (valor, fecha) => `<html><body><div id="dolar" class="col-sm-12"><div class="field-content">`
  + `<span> USD</span><strong> ${valor} </strong></div></div>`
  + `<div class="pull-right dinpro center"><span>Fecha Valor:</span> <span class="date-display-single" `
  + `property="dc:date" datatype="xsd:dateTime" content="${fecha}T00:00:00-04:00">Viernes, 18 Diciembre 2026</span></div></body></html>`;

/* La página que entrega Cloudflare: la arma armar.js. */
const armado = spawnSync(process.execPath, [path.join(AQUI, "armar.js")], { encoding: "utf8" });
if (armado.status !== 0) throw new Error("No se pudo armar la página:\n" + armado.stdout + armado.stderr);

/* ------------------------------------------------------------ Cloudflare de mentira */
/* El almacén de un Durable Object: sql.exec(...).toArray() y transactionSync, sobre el SQLite de Node. Las llaves
   foráneas quedan activas: si la nube borra o agrega en un orden que las rompe, la prueba lo ve. */
class Almacen {
  constructor() {
    this.bd = new DatabaseSync(":memory:");
    this.bd.exec("PRAGMA foreign_keys = ON");
    this.nivel = 0;
    this.sql = { exec: (q, ...p) => { const filas = this.bd.prepare(q).all(...p); return { toArray: () => filas.map((f) => Object.assign({}, f)) }; } };
  }
  transactionSync(fn) {
    const punto = "p" + this.nivel;
    this.bd.exec(this.nivel ? "SAVEPOINT " + punto : "BEGIN IMMEDIATE");
    this.nivel++;
    try {
      const r = fn();
      if (r && typeof r.then === "function") throw new Error("transactionSync no puede esperar");
      this.nivel--;
      this.bd.exec(this.nivel ? "RELEASE " + punto : "COMMIT");
      return r;
    } catch (e) {
      this.nivel--;
      this.bd.exec(this.nivel ? "ROLLBACK TO " + punto + "; RELEASE " + punto : "ROLLBACK");
      throw e;
    }
  }
  todos(q, ...p) { return this.sql.exec(q, ...p).toArray(); }
}
/* El depósito R2: get, put y delete (uno o varios). */
class R2 {
  constructor() { this.m = new Map(); this.caido = false; }
  async get(k) {
    if (this.caido) throw new Error("depósito caído");
    const v = this.m.get(k);
    return v ? { size: v.length, body: new Blob([v]).stream() } : null;
  }
  async put(k, v) {
    if (this.caido) throw new Error("depósito caído");
    this.m.set(k, new Uint8Array(v instanceof Uint8Array ? v : await new Response(v).arrayBuffer()));
    return { key: k };
  }
  async delete(k) { for (const x of [].concat(k)) this.m.delete(x); }
}
/* Los archivos de la página, con las cabeceras de _headers, como los entrega Cloudflare. */
const TIPOS = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json" };
const CABECERAS = fs.readFileSync(path.join(PUB, "_headers"), "utf8").split("\n").filter((l) => /^\s+\S+:/.test(l)).map((l) => {
  const i = l.indexOf(":");
  return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
});
const ASSETS = { async fetch(req) {
  const u = new URL(req.url);
  let f = path.normalize(path.join(PUB, decodeURIComponent(u.pathname === "/" ? "/index.html" : u.pathname)));
  if (!path.extname(f) && fs.existsSync(f + ".html")) f += ".html";   // /privacidad → privacidad.html
  if (!f.startsWith(PUB + path.sep) || path.basename(f) === "_headers" || !fs.existsSync(f) || fs.statSync(f).isDirectory()) {
    return new Response("No existe", { status: 404 });
  }
  return new Response(fs.readFileSync(f), { headers: [["Content-Type", TIPOS[path.extname(f)] || "application/octet-stream"], ...CABECERAS] });
} };

/* Una nube nueva, vacía. `reiniciar` hace lo que Cloudflare cuando duerme y despierta a la oficina: otra Oficina, los
   mismos datos. */
function nuevaNube(extra, base) {
  const almacen = new Almacen();
  let viva = null;
  const env = Object.assign({ FOTOS: new R2(), ASSETS, REGISTRO: CODIGO }, extra || {});
  const oficina = () => (viva = viva || new Oficina({ storage: almacen, blockConcurrencyWhile: (fn) => fn() }, env));
  env.OFICINA = { idFromName: (n) => n, get: () => ({ fetch: (r, init) => oficina().fetch(r instanceof Request ? r : new Request(r, init)) }) };
  return {
    base: base || "https://envios.ejemplo.com", env, almacen,
    enviar: (req) => worker.fetch(req, env),
    reiniciar() { viva = null; },
    async cron() {
      const esperas = [];
      await worker.scheduled({ cron: "7 */3 * * *" }, env, { waitUntil: (p) => esperas.push(p) });
      await Promise.all(esperas);
    },
  };
}

/* Un navegador: guarda sus cookies y manda lo mismo que la página (X-Requested-With y el origen). */
class Navegador {
  constructor(lado, ip) { this.lado = lado; this.ip = ip || "190.9.1.1"; this.g = {}; }
  async pedir(metodo, ruta, cuerpo, cabeceras) {
    const h = Object.assign({ "CF-Connecting-IP": this.ip }, cabeceras || {});
    if (metodo !== "GET" && metodo !== "HEAD") {
      if (!("X-Requested-With" in h)) h["X-Requested-With"] = "control-envios";
      if (!("Origin" in h)) h.Origin = this.lado.base;
    }
    for (const [k, v] of Object.entries(h)) if (v === "") delete h[k];
    const galletas = Object.entries(this.g).map(([k, v]) => k + "=" + v).join("; ");
    if (galletas) h.Cookie = galletas;
    let body;
    if (cuerpo instanceof Uint8Array) { body = cuerpo; h["Content-Type"] = "image/jpeg"; }
    else if (typeof cuerpo === "string") { body = cuerpo; h["Content-Type"] = "application/json"; }
    else if (cuerpo !== null && cuerpo !== undefined) { body = JSON.stringify(cuerpo); h["Content-Type"] = "application/json"; }
    const url = this.lado.base + (ruta[0] === "!" ? ruta.slice(1) : "/api" + ruta);
    const r = await this.lado.enviar(new Request(url, { method: metodo, headers: h, body, redirect: "manual" }));
    for (const c of r.headers.getSetCookie()) {
      const par = c.split(";")[0], i = par.indexOf("=");
      if (/Max-Age=0(;|$)/i.test(c)) delete this.g[par.slice(0, i)]; else this.g[par.slice(0, i)] = par.slice(i + 1);
    }
    const tipo = r.headers.get("Content-Type") || "";
    const sale = { status: r.status, headers: r.headers, galletas: r.headers.getSetCookie(), datos: null, texto: null, bytes: null };
    if (tipo.includes("json")) sale.datos = await r.json();
    // Sin quitar la marca BOM del principio (r.text() la quita): el CSV para Excel la lleva
    else if (tipo.startsWith("text/")) sale.texto = new TextDecoder("utf-8", { ignoreBOM: true }).decode(await r.arrayBuffer());
    else sale.bytes = new Uint8Array(await r.arrayBuffer());
    return sale;
  }
}
/* Lo que necesita Traer (la página): llamar al servidor y recibir lo que contesta, o un Error con el motivo. */
const pedidor = (nav) => async (metodo, ruta, cuerpo) => {
  const r = await nav.pedir(metodo, "!" + ruta, cuerpo);
  if (r.status >= 400) { const e = new Error((r.datos && r.datos.error) || "Algo salió mal"); e.status = r.status; throw e; }
  return r.datos !== null ? r.datos : r.bytes !== null ? r.bytes : r.texto;
};

/* ------------------------------------------------------------ las pruebas */
let bien = 0, mal = 0, modoPC = false;
async function prueba(nombre, fn) {
  if (!modoPC) relojFijo();   // cada prueba empieza a la misma hora
  try {
    await fn();
    bien++;
    console.log("  bien   " + nombre);
  } catch (e) {
    mal++;
    console.log("  MAL    " + nombre + "\n         " + String((e && e.stack) || e).split("\n").slice(0, 8).join("\n         "));
  }
}
const esperar = (r, status, nota) => assert.strictEqual(r.status, status, (nota ? nota + ": " : "") + JSON.stringify(r.datos || r.texto));
/* El reloj de las pruebas: 17 de diciembre de 2026, 2 de la tarde en Venezuela. Las pruebas lo mueven. */
let ahora = Date.UTC(2026, 11, 17, 18, 0, 0);
const relojFijo = () => { ahora = Date.UTC(2026, 11, 17, 18, 0, 0); reloj.ahora = () => ahora; };
const avanzar = (ms) => { ahora += ms; };
/* Una nube con la administración creada desde su primer equipo. */
async function nubeLista(extra) {
  const n = nuevaNube(extra), admin = new Navegador(n, "190.1.1.1");
  esperar(await admin.pedir("POST", "/configurar", { codigo: CODIGO, nombre: "Administración", pin: PIN_ADMIN, oficina: "Oficina Atamo" }), 200);
  return { n, admin };
}
/* Autoriza otro equipo con un código de la administración. */
async function autorizar(n, admin, nombre, ip) {
  const nav = new Navegador(n, ip || "190.7.7." + Math.floor(Math.random() * 200));
  const r = await admin.pedir("POST", "/equipos", { nombre });
  esperar(r, 201);
  esperar(await nav.pedir("POST", "/equipo", { codigo: r.datos.codigo }), 200);
  return nav;
}
async function agregar(admin, nombre, pin, rol) {
  const r = await admin.pedir("POST", "/personas", { nombre, pin, rol: rol || "empleado" });
  esperar(r, 201);
  return r.datos.id;
}
const ENVIO = (x) => Object.assign({
  empresa_id: 1, tipo: "salida", fecha: hoy(), guia: "ZM-1001", rem_nombre: "Carmen", rem_apellido: "Rojas",
  rem_cedula: "V12345678", rem_cel: "04141234567", destino: "Caracas", rem_paquete: "Caja mediana",
  monto_total: "25,50", moneda: "USD", forma_pago: "efectivo",
}, x || {});

async function pruebasDeLaNube() {
  relojFijo();

  await prueba("La página: los mismos archivos y cabeceras que la PC, y siempre por https", async () => {
    const server = fs.readFileSync(path.join(RAIZ, "server.py"), "utf8");
    const rutas = [...server.matchAll(/^\s+"(\/[^"]*)": \("([^"]+)", "[^"]+"\),$/gm)];
    assert(rutas.length >= 10, "no se encontraron las rutas de server.py");
    const n = nuevaNube();
    for (const [, ruta, archivo] of rutas) {
      const r = await n.enviar(new Request("https://envios.ejemplo.com" + ruta));
      assert.strictEqual(r.status, 200, ruta);
      assert.deepStrictEqual(Buffer.from(await r.arrayBuffer()), fs.readFileSync(path.join(RAIZ, "static", archivo)), ruta);
    }
    const csp = /CSP = \(\s*"([^"]+)"\s*"([^"]+)"\s*"([^"]+)"\s*\)/.exec(server);
    assert(csp, "no se encontró la política de server.py");
    const cab = Object.fromEntries(CABECERAS);
    assert.strictEqual(cab["Content-Security-Policy"], csp[1] + csp[2] + csp[3]);
    assert.strictEqual(cab["X-Frame-Options"], "DENY");
    assert.strictEqual(cab["X-Content-Type-Options"], "nosniff");
    assert.strictEqual(cab["Referrer-Policy"], "no-referrer");
    assert.match(cab["Strict-Transport-Security"], /max-age=\d{8}/);
    // El índice de la página nombra los programas que la nube necesita
    const indice = fs.readFileSync(path.join(PUB, "index.html"), "utf8");
    for (const js of ["/theme.js", "/app.js"]) assert(indice.includes(`src="${js}"`), js);
    let r = await n.enviar(new Request("http://envios.ejemplo.com/envios?x=1"));
    assert.strictEqual(r.status, 301);
    assert.strictEqual(r.headers.get("Location"), "https://envios.ejemplo.com/envios?x=1");
    r = await n.enviar(new Request("http://envios.ejemplo.com/api/estado"));
    assert.strictEqual(r.status, 301);
    r = await n.enviar(new Request("http://localhost:8787/"));
    assert.strictEqual(r.status, 200, "en esta computadora no se pide https");
    r = await n.enviar(new Request("https://envios.ejemplo.com/_headers"));
    assert.strictEqual(r.status, 404);
    r = await n.enviar(new Request("https://envios.ejemplo.com/nada.js"));
    assert.strictEqual(r.status, 404);
  });

  await prueba("Un equipo sin autorizar no ve nada: ni nombres, ni la oficina, ni el API", async () => {
    const n = nuevaNube(), x = new Navegador(n);
    let r = await x.pedir("GET", "/estado");
    esperar(r, 200);
    assert.deepStrictEqual(r.datos, {
      configurado: false, sesion: false, yo: null, personas: [], oficina: "", version: VERSION, esta_pc: false,
      nube: true, equipo: false, equipo_nombre: "", registro: true,
    });
    for (const [m, ruta] of [["POST", "/entrar"], ["GET", "/envios"], ["GET", "/empresas"], ["GET", "/tasa"], ["GET", "/respaldo"],
      ["GET", "/importar"], ["GET", "/fotos/1"], ["POST", "/envios"], ["GET", "/equipos"], ["GET", "/nada"]]) {
      r = await x.pedir(m, ruta, m === "POST" ? {} : null);
      esperar(r, 401, ruta);
      assert.strictEqual(r.datos.error, "Este equipo todavía no tiene permiso para abrir el sistema. Pide un código a la administración.");
    }
    // Las respuestas del API llevan las cabeceras de la PC, y https
    for (const k of ["X-Content-Type-Options", "X-Frame-Options", "Referrer-Policy", "Content-Security-Policy", "Strict-Transport-Security"]) {
      assert(r.headers.get(k), k);
    }
    assert.strictEqual(r.headers.get("Cache-Control"), "no-store");
    r = await x.pedir("PATCH", "/estado", {});
    esperar(r, 405);
  });

  await prueba("La clave de registro: sin ella no se empieza; mal escrita, freno; bien, crea la administración y autoriza el equipo", async () => {
    let n = nuevaNube({ REGISTRO: undefined }), x = new Navegador(n);
    let r = await x.pedir("POST", "/configurar", { codigo: CODIGO, nombre: "Administración", pin: PIN_ADMIN });
    esperar(r, 503);
    assert.strictEqual(r.datos.error, "Falta poner la clave de registro en Cloudflare (REGISTRO). La guía dice cómo.");
    assert.strictEqual((await x.pedir("GET", "/estado")).datos.registro, false);
    n = nuevaNube({ REGISTRO: "muy-corta" });
    esperar(await new Navegador(n).pedir("POST", "/configurar", { codigo: "muy-corta", pin: PIN_ADMIN }), 503);

    n = nuevaNube();
    x = new Navegador(n, "190.2.0.1");
    for (let i = 0; i < 5; i++) {
      r = await x.pedir("POST", "/configurar", { codigo: "otra-clave-que-no-es-" + i, nombre: "Administración", pin: PIN_ADMIN });
      esperar(r, 403);
      assert.strictEqual(r.datos.error, "La clave de registro no es correcta");
    }
    r = await x.pedir("POST", "/configurar", { codigo: CODIGO, nombre: "Administración", pin: PIN_ADMIN });
    esperar(r, 429, "cinco intentos desde la misma dirección");
    assert.strictEqual(r.datos.error, "Demasiados intentos. Espera 15 min");
    const y = new Navegador(n, "190.2.0.2");
    r = await y.pedir("POST", "/configurar", { codigo: CODIGO, nombre: "Administración", pin: "12" });
    esperar(r, 400);
    assert.strictEqual(r.datos.error, "El PIN debe tener entre 4 y 32 caracteres");
    r = await y.pedir("POST", "/configurar", { codigo: "  " + CODIGO + " ", nombre: " Administración ", pin: PIN_ADMIN, oficina: "  Oficina Atamo  " });
    esperar(r, 200);
    assert.deepStrictEqual(r.datos, { ok: true, yo: { id: 1, nombre: "Administración", rol: "admin" } });
    assert.strictEqual(r.galletas.length, 2);
    for (const c of r.galletas) {
      assert.match(c, /^__Host-envios_(sesion|equipo)=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+; Secure$/);
    }
    assert(r.galletas.some((c) => c.startsWith("__Host-envios_sesion=") && c.includes("Max-Age=2592000;")));
    assert(r.galletas.some((c) => c.startsWith("__Host-envios_equipo=") && c.includes("Max-Age=34560000;")));
    r = await y.pedir("GET", "/estado");
    assert.deepStrictEqual(r.datos, {
      configurado: true, sesion: true, yo: { id: 1, nombre: "Administración", rol: "admin" },
      personas: [{ id: 1, nombre: "Administración" }], oficina: "Oficina Atamo", version: VERSION, esta_pc: false,
      nube: true, equipo: true, equipo_nombre: "Primer equipo", registro: true,
    });
    assert(r.galletas.some((c) => c.startsWith("__Host-envios_equipo=")), "la llave del equipo se renueva al abrir");
    // En la base no queda ni el PIN, ni la llave del equipo, ni la de la sesión: solo sus huellas
    const p = n.almacen.todos("SELECT pin FROM personas")[0].pin;
    assert.match(p, /^pimienta-pbkdf2\$20000\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
    const pimienta = n.almacen.todos("SELECT valor FROM secretos WHERE clave = 'pimienta'")[0].valor;
    assert.match(pimienta, /^[0-9a-f]{64}$/);
    assert.strictEqual(await comprobarPin(PIN_ADMIN, p, pimienta), true);
    assert.strictEqual(await comprobarPin(PIN_ADMIN, p, "0".repeat(64)), false, "sin la pimienta el PIN no se puede comprobar");
    assert.strictEqual(n.almacen.todos("SELECT huella FROM equipos")[0].huella, await sha256(y.g["__Host-envios_equipo"]));
    assert.strictEqual(n.almacen.todos("SELECT token_hash FROM sesiones")[0].token_hash, await sha256(y.g["__Host-envios_sesion"]));
    const bit = n.almacen.todos("SELECT accion, detalle FROM bitacora ORDER BY id");
    assert.deepStrictEqual(bit, [
      { accion: "pin", detalle: "Creó el PIN de la administración" },
      { accion: "equipo", detalle: "Autorizó este equipo («Primer equipo»)" },
    ]);
  });

  await prueba("Recuperar el acceso: la clave de registro le pone otro PIN a la administración y cierra sus sesiones", async () => {
    const { n, admin } = await nubeLista();
    const z = new Navegador(n, "190.2.2.2");
    let r = await z.pedir("POST", "/configurar", { codigo: CODIGO, nombre: "administración", pin: "9512" });
    esperar(r, 200);
    assert.deepStrictEqual(r.datos.yo, { id: 1, nombre: "Administración", rol: "admin" });
    esperar(await admin.pedir("GET", "/envios"), 401, "la sesión vieja se acabó");
    assert.strictEqual((await z.pedir("GET", "/estado")).datos.equipo_nombre, "Equipo de recuperación");
    esperar(await admin.pedir("POST", "/entrar", { persona_id: 1, pin: PIN_ADMIN }), 401);
    esperar(await admin.pedir("POST", "/entrar", { persona_id: 1, pin: "9512" }), 200);
    const ultimo = n.almacen.todos("SELECT detalle FROM bitacora WHERE accion = 'pin' ORDER BY id DESC LIMIT 1")[0].detalle;
    assert.strictEqual(ultimo, "Recuperó el acceso de la administración con la clave de registro");
    // Una persona desactivada que se recupera vuelve como administración
    const luis = await agregar(admin, "Luis Gómez", PIN_LUIS);
    esperar(await admin.pedir("PUT", "/personas/" + luis, { activo: false }), 200);
    r = await new Navegador(n, "190.2.2.3").pedir("POST", "/configurar", { codigo: CODIGO, nombre: "Luis Gómez", pin: "7531" });
    esperar(r, 200);
    assert.deepStrictEqual(r.datos.yo, { id: luis, nombre: "Luis Gómez", rol: "admin" });
    assert.deepStrictEqual(n.almacen.todos("SELECT activo FROM personas WHERE id = ?", luis), [{ activo: 1 }]);
  });

  await prueba("Autorizar un teléfono: código de 8 números, una sola vez, 15 minutos", async () => {
    const { n, admin } = await nubeLista();
    let r = await admin.pedir("POST", "/equipos", { nombre: "  Teléfono   de Ana " });
    esperar(r, 201);
    const codigo = r.datos.codigo;
    assert.match(codigo, /^\d{8}$/);
    assert.deepStrictEqual(r.datos, { codigo, nombre: "Teléfono de Ana", vence: veIso(ahora + 15 * 60e3), minutos: 15 });
    assert(!JSON.stringify(n.almacen.todos("SELECT * FROM invitaciones")).includes(codigo), "el código no se guarda");
    r = await admin.pedir("GET", "/equipos");
    esperar(r, 200);
    assert(!JSON.stringify(r.datos).includes(codigo), "la lista no muestra el código");
    assert.deepStrictEqual(r.datos.codigos, [{ nombre: "Teléfono de Ana", vence: veIso(ahora + 15 * 60e3), por: "Administración" }]);
    assert.strictEqual(r.datos.equipos.length, 1);
    assert.strictEqual(r.datos.equipos[0].este, true);

    const ana = new Navegador(n, "190.3.3.3");
    r = await ana.pedir("GET", "/estado");
    assert.strictEqual(r.datos.equipo, false);
    r = await ana.pedir("POST", "/equipo", { codigo: "12" });
    esperar(r, 400);
    assert.strictEqual(r.datos.error, "Escribe el código de 8 números que te dio la administración");
    const otro = String((Number(codigo) + 1) % 1e8).padStart(8, "0");
    r = await ana.pedir("POST", "/equipo", { codigo: otro });
    esperar(r, 400);
    assert.strictEqual(r.datos.error, "Ese código no sirve o ya venció. Pide uno nuevo a la administración.");
    r = await ana.pedir("POST", "/equipo", { codigo: codigo.slice(0, 4) + " " + codigo.slice(4) });
    esperar(r, 200);
    assert.deepStrictEqual(r.datos, { ok: true, nombre: "Teléfono de Ana" });
    assert.match(r.galletas[0], /^__Host-envios_equipo=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=34560000; Secure$/);
    r = await ana.pedir("POST", "/equipo", { codigo });
    assert.deepStrictEqual(r.datos, { ok: true, ya: true, nombre: "Teléfono de Ana" });
    r = await ana.pedir("GET", "/estado");
    assert.strictEqual(r.datos.equipo, true);
    assert.strictEqual(r.datos.equipo_nombre, "Teléfono de Ana");
    assert.deepStrictEqual(r.datos.personas, [{ id: 1, nombre: "Administración" }]);
    assert.strictEqual(r.datos.oficina, "Oficina Atamo");
    // De un solo uso
    esperar(await new Navegador(n, "190.4.4.4").pedir("POST", "/equipo", { codigo }), 400);
    // Vence a los 15 minutos
    r = await admin.pedir("POST", "/equipos", { nombre: "Caja" });
    avanzar(15 * 60e3 + 1000);
    esperar(await new Navegador(n, "190.4.4.5").pedir("POST", "/equipo", { codigo: r.datos.codigo }), 400, "vencido");
    // La bitácora
    const bit = n.almacen.todos("SELECT persona, detalle FROM bitacora WHERE accion = 'equipo' ORDER BY id").map((b) => b.persona + ": " + b.detalle);
    assert.deepStrictEqual(bit, [
      "Administración: Autorizó este equipo («Primer equipo»)",
      "Administración: Creó un código para autorizar el equipo «Teléfono de Ana»",
      "Administración: Se autorizó el equipo «Teléfono de Ana» con su código",
      "Administración: Creó un código para autorizar el equipo «Caja»",
    ]);
  });

  await prueba("Los códigos no se pueden adivinar: freno por dirección y para todos, y no más de 10 sin usar", async () => {
    const { n, admin } = await nubeLista();
    const malo = new Navegador(n, "190.5.5.5");
    for (let i = 0; i < 10; i++) esperar(await malo.pedir("POST", "/equipo", { codigo: String(10000000 + i * 7919) }), 400);
    let r = await malo.pedir("POST", "/equipo", { codigo: "12345678" });
    esperar(r, 429);
    assert.strictEqual(r.datos.error, "Demasiados intentos. Espera 15 min");
    esperar(await new Navegador(n, "190.5.5.6").pedir("POST", "/equipo", { codigo: "12345670" }), 400, "otra dirección todavía puede");
    // La dirección la pone Cloudflare: una cabecera inventada no cambia nada
    esperar(await malo.pedir("POST", "/equipo", { codigo: "12345678" }, { "X-Envios-IP": "1.1.1.1" }), 429);
    assert(!n.almacen.todos("SELECT clave FROM cache").some((c) => c.clave.includes("1.1.1.1")));
    avanzar(15 * 60e3);
    esperar(await malo.pedir("POST", "/equipo", { codigo: "12345678" }), 400, "pasados 15 minutos");
    // Tope para todos: 200 fallos en una hora, vengan de donde vengan
    for (let i = 0; i < 200; i++) await new Navegador(n, "10.0." + (i >> 8) + "." + (i & 255)).pedir("POST", "/equipo", { codigo: String(20000000 + i) });
    r = await new Navegador(n, "190.6.6.6").pedir("POST", "/equipo", { codigo: "12345678" });
    esperar(r, 429, "tope para todos");
    // Hasta 10 códigos sin usar
    const { admin: jefa } = await nubeLista();
    for (let i = 0; i < 10; i++) esperar(await jefa.pedir("POST", "/equipos", { nombre: "Equipo " + i }), 201);
    r = await jefa.pedir("POST", "/equipos", { nombre: "Uno más" });
    esperar(r, 409);
    assert.strictEqual(r.datos.error, "Hay demasiados códigos sin usar. Espera unos minutos a que venzan.");
    avanzar(15 * 60e3 + 1);
    esperar(await jefa.pedir("POST", "/equipos", { nombre: "Uno más" }), 201);
    r = await jefa.pedir("POST", "/equipos", { nombre: "" });
    esperar(r, 400);
    assert.strictEqual(r.datos.error, "Ponle un nombre al equipo, de 1 a 40 letras (por ejemplo: Teléfono de Ana)");
    // La tarea de cada tres horas borra lo vencido: los códigos sin usar y los frenos, con sus direcciones de internet
    esperar(await admin.pedir("POST", "/equipos", { nombre: "Caja" }), 201);
    const filas = (q) => n.almacen.todos(q).length;
    assert(filas("SELECT clave FROM cache WHERE clave LIKE '%:ip:%'") > 0, "hay frenos con direcciones");
    assert.strictEqual(filas("SELECT 1 AS x FROM invitaciones"), 1);
    avanzar(3600e3 + 1000);
    const original = globalThis.fetch;
    globalThis.fetch = async () => { throw new TypeError("sin conexión"); };
    try { await n.cron(); } finally { globalThis.fetch = original; }
    assert.strictEqual(filas("SELECT clave FROM cache WHERE clave LIKE '%:ip:%'"), 0, "no quedan direcciones de internet");
    assert.strictEqual(filas("SELECT 1 AS x FROM invitaciones"), 0, "no quedan códigos vencidos");
  });

  await prueba("Quitarle el permiso a un equipo cierra sus sesiones; el que se está usando no se puede quitar", async () => {
    const { n, admin } = await nubeLista();
    const anaId = await agregar(admin, "Ana Pérez", PIN_ANA);
    const ana = await autorizar(n, admin, "Teléfono de Ana");
    esperar(await ana.pedir("POST", "/entrar", { persona_id: anaId, pin: PIN_ANA }), 200);
    esperar(await ana.pedir("GET", "/equipos"), 403, "solo la administración");
    let r = await admin.pedir("GET", "/equipos");
    const telefono = r.datos.equipos.find((e) => !e.este);
    esperar(await admin.pedir("PUT", "/equipos/" + telefono.id, { nombre: "Teléfono de Ana Pérez" }), 200);
    esperar(await admin.pedir("PUT", "/equipos/99", { nombre: "X" }), 404);
    r = await admin.pedir("DELETE", "/equipos/" + r.datos.equipos.find((e) => e.este).id);
    esperar(r, 400);
    assert.strictEqual(r.datos.error, "No puedes quitar el equipo que estás usando");
    esperar(await admin.pedir("DELETE", "/equipos/" + telefono.id), 200);
    r = await ana.pedir("GET", "/envios");
    esperar(r, 401);
    assert.match(r.datos.error, /no tiene permiso/);
    r = await ana.pedir("GET", "/estado");
    assert.strictEqual(r.datos.equipo, false);
    assert.strictEqual(r.galletas.length, 0, "a un equipo quitado no se le renueva la llave");
    assert.deepStrictEqual(n.almacen.todos("SELECT COUNT(*) AS n FROM sesiones WHERE equipo_id = ?", telefono.id), [{ n: 0 }]);
    r = await admin.pedir("GET", "/equipos");
    const quitado = r.datos.equipos.find((e) => e.id === telefono.id);
    assert.strictEqual(quitado.activo, 0);
    assert.strictEqual(quitado.nombre, "Teléfono de Ana Pérez");
    assert.match(quitado.quitado, /^2026-12-17 \d\d:\d\d:\d\d$/);
  });

  await prueba("La sesión vale solo en el equipo donde se entró", async () => {
    const { n, admin } = await nubeLista();
    const otro = await autorizar(n, admin, "Caja");
    otro.g["__Host-envios_sesion"] = admin.g["__Host-envios_sesion"];
    let r = await otro.pedir("GET", "/envios");
    esperar(r, 401);
    assert.strictEqual(r.datos.error, "Sesión vencida");
    const sin = new Navegador(n);
    sin.g["__Host-envios_sesion"] = admin.g["__Host-envios_sesion"];
    r = await sin.pedir("GET", "/envios");
    esperar(r, 401);
    assert.match(r.datos.error, /no tiene permiso/);
    // Por http (en esta computadora) las cookies van sin «__Host-» ni Secure; las de https no sirven ahí
    const local = nuevaNube(null, "http://localhost:8787"), l = new Navegador(local);
    r = await l.pedir("POST", "/configurar", { codigo: CODIGO, nombre: "Administración", pin: PIN_ADMIN });
    esperar(r, 200);
    for (const c of r.galletas) assert.match(c, /^envios_(sesion|equipo)=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+$/);
    esperar(await l.pedir("GET", "/envios"), 200);
  });

  await prueba("El PIN: 5 intentos y espera (después el doble), por equipo y por persona, y se acuerda aunque la oficina duerma", async () => {
    const { n, admin } = await nubeLista();
    const anaId = await agregar(admin, "Ana Pérez", PIN_ANA);
    const ana = await autorizar(n, admin, "Teléfono de Ana"), caja = await autorizar(n, admin, "Caja");
    for (let i = 0; i < 5; i++) {
      const r = await ana.pedir("POST", "/entrar", { persona_id: anaId, pin: "000" + i });
      esperar(r, 401);
      assert.strictEqual(r.datos.error, "PIN incorrecto");
    }
    let r = await ana.pedir("POST", "/entrar", { persona_id: anaId, pin: PIN_ANA });
    esperar(r, 429);
    assert.strictEqual(r.datos.error, "Demasiados intentos. Espera 5 min");
    n.reiniciar();
    esperar(await caja.pedir("POST", "/entrar", { persona_id: anaId, pin: PIN_ANA }), 429, "la misma persona desde otro equipo");
    esperar(await ana.pedir("POST", "/entrar", { persona_id: 1, pin: PIN_ADMIN }), 429, "otra persona desde el mismo equipo");
    esperar(await caja.pedir("POST", "/entrar", { persona_id: 1, pin: PIN_ADMIN }), 200, "otra persona desde otro equipo");
    avanzar(300e3 + 1000);
    esperar(await ana.pedir("POST", "/entrar", { persona_id: anaId, pin: PIN_ANA }), 200);
    // Bloqueada otra vez sin entrar en medio: espera el doble
    for (let i = 0; i < 5; i++) esperar(await caja.pedir("POST", "/entrar", { persona_id: anaId, pin: "1111" }), 401);
    avanzar(300e3 + 1000);
    for (let i = 0; i < 5; i++) esperar(await caja.pedir("POST", "/entrar", { persona_id: anaId, pin: "2222" }), 401);
    r = await caja.pedir("POST", "/entrar", { persona_id: anaId, pin: PIN_ANA });
    esperar(r, 429);
    assert.strictEqual(r.datos.error, "Demasiados intentos. Espera 10 min");
    // Varios intentos a la vez no se saltan el freno
    const { n: n2, admin: a2 } = await nubeLista();
    const id2 = await agregar(a2, "Ana Pérez", PIN_ANA);
    const t = await autorizar(n2, a2, "Teléfono");
    const juntos = await Promise.all(Array.from({ length: 12 }, (_, i) => t.pedir("POST", "/entrar", { persona_id: id2, pin: "9" + String(i).padStart(3, "0") })));
    assert.strictEqual(juntos.filter((x) => x.status === 401).length, 5);
    assert.strictEqual(juntos.filter((x) => x.status === 429).length, 7);
  });

  await prueba("Cambiar el PIN: el actual se revisa con freno, y las otras sesiones se cierran", async () => {
    const { n, admin } = await nubeLista();
    const otro = await autorizar(n, admin, "Caja");
    esperar(await otro.pedir("POST", "/entrar", { persona_id: 1, pin: PIN_ADMIN }), 200);
    let r = await admin.pedir("POST", "/pin", { actual: "0000", nuevo: "5555" });
    esperar(r, 400);
    assert.strictEqual(r.datos.error, "El PIN actual no es correcto");
    for (let i = 0; i < 4; i++) esperar(await admin.pedir("POST", "/pin", { actual: "000" + i, nuevo: "5555" }), 400);
    r = await admin.pedir("POST", "/pin", { actual: PIN_ADMIN, nuevo: "5555" });
    esperar(r, 429, "en la nube el PIN actual también tiene freno");
    avanzar(300e3 + 1000);
    r = await admin.pedir("POST", "/pin", { actual: PIN_ADMIN, nuevo: "5555" });
    esperar(r, 200);
    assert(r.galletas.some((c) => c.startsWith("__Host-envios_sesion=")));
    esperar(await admin.pedir("GET", "/envios"), 200, "la sesión nueva sirve");
    esperar(await otro.pedir("GET", "/envios"), 401, "la del otro equipo se cerró");
  });

  await prueba("Las fotos van al depósito: repetidas, 40 por envío, solo JPG, y si el depósito falla no queda nada a medias", async () => {
    const { n, admin } = await nubeLista();
    const anaId = await agregar(admin, "Ana Pérez", PIN_ANA);
    const ana = await autorizar(n, admin, "Teléfono de Ana");
    esperar(await ana.pedir("POST", "/entrar", { persona_id: anaId, pin: PIN_ANA }), 200);
    esperar(await admin.pedir("POST", "/envios", ENVIO()), 201);
    esperar(await admin.pedir("POST", "/envios", ENVIO({ guia: "ZM-1002" })), 201);
    let r = await ana.pedir("POST", "/envios/1/fotos?clase=paquete&clave=paquete-0000000001", JPG1);
    esperar(r, 201);
    assert.deepStrictEqual(r.datos, { id: 1, clase: "paquete" });
    const f = n.almacen.todos("SELECT * FROM fotos")[0];
    assert.match(f.archivo, /^1\/paquete-20261217-140000-[0-9a-f]{8}\.jpg$/);
    assert.deepStrictEqual([...n.env.FOTOS.m.keys()], ["fotos/" + f.archivo]);
    r = await ana.pedir("GET", "/fotos/1");
    esperar(r, 200);
    assert.deepStrictEqual(r.bytes, JPG1);
    assert.strictEqual(r.headers.get("Content-Type"), "image/jpeg");
    assert.strictEqual(r.headers.get("Cache-Control"), "private, max-age=86400");
    r = await ana.pedir("POST", "/envios/1/fotos?clase=paquete&clave=paquete-0000000001", JPG1);
    assert.deepStrictEqual(r.datos, { id: 1, repetida: true });
    esperar(await ana.pedir("POST", "/envios/2/fotos?clase=paquete&clave=paquete-0000000001", JPG1), 409);
    r = await ana.pedir("POST", "/envios/1/fotos?clase=otra&clave=otra-000000000001", TEXTO);
    assert.strictEqual(r.datos.error, "Eso no es una foto JPG");
    // El depósito falla: la persona lo sabe y no queda una foto sin archivo
    n.env.FOTOS.caido = true;
    r = await ana.pedir("POST", "/envios/1/fotos?clase=guia&clave=guia-0000000000002", JPG2);
    esperar(r, 502);
    assert.strictEqual(r.datos.error, "No se pudo guardar la foto. Intenta de nuevo.");
    n.env.FOTOS.caido = false;
    assert.strictEqual(n.almacen.todos("SELECT COUNT(*) AS n FROM fotos")[0].n, 1);
    // 40 por envío
    for (let i = 2; i <= 40; i++) esperar(await admin.pedir("POST", `/envios/1/fotos?clase=otra&clave=otra-${String(i).padStart(12, "0")}`, JPG2), 201);
    r = await admin.pedir("POST", "/envios/1/fotos?clase=otra&clave=otra-999999999999", JPG2);
    esperar(r, 409);
    assert.strictEqual(r.datos.error, "Este envío ya tiene 40 fotos");
    assert.strictEqual(n.env.FOTOS.m.size, 40, "la foto 41 no quedó en el depósito");
    // Quitar: solo quien la subió o la administración; queda en el depósito y en los respaldos
    r = await ana.pedir("DELETE", "/fotos/2");
    esperar(r, 403);
    assert.strictEqual(r.datos.error, "Solo quien la subió o la administración puede quitarla");
    esperar(await ana.pedir("DELETE", "/fotos/1"), 200);
    esperar(await ana.pedir("GET", "/fotos/1"), 404);
    esperar(await ana.pedir("GET", "/fotos/1?respaldo=1"), 404, "una empleada no ve las quitadas");
    r = await admin.pedir("GET", "/fotos/1?respaldo=1");
    esperar(r, 200);
    assert.deepStrictEqual(r.bytes, JPG1);
    assert.strictEqual(n.env.FOTOS.m.size, 40);
    // Sin depósito (R2 sin activar): un aviso claro
    const { n: s, admin: a } = await nubeLista({ FOTOS: undefined });
    esperar(await a.pedir("POST", "/envios", ENVIO()), 201);
    r = await a.pedir("POST", "/envios/1/fotos?clase=paquete&clave=paquete-0000000001", JPG1);
    esperar(r, 503);
    assert.strictEqual(r.datos.error, "Las fotos no están activadas en Cloudflare (falta el depósito R2). La guía dice cómo.");
    void s;
    // Un error que nadie esperaba: «Error interno», sin detalles para afuera
    const antes = console.error;
    console.error = () => {};
    n.env.FOTOS.caido = true;
    r = await admin.pedir("GET", "/fotos/3");
    console.error = antes;
    n.env.FOTOS.caido = false;
    esperar(r, 500);
    assert.deepStrictEqual(r.datos, { error: "Error interno" });
  });

  await prueba("La lista y la exportación vienen en partes y juntas dan lo mismo que de una vez", async () => {
    const { admin } = await nubeLista();
    for (let i = 0; i < 7; i++) esperar(await admin.pedir("POST", "/envios", ENVIO({ guia: "G-" + i, fecha: "2026-12-1" + (i % 3), rem_nombre: "Persona; \"" + i + "\"" })), 201);
    let r = await admin.pedir("GET", "/envios");
    const todos = r.datos;
    assert.strictEqual(todos.length, 7);
    const partes = [];
    let antes = "";
    for (;;) {
      r = await admin.pedir("GET", "/envios?limite=3" + (antes ? "&antes=" + antes : ""));
      esperar(r, 200);
      partes.push(...r.datos);
      if (r.datos.length < 3) break;
      const u = r.datos[r.datos.length - 1];
      antes = u.fecha + "_" + u.id;
    }
    assert.deepStrictEqual(partes, todos);
    esperar(await admin.pedir("GET", "/envios?limite=0"), 400);
    esperar(await admin.pedir("GET", "/envios?limite=1001"), 400);
    r = await admin.pedir("GET", "/envios?antes=ayer_3");
    esperar(r, 400);
    assert.strictEqual(r.datos.error, "Página inválida");
    r = await admin.pedir("GET", "/envios?antes=2026-02-30_3");
    esperar(r, 400);
    assert.strictEqual(r.datos.error, "Fecha inválida (página)");
    esperar(await admin.pedir("GET", "/envios?antes=2026-12-10_x"), 400);
    const entero = (await admin.pedir("GET", "/exportar")).texto;
    assert(entero.startsWith("\ufeffEmpresa;Fecha;"));
    let junto = "", despues = "";
    for (let vueltas = 0; vueltas < 10; vueltas++) {
      r = await admin.pedir("GET", "/exportar?limite=3" + (despues ? "&despues=" + despues : ""));
      esperar(r, 200);
      junto += r.texto;
      despues = r.headers.get("X-Siguiente");
      if (!despues) break;
    }
    assert.strictEqual(junto, entero);
    assert(entero.includes('"Persona; ""3"""'), "comillas y punto y coma como en la PC");
  });

  await prueba("La tasa del BCV: la página, el botón (una vez por minuto) y cada tres horas; la ruta interna no se alcanza desde afuera", async () => {
    assert.deepStrictEqual(leerTasaBcv(BCV_PAGINA("886,22715", "2026-12-18")), { valor: "886.2272", fecha: "2026-12-18" });
    assert.deepStrictEqual(leerTasaBcv(BCV_PAGINA("1.234,56785", "2026-12-18")), { valor: "1234.5678", fecha: "2026-12-18" });
    assert.strictEqual(leerTasaBcv(BCV_PAGINA("0,00001", "2026-12-18")), null);
    assert.strictEqual(leerTasaBcv(BCV_PAGINA("886,22", "2026-02-30")), null);
    assert.strictEqual(leerTasaBcv("<html>sin tasa</html>"), null);
    // Una página del BCV guardada (no va en el proyecto): BCV_PAGINA=<archivo> node nube/prueba.js
    if (process.env.BCV_PAGINA) assert(leerTasaBcv(fs.readFileSync(process.env.BCV_PAGINA, "utf8")), "la página guardada del BCV");
    const original = globalThis.fetch;
    let pedidos = 0, pagina = BCV_PAGINA("886,22715", "2026-12-18");
    globalThis.fetch = async (url, init) => {
      assert.strictEqual(String(url), BCV_URL);
      assert.match(init.headers["User-Agent"], /ControlEnvios\/1\.5$/);
      pedidos++;
      if (pagina === null) throw new TypeError("sin conexión");
      return new Response(pagina);
    };
    try {
      const { n, admin } = await nubeLista();
      let r = await admin.pedir("POST", "/tasa-bcv");
      esperar(r, 200);
      assert.deepStrictEqual(r.datos.buscada, { valor: "886.2272", fecha: "2026-12-18" });
      assert.deepStrictEqual(r.datos.bcv, { ultimo_intento: "2026-12-17T14:00:00", error: null });
      r = await admin.pedir("POST", "/tasa-bcv");
      esperar(r, 429);
      assert.strictEqual(r.datos.error, "Espera un minuto antes de buscar la tasa otra vez");
      avanzar(61e3);
      pagina = null;
      r = await admin.pedir("POST", "/tasa-bcv");
      esperar(r, 502);
      assert.strictEqual(r.datos.error, "No hay conexión con el BCV en este momento. Escribe la tasa a mano.");
      assert.strictEqual((await admin.pedir("GET", "/tasa")).datos.bcv.error, r.datos.error);
      avanzar(61e3);
      pagina = "<html>cambió la página</html>";
      r = await admin.pedir("POST", "/tasa-bcv");
      esperar(r, 502);
      assert.strictEqual(r.datos.error, "No se encontró la tasa en la página del BCV. Escribe la tasa a mano.");
      // Cada tres horas: guarda la tasa, sin persona, y una escrita a mano ese día no se pisa
      pagina = BCV_PAGINA("900,5", "2026-12-19");
      await n.cron();
      assert.deepStrictEqual(n.almacen.todos("SELECT fecha, valor, fuente, persona_id FROM tasas ORDER BY fecha"), [
        { fecha: "2026-12-18", valor: "886.2272", fuente: "bcv", persona_id: null },
        { fecha: "2026-12-19", valor: "900.5000", fuente: "bcv", persona_id: null },
      ]);
      assert.strictEqual(n.almacen.todos("SELECT detalle FROM bitacora WHERE accion = 'tasa' ORDER BY id DESC LIMIT 1")[0].detalle, "Tasa BCV del 19/12/2026: Bs 900,5000");
      esperar(await admin.pedir("POST", "/tasa", { valor: "910", fecha: "2026-12-20" }), 200);
      pagina = BCV_PAGINA("905", "2026-12-20");
      await n.cron();
      assert.deepStrictEqual(n.almacen.todos("SELECT valor, fuente FROM tasas WHERE fecha = '2026-12-20'"), [{ valor: "910.0000", fuente: "manual" }]);
      // Sin conexión, la tarea no se cae: anota el error y sigue
      pagina = null;
      await n.cron();
      assert.match(JSON.parse(n.almacen.todos("SELECT valor FROM ajustes WHERE clave = 'bcv_estado'")[0].valor).error, /No hay conexión/);
      // La ruta interna de la tarea no se alcanza desde afuera
      const antes = pedidos;
      pagina = BCV_PAGINA("1", "2026-12-21");
      r = await n.enviar(new Request("https://envios.ejemplo.com/__bcv", { method: "POST" }));
      assert.strictEqual(r.status, 404);
      r = await admin.pedir("POST", "!/__bcv");
      esperar(r, 404);
      r = await admin.pedir("POST", "/__bcv");
      esperar(r, 404);
      assert.strictEqual(pedidos, antes, "nada de afuera hizo pedir la página del BCV");
    } finally {
      globalThis.fetch = original;
    }
  });

  await prueba("El respaldo de la nube: por partes, sin PIN ni llaves, solo la administración, y se puede leer y traer a otra nube", async () => {
    const { n, admin } = await nubeLista();
    const anaId = await agregar(admin, "Ana Pérez", PIN_ANA);
    const ana = await autorizar(n, admin, "Teléfono de Ana");
    esperar(await ana.pedir("POST", "/entrar", { persona_id: anaId, pin: PIN_ANA }), 200);
    for (let i = 0; i < 5; i++) esperar(await admin.pedir("POST", "/envios", ENVIO({ guia: "R-" + i })), 201);
    esperar(await admin.pedir("POST", "/envios/2/fotos?clase=guia&clave=guia-0000000000001", JPG3), 201);
    esperar(await ana.pedir("GET", "/respaldo"), 403);
    let r = await admin.pedir("GET", "/respaldo");
    esperar(r, 200);
    assert.deepStrictEqual(Object.keys(r.datos.tablas), ["empresas", "personas", "envios", "cobros", "tasas", "fotos", "bitacora", "ajustes"]);
    assert.strictEqual(r.datos.tablas.envios, 5);
    assert.strictEqual(n.almacen.todos("SELECT detalle FROM bitacora ORDER BY id DESC LIMIT 1")[0].detalle, "Descargó un respaldo");
    r = await admin.pedir("GET", "/respaldo?tabla=envios&limite=2");
    assert.strictEqual(r.datos.filas.length, 2);
    assert.strictEqual(r.datos.siguiente, 2);
    r = await admin.pedir("GET", "/respaldo?tabla=envios&limite=2&desde=4");
    assert.deepStrictEqual(r.datos.filas.map((f) => f.id), [5]);
    assert.strictEqual(r.datos.siguiente, null);
    r = await admin.pedir("GET", "/respaldo?tabla=personas");
    assert.deepStrictEqual(Object.keys(r.datos.filas[0]), ["id", "nombre", "rol", "activo", "creado", "tiene_pin"]);
    for (const t of ["sesiones", "equipos", "invitaciones", "secretos", "cache", "importado", "envios; DROP TABLE envios"]) {
      r = await admin.pedir("GET", "/respaldo?tabla=" + encodeURIComponent(t));
      esperar(r, 400, t);
      assert.strictEqual(r.datos.error, "Tabla inválida");
    }
    // El respaldo que arma la página
    const { zip, faltan } = await Traer.respaldar(pedidor(admin), Respaldo.armarZip);
    assert.strictEqual(faltan, 0);
    const leido = await Respaldo.leer(zip);
    assert.strictEqual(leido.formato, "nube");
    assert.strictEqual(leido.tablas.envios.length, 5);
    assert.deepStrictEqual([...leido.fotos.values()][0], JPG3);
    const texto = Buffer.from(zip).toString("latin1");
    for (const secreto of [n.almacen.todos("SELECT valor FROM secretos")[0].valor, ...n.almacen.todos("SELECT pin FROM personas").map((p) => p.pin)]) {
      assert(!texto.includes(secreto), "el respaldo no lleva la pimienta ni los PIN");
    }
    // Y se trae a otra nube
    const { n: otra, admin: a2 } = await nubeLista();
    const huella = await Traer.huellaDe(zip);
    const fin = await Traer.subir(leido, huella, pedidor(a2));
    assert.strictEqual(fin.estado.traidos.envios, 5);
    assert.deepStrictEqual((await a2.pedir("GET", "/fotos/1")).bytes, JPG3);
    assert.deepStrictEqual(normal("/envios", (await a2.pedir("GET", "/envios")).datos), normal("/envios", (await admin.pedir("GET", "/envios")).datos));
    void otra;
  });

  await prueba("Traer los datos de otra copia: solo a una nube sin envíos, se puede cortar y seguir, y se puede deshacer", async () => {
    // El origen: una nube con un poco de todo
    const { n: origen, admin: a1 } = await nubeLista();
    await correrGuion({ admin: a1, ana: await autorizar(origen, a1, "Teléfono de Ana") }, null);
    const { zip } = await Traer.respaldar(pedidor(a1), Respaldo.armarZip);
    const leido = await Respaldo.leer(zip), huella = await Traer.huellaDe(zip);
    assert.strictEqual(Traer.revisar(leido).envios, 4);

    const { n, admin } = await nubeLista();
    const empleada = await autorizar(n, admin, "Caja");
    const antes = n.almacen.todos("SELECT id, detalle FROM bitacora ORDER BY id");
    // Empieza y se corta después de los envíos
    let cortar = true;
    const pedir = pedidor(admin);
    const cortado = (m, ruta, c, t) => {
      if (cortar && ruta === "/api/importar/filas" && c.tabla === "cobros") throw new Error("se fue la luz");
      return pedir(m, ruta, c, t);
    };
    await assert.rejects(Traer.subir(leido, huella, cortado), /se fue la luz/);
    let r = await admin.pedir("GET", "/importar");
    assert.strictEqual(r.datos.estado.terminado, false);
    assert.strictEqual(r.datos.puede, true);
    // Mientras tanto no se registran envíos ni fotos (los números vienen de la PC)
    r = await admin.pedir("POST", "/envios", ENVIO());
    esperar(r, 409);
    assert.strictEqual(r.datos.error, "Se están trayendo los datos de la PC. Espera a que termine.");
    esperar(await admin.pedir("POST", "/empresas", { nombre: "DHL" }), 409);
    // Otro archivo no puede empezar encima
    r = await admin.pedir("POST", "/importar/inicio", { huella: "a".repeat(64), max_bitacora: 0 });
    esperar(r, 409);
    assert.strictEqual(r.datos.error, "Ya se están trayendo los datos de otro respaldo. Termina o deshaz ese primero.");
    esperar(await empleada.pedir("GET", "/importar"), 401, "sin sesión");
    // Se sigue con el mismo archivo
    cortar = false;
    const fin = await Traer.subir(leido, huella, cortado);
    assert.strictEqual(fin.estado.terminado, true);
    assert.strictEqual(fin.sinFoto, 0);
    await compararVistas(a1, admin, Math.max(...leido.tablas.bitacora.map((b) => b.id)));
    // La bitácora de la nube quedó después de la de la PC, con sus mismos textos
    const despues = n.almacen.todos("SELECT id, detalle FROM bitacora WHERE id > ? ORDER BY id", Math.max(...leido.tablas.bitacora.map((b) => b.id)));
    assert.deepStrictEqual(despues.slice(0, antes.length).map((b) => b.detalle), antes.map((b) => b.detalle));
    // Ya tiene envíos: no se traen otros encima
    r = await admin.pedir("POST", "/importar/inicio", { huella, max_bitacora: 1 });
    esperar(r, 409);
    assert.strictEqual(r.datos.error, "Este sistema ya tiene envíos. Los datos de la PC se traen solo a un sistema que todavía no tiene ninguno.");
    esperar(await admin.pedir("POST", "/envios", ENVIO()), 201, "terminado, se registra como siempre");
    // Las personas llegan sin PIN: no aparecen para entrar hasta que la administración les pone uno
    r = await admin.pedir("GET", "/estado");
    assert.deepStrictEqual(r.datos.personas.map((p) => p.nombre), ["Administración"]);
    r = await admin.pedir("GET", "/personas");
    const anaNube = r.datos.find((p) => p.nombre === "Ana Pérez");
    assert.strictEqual(anaNube.tiene_pin, 0);
    esperar(await admin.pedir("PUT", "/personas/" + anaNube.id, { pin: "8642" }), 200);
    esperar(await empleada.pedir("POST", "/entrar", { persona_id: anaNube.id, pin: "8642" }), 200);

    // Deshacer a medias: no queda nada de lo traído (ni las fotos en el depósito), y se puede empezar de nuevo
    const { n: n3, admin: a3 } = await nubeLista();
    const p3 = pedidor(a3);
    await assert.rejects(Traer.subir(leido, huella, (m, ruta, c, t) => {
      if (ruta === "/api/importar/fin") throw new Error("cortado");
      return p3(m, ruta, c, t);
    }), /cortado/);
    assert(n3.env.FOTOS.m.size > 0);
    r = await a3.pedir("POST", "/importar/deshacer", { huella });
    esperar(r, 200);
    for (const t of ["envios", "cobros", "fotos"]) assert.deepStrictEqual(n3.almacen.todos(`SELECT COUNT(*) AS n FROM ${t}`), [{ n: 0 }], t);
    assert.strictEqual(n3.env.FOTOS.m.size, 0);
    assert.deepStrictEqual(n3.almacen.todos("SELECT nombre FROM personas ORDER BY id"), [{ nombre: "Administración" }]);
    assert.deepStrictEqual(n3.almacen.todos("SELECT nombre FROM empresas ORDER BY id").map((e) => e.nombre), ["Zoom", "Tealca", "Next Cargo"]);
    assert.deepStrictEqual(n3.almacen.todos("SELECT COUNT(*) AS n FROM tasas"), [{ n: 0 }]);
    assert.strictEqual((await a3.pedir("GET", "/importar")).datos.estado, null);
    const otraVez = await Traer.subir(leido, huella, p3);
    assert.strictEqual(otraVez.estado.terminado, true);
    esperar(await a3.pedir("POST", "/importar/deshacer", { huella }), 409, "terminado ya no se deshace");
    // Lo que manda la página se revisa: nada raro entra
    const { admin: a4 } = await nubeLista();
    esperar(await a4.pedir("POST", "/importar/inicio", { huella: "x", max_bitacora: 0 }), 400);
    esperar(await a4.pedir("POST", "/importar/inicio", { huella, max_bitacora: -1 }), 400);
    esperar(await a4.pedir("POST", "/importar/inicio", { huella, max_bitacora: 0, empresas: [{ id: 1, nombre: "" }] }), 400);
    esperar(await a4.pedir("POST", "/importar/inicio", { huella, max_bitacora: 0, empresas: [{ id: 1, nombre: "Zoom" }], personas: [] }), 200);
    r = await a4.pedir("POST", "/importar/filas", { huella, tabla: "sesiones", filas: [] });
    assert.strictEqual(r.datos.error, "Tabla inválida");
    r = await a4.pedir("POST", "/importar/filas", { huella, tabla: "envios", filas: [{ id: 1, empresa_id: 1, tipo: "salida", fecha: "2026-12-01", estado: "pendiente", moneda: "EUR", monto_total: 0, monto_cancelado: 0 }] });
    esperar(r, 400);
    assert.strictEqual(r.datos.error, "El envío N.º 1 del respaldo tiene un dato que no se entiende");
    r = await a4.pedir("POST", "/importar/filas", { huella, tabla: "envios", filas: Array.from({ length: 201 }, () => ({})) });
    assert.strictEqual(r.datos.error, "Se mandaron demasiadas filas juntas");
    r = await a4.pedir("POST", "/importar/foto?" + new URLSearchParams({ huella, id: "1", envio_id: "1", clase: "otra", archivo: "../../secretos.jpg", clave: "x".repeat(16) }), JPG1);
    esperar(r, 400);
    esperar(await a4.pedir("POST", "/importar/filas", { huella: "b".repeat(64), tabla: "envios", filas: [] }), 409);
  });

  await prueba("La oficina duerme y despierta: los datos, las sesiones y la pimienta siguen ahí", async () => {
    const { n, admin } = await nubeLista();
    esperar(await admin.pedir("POST", "/envios", ENVIO()), 201);
    const pimienta = n.almacen.todos("SELECT valor FROM secretos")[0].valor;
    n.reiniciar();
    esperar(await admin.pedir("GET", "/envios/1"), 200);
    assert.strictEqual(n.almacen.todos("SELECT valor FROM secretos")[0].valor, pimienta);
    assert.strictEqual(n.almacen.todos("SELECT COUNT(*) AS n FROM empresas")[0].n, 3, "no se crean las empresas otra vez");
  });

  await prueba("Las piezas que imitan a Python dan lo mismo que Python en los casos de la PC", async () => {
    assert.strictEqual(aCentavos("1.234,56"), 123456);
    assert.strictEqual(aCentavos("1,234.56"), 123456);
    assert.strictEqual(aCentavos("Bs 25"), 2500);
    assert.strictEqual(aCentavos(12.5), 1250);
    assert.throws(() => aCentavos("12,345"), /Monto inválido/);
    assert.throws(() => aCentavos(1e-7), /Monto inválido/);
    assert.throws(() => aCentavos("99999999999,99"), /Monto demasiado grande/);
    assert.strictEqual(aTasa("886,22715"), "886.2272");
    assert.strictEqual(aTasa("1.234,5"), "1234.5000");
    assert.strictEqual(fechaValida("2026-W51-4"), "2026-12-17");
    assert.strictEqual(fechaValida("2020-W53-7"), "2021-01-03");
    assert.throws(() => fechaValida("2021-W53-1"), /Fecha inválida/);
    assert.throws(() => fechaValida("2026-02-29"), /Fecha inválida/);
    assert.strictEqual(nombreValido("  Ana   María  "), "Ana María");
    assert.strictEqual(claveNombre("STRASSE"), claveNombre("straße"));
    assert.throws(() => nombreValido("Ana\u200b"), /caracteres que no se pueden usar/);
    // US$ 25,50 y Bs 100,00 a 886,2271: Bs 22.698,79 o US$ 25,61 (en centavos)
    assert.deepStrictEqual(equivalencia("886.2271", 2550, 10000), { en_bs: 2269879, en_usd: 2561 });
  });
}

/* ------------------------------------------------------------ el guion compartido
   Los mismos pedidos, en el mismo orden, a la PC y a la nube. Cada paso: quién pide, qué, y con qué código tiene que
   contestar. Sin --pc solo se corre en la nube (y se revisa el código de cada respuesta). */
function guion() {
  const H = hoy();
  const E = ENVIO;
  return [
    ["admin", "GET", "/estado", null, 200],
    ["ana", "GET", "/estado", null, 200],
    ["admin", "GET", "/empresas", null, 200],
    ["admin", "POST", "/personas", { nombre: "Ana Pérez", rol: "empleado", pin: PIN_ANA }, 201],
    ["admin", "POST", "/personas", { nombre: "ana pérez", pin: "2468" }, 409],
    ["admin", "POST", "/personas", { nombre: "A", pin: "1234" }, 400],
    ["admin", "POST", "/personas", { nombre: "Luis Gómez", pin: "12" }, 400],
    ["admin", "POST", "/personas", { nombre: "Luis Gómez", rol: "jefe", pin: "1234" }, 400],
    ["admin", "POST", "/personas", { nombre: "Luis Gómez", pin: PIN_LUIS }, 201],
    ["admin", "GET", "/personas", null, 200],
    ["ana", "GET", "/estado", null, 200],
    ["ana", "POST", "/entrar", { persona_id: "x", pin: PIN_ANA }, 400],
    ["ana", "POST", "/entrar", {}, 400],
    ["ana", "POST", "/entrar", { persona_id: " 2 ", pin: PIN_ANA }, 200],
    ["ana", "GET", "/personas", null, 403],
    ["ana", "GET", "/estado", null, 200],
    // Envíos
    ["admin", "POST", "/envios", E(), 201],
    ["ana", "POST", "/envios", E({
      empresa_id: 2, tipo: "entrada", guia: "TL-2002", rem_nombre: "", rem_apellido: "", rem_cedula: "", rem_cel: "", rem_paquete: "",
      des_nombre: "José", des_apellido: "Marcano", des_cedula: "V20111222", des_cel: "04249876543", des_paquete: "Sobre",
      cobro_destino: true, monto_total: "1.234,56", monto_cancelado: "", moneda: "Bs", forma_pago: "",
    }), 201],
    ["admin", "POST", "/envios", E({ empresa_id: 3, guia: "NC-3003", fecha: "2026-W51-1", cobro_destino: "sí", monto_total: 40, monto_cancelado: 12.5, estado: "en_oficina", forma_pago: "zelle" }), 201],
    ["admin", "POST", "/envios", E({ empresa_id: " 1 ", guia: "  ZM-1004  ", notas: "Frágil\nNo voltear", monto_total: "$ 7" }), 201],
    ["admin", "POST", "/envios", E({ empresa_id: 99 }), 400],
    ["admin", "POST", "/envios", E({ empresa_id: "x" }), 400],
    ["admin", "POST", "/envios", E({ tipo: "otro" }), 400],
    ["admin", "POST", "/envios", E({ estado: "perdido" }), 400],
    ["admin", "POST", "/envios", E({ moneda: "EUR" }), 400],
    ["admin", "POST", "/envios", E({ forma_pago: "cripto" }), 400],
    ["admin", "POST", "/envios", E({ fecha: "2026-02-30" }), 400],
    ["admin", "POST", "/envios", E({ fecha: "17/12/2026" }), 400],
    ["admin", "POST", "/envios", E({ guia: 123 }), 400],
    ["admin", "POST", "/envios", E({ guia: "x".repeat(41) }), 400],
    ["admin", "POST", "/envios", E({ monto_total: "abc" }), 400],
    ["admin", "POST", "/envios", E({ monto_total: "12,345" }), 400],
    ["admin", "POST", "/envios", E({ monto_total: "99999999999,99" }), 400],
    ["admin", "POST", "/envios", E({ monto_total: true }), 400],
    ["admin", "POST", "/envios", E({ rem_nombre: "  ", des_nombre: "" }), 400],
    ["admin", "POST", "/envios", "{", 400],
    ["admin", "POST", "/envios", "[]", 400],
    ["admin", "POST", "/envios", "x".repeat(70000), 413],
    ["admin", "GET", "/envios", null, 200],
    ["admin", "GET", "/envios?empresa=1", null, 200],
    ["admin", "GET", "/envios?tipo=entrada", null, 200],
    ["admin", "GET", "/envios?estado=en_oficina", null, 200],
    ["admin", "GET", "/envios?por_cobrar=1", null, 200],
    ["admin", "GET", "/envios?viejos=1", null, 200],
    ["admin", "GET", "/envios?q=carmen%20rojas", null, 200],
    ["admin", "GET", "/envios?q=100%25_", null, 200],
    ["admin", "GET", `/envios?desde=${H}&hasta=${H}`, null, 200],
    ["admin", "GET", "/envios?empresa=x", null, 400],
    ["admin", "GET", "/envios?tipo=x", null, 400],
    ["admin", "GET", "/envios?desde=2026-02-30", null, 400],
    ["admin", "GET", "/envios/1", null, 200],
    ["admin", "GET", "/envios/99", null, 404],
    ["ana", "PUT", "/envios/1", E({ estado: "enviado", guia: "ZM-1001-B", monto_total: "30" }), 200],
    ["admin", "PUT", "/envios/2", E({
      empresa_id: 2, tipo: "entrada", guia: "TL-2002", rem_nombre: "", rem_apellido: "", rem_cedula: "", rem_cel: "", rem_paquete: "",
      des_nombre: "José", des_apellido: "Marcano", des_cedula: "V20111222", des_cel: "04249876543", des_paquete: "Sobre",
      cobro_destino: true, monto_total: "1.234,56", monto_cancelado: "1.234,56", moneda: "USD", forma_pago: "pago_movil", estado: "entregado",
    }), 200],
    ["admin", "PUT", "/envios/1", E({ tipo: "x" }), 400],
    ["admin", "GET", "/envios/1/historial", null, 200],
    ["admin", "GET", "/envios/2/historial", null, 200],
    ["admin", "POST", "/envios/1/aviso", { a: "rem" }, 200],
    ["admin", "POST", "/envios/1/aviso", { a: "x" }, 400],
    ["admin", "GET", "/envios/1/nada", null, 404],
    ["ana", "GET", "/cliente?cedula=V12345678", null, 200],
    ["ana", "GET", "/cliente?cedula=12", null, 200],
    ["ana", "GET", "/cliente?cedula=V99999999", null, 200],
    ["ana", "GET", "/resumen?empresa=1", null, 200],
    ["ana", "GET", "/resumen?empresa=3", null, 200],
    ["ana", "GET", "/resumen", null, 400],
    // Tasa y cierre
    ["ana", "GET", "/tasa", null, 200],
    ["ana", "POST", "/tasa", { valor: "abc" }, 400],
    ["ana", "POST", "/tasa", { valor: "0,00001" }, 400],
    ["ana", "POST", "/tasa", { valor: "886,22715" }, 200],
    ["admin", "POST", "/tasa", { valor: "1.234,5", fecha: "2026-12-01" }, 200],
    ["admin", "POST", "/tasa", { valor: 500, fecha: "2026-13-01" }, 400],
    ["ana", "GET", "/tasa", null, 200],
    ["ana", "GET", "/cierre", null, 200],
    ["ana", "GET", "/cierre?empresa=2", null, 200],
    ["ana", "GET", "/cierre?fecha=2026-12-01", null, 200],
    ["ana", "GET", "/cierre?fecha=ayer", null, 400],
    ["ana", "GET", "/cierre?empresa=x", null, 400],
    // Fotos
    ["admin", "POST", "/envios/1/fotos?clase=paquete&clave=paquete-0000000001", JPG1, 201],
    ["admin", "POST", "/envios/1/fotos?clase=paquete&clave=paquete-0000000001", JPG1, 200],
    ["admin", "POST", "/envios/3/fotos?clase=guia&clave=paquete-0000000001", JPG1, 409],
    ["ana", "POST", "/envios/1/fotos?clase=guia&clave=guia-00000000000002", JPG2, 201],
    ["ana", "POST", "/envios/1/fotos?clase=selfie&clave=otra-0000000000003", JPG2, 400],
    ["ana", "POST", "/envios/1/fotos?clase=otra&clave=corta", JPG2, 400],
    ["ana", "POST", "/envios/1/fotos?clave=otra-0000000000003", TEXTO, 400],
    ["ana", "POST", "/envios/3/fotos?clave=otra-0000000000003", JPG3, 201],
    ["ana", "GET", "/envios/1/fotos", null, 200],
    ["ana", "GET", "/fotos/1", null, 200],
    ["ana", "GET", "/fotos/3", null, 200],
    ["ana", "DELETE", "/fotos/1", null, 403],
    ["ana", "DELETE", "/fotos/2", null, 200],
    ["ana", "GET", "/fotos/2", null, 404],
    ["ana", "GET", "/fotos/9", null, 404],
    ["admin", "GET", "/envios/1", null, 200],
    // Empresas
    ["ana", "POST", "/empresas", { nombre: "DHL" }, 403],
    ["admin", "POST", "/empresas", { nombre: "  DHL  " }, 201],
    ["admin", "POST", "/empresas", { nombre: "dhl" }, 409],
    ["admin", "POST", "/empresas", { nombre: "" }, 400],
    ["admin", "PUT", "/empresas/4", { nombre: "DHL Express" }, 200],
    ["admin", "PUT", "/empresas/99", { nombre: "X" }, 404],
    ["admin", "DELETE", "/empresas/1", null, 409],
    ["admin", "DELETE", "/empresas/4", null, 200],
    ["ana", "GET", "/empresas", null, 200],
    // Personas
    ["admin", "PUT", "/personas/2", { rol: "admin" }, 200],
    ["admin", "PUT", "/personas/2", { rol: "jefe" }, 400],
    ["admin", "PUT", "/personas/1", { activo: false }, 400],
    ["admin", "PUT", "/personas/3", { activo: false, nombre: "Luis Gómez R." }, 200],
    ["admin", "PUT", "/personas/3", { nombre: "ana PÉREZ" }, 409],
    ["admin", "PUT", "/personas/99", { rol: "admin" }, 404],
    ["admin", "PUT", "/personas/2", { pin: "24" }, 400],
    ["admin", "PUT", "/personas/2", { nombre: "Ana Pérez" }, 200],
    ["admin", "PUT", "/personas/2", { pin: "2468", rol: "empleado" }, 200],
    ["ana", "GET", "/envios", null, 401],
    ["ana", "POST", "/entrar", { persona_id: 2, pin: PIN_ANA }, 401],
    ["ana", "POST", "/entrar", { persona_id: 3, pin: PIN_LUIS }, 401],
    ["ana", "POST", "/entrar", { persona_id: 2, pin: "2468" }, 200],
    ["admin", "GET", "/personas", null, 200],
    // Ajustes y bitácora
    ["ana", "PUT", "/ajustes", { oficina: "X" }, 403],
    ["admin", "PUT", "/ajustes", { oficina: "  Oficina Atamo Norte  ", dias_retirar: "10" }, 200],
    ["admin", "PUT", "/ajustes", { dias_retirar: 0 }, 400],
    ["admin", "PUT", "/ajustes", { dias_retirar: "diez" }, 400],
    ["ana", "GET", "/ajustes", null, 200],
    ["ana", "GET", "/bitacora", null, 403],
    ["admin", "GET", "/bitacora", null, 200],
    ["admin", "GET", "/bitacora?persona=2", null, 200],
    ["admin", "GET", `/bitacora?fecha=${H}`, null, 200],
    ["admin", "GET", "/bitacora?persona=x", null, 400],
    ["admin", "GET", "/exportar", null, 200],
    ["admin", "GET", "/exportar?tipo=entrada", null, 200],
    ["admin", "GET", "/exportar?q=jos%C3%A9", null, 200],
    // Borrar un envío
    ["ana", "DELETE", "/envios/3", null, 403],
    ["admin", "DELETE", "/envios/3", null, 200],
    ["admin", "GET", "/envios/3", null, 404],
    ["admin", "GET", "/envios/3/fotos", null, 404],
    ["admin", "GET", "/cierre", null, 200],
    ["admin", "GET", "/resumen?empresa=3", null, 200],
    // Rutas y protocolo
    ["admin", "GET", "/nada", null, 404],
    ["admin", "GET", "/envios/abc", null, 404],
    ["admin", "GET", "/envios/1/fotos/2", null, 404],
    ["admin", "GET", "/empresas/1/envios", null, 404],
    ["admin", "GET", "/envios/0000000000001", null, 404],
    ["admin", "POST", "/envios", E(), 403, { "X-Requested-With": "" }],
    ["admin", "POST", "/envios", E(), 403, { Origin: "https://otro.ejemplo" }],
    // Cambiar el PIN y salir
    ["admin", "POST", "/pin", { actual: "0000", nuevo: "5555" }, 400],
    ["admin", "POST", "/pin", { actual: PIN_ADMIN, nuevo: "12" }, 400],
    ["admin", "POST", "/pin", { actual: PIN_ADMIN, nuevo: "5555" }, 200],
    ["admin", "GET", "/envios", null, 200],
    ["ana", "POST", "/salir", {}, 200],
    ["ana", "GET", "/envios", null, 401],
  ];
}
/* El final del guion: cinco PIN malos y el freno. En la PC el freno es para toda la dirección 127.0.0.1, así que va
   al final. */
const FRENO = [
  ...Array.from({ length: 5 }, (_, i) => ["ana", "POST", "/entrar", { persona_id: 2, pin: "000" + i }, 401]),
  ["ana", "POST", "/entrar", { persona_id: 2, pin: "2468" }, 429],
];

/* Corre el guion con los navegadores dados ({admin, ana}). Con `otro` (los de la PC), hace cada pedido en los dos lados
   y anota las diferencias. */
async function correrGuion(nube, otro, conFreno) {
  const diferencias = [];
  const pasos = guion().concat(conFreno ? FRENO : []);
  for (const [i, [quien, metodo, ruta, cuerpo, status, cab]] of pasos.entries()) {
    const a = await nube[quien].pedir(metodo, ruta, cuerpo, cab);
    const nombre = `paso ${i + 1}: ${quien} ${metodo} ${ruta}`;
    if (a.status !== status) diferencias.push(`${nombre}: la nube contestó ${a.status} (se esperaba ${status}) ${JSON.stringify(a.datos)}`);
    if (!otro) continue;
    const b = await otro[quien].pedir(metodo, ruta, cuerpo, cab);
    const dif = comparar(ruta, a, b);
    if (dif) diferencias.push(`${nombre}: ${dif}`);
  }
  if (diferencias.length) throw new Error(diferencias.length + " diferencias:\n" + diferencias.join("\n"));
}
/* Lo que cambia solo: la hora de cada cosa, y lo que la nube agrega (equipos, versión). */
function normal(ruta, datos) {
  const fuera = ruta.startsWith("/estado") ? new Set(["esta_pc", "nube", "equipo", "equipo_nombre", "registro", "version"]) : new Set();
  const hora = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$/;
  const ir = (x) => {
    if (Array.isArray(x)) return x.map(ir);
    if (x && typeof x === "object") {
      const o = {};
      for (const [k, v] of Object.entries(x)) if (!fuera.has(k)) o[k] = ir(v);
      return o;
    }
    return typeof x === "string" && hora.test(x) ? "<hora>" : x;
  };
  let d = ir(datos);
  if (ruta.startsWith("/bitacora") && Array.isArray(d)) d = d.filter((b) => b.accion !== "equipo").map(({ id, ...b }) => { void id; return b; });
  return d;
}
function comparar(ruta, a, b) {
  if (a.status !== b.status) return `la nube contestó ${a.status} y la PC ${b.status}: ${JSON.stringify(a.datos)} / ${JSON.stringify(b.datos)}`;
  try {
    if (a.datos !== null || b.datos !== null) assert.deepStrictEqual(normal(ruta, a.datos), normal(ruta, b.datos));
    else if (a.texto !== null || b.texto !== null) assert.strictEqual(a.texto, b.texto);
    else assert.deepStrictEqual(a.bytes, b.bytes);
  } catch (e) {
    return "contestaron distinto:\n" + String(e.message).split("\n").slice(0, 40).join("\n");
  }
  return null;
}
/* Lo que muestran dos copias de los mismos datos tiene que ser lo mismo. maxBit: hasta dónde llega la bitácora traída. */
async function compararVistas(origen, destino, maxBit) {
  // El nombre de la oficina no se compara: si la nube ya tenía uno, se queda el suyo
  const rutas = ["/envios", "/empresas", "/tasa", "/exportar", "/cierre", "/cierre?fecha=2026-12-01", "/cliente?cedula=V12345678",
    "/resumen?empresa=1", "/resumen?empresa=2", "/resumen?empresa=3"];
  assert.strictEqual((await destino.pedir("GET", "/ajustes")).datos.dias_retirar, (await origen.pedir("GET", "/ajustes")).datos.dias_retirar);
  for (const e of (await origen.pedir("GET", "/envios")).datos) {
    rutas.push("/envios/" + e.id, "/envios/" + e.id + "/historial", "/envios/" + e.id + "/fotos");
    for (const f of (await origen.pedir("GET", "/envios/" + e.id + "/fotos")).datos) rutas.push("/fotos/" + f.id);
  }
  const diferencias = [];
  for (const ruta of rutas) {
    const dif = comparar(ruta, await destino.pedir("GET", ruta), await origen.pedir("GET", ruta));
    if (dif) diferencias.push(ruta + ": " + dif);
  }
  // La bitácora traída conserva sus números
  const bo = (await origen.pedir("GET", "/bitacora")).datos.filter((b) => b.id <= maxBit);
  const bd = (await destino.pedir("GET", "/bitacora")).datos.filter((b) => b.id <= maxBit);
  try { assert.deepStrictEqual(bd, bo); } catch (e) { diferencias.push("/bitacora: " + String(e.message).slice(0, 2000)); }
  // Las personas: las mismas, con su papel (el PIN no se trae)
  const po = (await origen.pedir("GET", "/personas")).datos.map((p) => [p.nombre, p.rol, p.activo]);
  const pd = (await destino.pedir("GET", "/personas")).datos.map((p) => [p.nombre, p.rol, p.activo]);
  try { assert.deepStrictEqual(pd, po); } catch (e) { diferencias.push("/personas: " + e.message); }
  if (diferencias.length) throw new Error(diferencias.length + " diferencias:\n" + diferencias.join("\n"));
}

/* ------------------------------------------------------------ la versión de la PC (server.py), de verdad */
function buscarPython() {
  const candidatos = [process.env.PYTHON ? [process.env.PYTHON] : null, ["py", "-3"], ["python3"], ["python"]].filter(Boolean);
  for (const [exe, ...args] of candidatos) {
    const r = spawnSync(exe, [...args, "-c", "import sys; print(sys.executable if sys.version_info >= (3, 9) else '')"], { encoding: "utf8" });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  throw new Error("Para --pc hace falta Python 3 (o la variable PYTHON con su ruta).");
}
const puertoLibre = () => new Promise((ok, mal) => {
  const s = net.createServer();
  s.once("error", mal);
  s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => ok(p)); });
});
async function arrancarPC() {
  const datos = fs.mkdtempSync(path.join(os.tmpdir(), "envios-pc-")), puerto = await puertoLibre();
  const p = spawn(buscarPython(), [path.join(RAIZ, "server.py"), "--puerto", String(puerto), "--solo-esta-pc", "--no-abrir", "--sin-bcv"], {
    env: Object.assign({}, process.env, { ENVIOS_DATOS: datos, PYTHONIOENCODING: "utf-8" }), stdio: "ignore", windowsHide: true,
  });
  const base = "http://127.0.0.1:" + puerto;
  for (let i = 0; ; i++) {
    try { if ((await fetch(base + "/api/estado")).status === 200) break; } catch (e) { /* todavía no */ }
    if (i > 200) { p.kill(); throw new Error("La versión de la PC no arrancó."); }
    await new Promise((ok) => setTimeout(ok, 100));
  }
  return {
    base, datos, enviar: (req) => fetch(req),
    cerrar() {
      p.kill();
      try { fs.rmSync(datos, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }); } catch (e) { /* queda en la carpeta temporal */ }
    },
  };
}

async function pruebasConLaPC() {
  // La hora de la nube igual a la de esta PC, para que «hoy» sea el mismo día en las dos
  reloj.ahora = () => Date.now() - new Date().getTimezoneOffset() * 60e3 + 4 * 3600e3;
  const pc = await arrancarPC();
  modoPC = true;
  try {
    let pcs, nube;
    await prueba("La nube y la PC contestan lo mismo a los mismos pedidos", async () => {
      const n = nuevaNube();
      nube = { admin: new Navegador(n, "190.1.1.1"), ana: new Navegador(n, "190.3.3.3"), n };
      pcs = { admin: new Navegador(pc), ana: new Navegador(pc) };
      esperar(await pcs.admin.pedir("POST", "/configurar", { nombre: "Administración", pin: PIN_ADMIN, oficina: "Oficina Atamo" }), 200);
      esperar(await nube.admin.pedir("POST", "/configurar", { codigo: CODIGO, nombre: "Administración", pin: PIN_ADMIN, oficina: "Oficina Atamo" }), 200);
      const c = await nube.admin.pedir("POST", "/equipos", { nombre: "Teléfono de Ana" });
      esperar(await nube.ana.pedir("POST", "/equipo", { codigo: c.datos.codigo }), 200);
      await correrGuion(nube, pcs, true);
    });
    await prueba("El respaldo de la PC se trae a una nube nueva y las dos muestran lo mismo", async () => {
      const zip = (await pcs.admin.pedir("GET", "/respaldo")).bytes;
      assert(zip && zip.length > 100, "la PC dio su respaldo");
      if (ARGS.includes("--guardar-respaldo")) fs.writeFileSync(ARGS[ARGS.indexOf("--guardar-respaldo") + 1], zip);
      const leido = await Respaldo.leer(zip);
      assert.strictEqual(leido.formato, "pc");
      const { admin } = await nubeLista();
      const fin = await Traer.subir(leido, await Traer.huellaDe(zip), pedidor(admin));
      assert.strictEqual(fin.sinFoto, 0);
      const maxBit = leido.tablas.bitacora.reduce((m, b) => Math.max(m, b.id), 0);
      // Las vistas de la PC con la sesión de la administración (la de Ana quedó frenada al final del guion)
      await compararVistas(pcs.admin, admin, maxBit);
    });
  } finally {
    pc.cerrar();
    modoPC = false;
    relojFijo();
  }
}

/* ------------------------------------------------------------ una nube abierta, para verla en el navegador */
async function servir(puerto) {
  reloj.ahora = () => Date.now();
  // Sin salir a internet: la «página del BCV» es una de prueba
  globalThis.fetch = async () => new Response(BCV_PAGINA("886,2271", hoy()));
  const n = nuevaNube(null, "http://127.0.0.1:" + puerto);
  http.createServer(async (req, res) => {
    try {
      const partes = [];
      for await (const p of req) partes.push(p);
      const cuerpo = Buffer.concat(partes);
      const h = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") h.set(k, v);
      const r = await n.enviar(new Request("http://" + req.headers.host + req.url, {
        method: req.method, headers: h, body: ["GET", "HEAD"].includes(req.method) || !cuerpo.length ? undefined : cuerpo,
      }));
      const sale = {};
      r.headers.forEach((v, k) => { if (k !== "set-cookie") sale[k] = v; });
      if (r.headers.getSetCookie().length) sale["set-cookie"] = r.headers.getSetCookie();
      res.writeHead(r.status, sale);
      res.end(Buffer.from(await r.arrayBuffer()));
    } catch (e) {
      res.writeHead(500);
      res.end(String(e));
    }
  }).listen(puerto, "127.0.0.1", () => {
    console.log(`Nube de prueba en http://127.0.0.1:${puerto}  (clave de registro: ${CODIGO}). Ctrl+C para cerrarla.`);
  });
}

/* ------------------------------------------------------------ a correr */
if (ARGS.includes("--servir")) {
  await servir(Number(ARGS[ARGS.indexOf("--servir") + 1]) || 8790);
} else {
  console.log("Control de envíos · la nube " + VERSION);
  await pruebasDeLaNube();
  relojFijo();
  await prueba("El guion completo, solo en la nube: cada pedido con el código que da la PC", async () => {
    const { n, admin } = await nubeLista();
    await correrGuion({ admin, ana: await autorizar(n, admin, "Teléfono de Ana", "190.3.3.3") }, null, true);
  });
  if (ARGS.includes("--pc")) await pruebasConLaPC();
  console.log(`\n${bien} bien, ${mal} mal`);
  process.exitCode = mal ? 1 : 0;
}
