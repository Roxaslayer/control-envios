/* Control de envíos · la nube (Cloudflare).

   - El Worker (export default) recibe todo. Lo de /api/ lo pasa a la oficina; lo demás son los archivos de la página
     (index.html, app.js…), que Cloudflare entrega solo, sin gastar pedidos del Worker.
   - La oficina (la clase Oficina) es un Durable Object: un solo lugar, con su base SQLite, que atiende los pedidos de
     uno en uno. Hace lo mismo que server.py de la versión de la PC, con los mismos textos.
   - Las fotos van al depósito R2 (FOTOS), con la llave «fotos/<envío>/<nombre>.jpg».
   - Cada tres horas la tarea programada pide la tasa del BCV (/__bcv: el Worker no deja pasar esa ruta desde afuera).

   Lo que la nube agrega a la PC:
   - Equipos autorizados. En la PC, solo entraba quien estaba en el wifi de la oficina. En internet, cualquiera puede
     abrir la dirección: por eso cada teléfono o computadora se autoriza una vez, con un código de 8 números que crea
     la administración (vale 15 minutos y una sola vez). Sin eso, ni siquiera se puede probar un PIN.
   - La clave de registro (REGISTRO, un secreto de Cloudflare): con ella se crea la primera administración y, si se
     pierde el acceso, se recupera. Es lo que en la PC hacía «solo desde esta PC» y --borrar-pin.
   - Páginas: la lista, la exportación y el respaldo vienen en partes, para no pasar del tiempo de cálculo de cada
     pedido del plan gratis (unos 10 ms).
   - Traer los datos de la PC (importar): la página lee el respaldo de la 1.4 y lo manda por partes. */
import {
  Base, Rechazo, reloj, hoy, ahoraDb, ahoraIso, veIso, masDias, sello, pyStrip, pySplit, pyLen, pyCorta, pyVerdad,
  pyInt, pyTexto, fechaValida, nombreValido, aTasa, azarHex, azarB64url, azarDigitos, centavosTxt,
} from "./base.js";
import { sha256, igual, cifrarPin, comprobarPin, pinValido, leerCookie, nombreCookie, galleta } from "./acceso.js";
import {
  VERSION, TIPOS, ESTADOS, ESTADO_TXT, MONEDAS, FORMAS_PAGO, ROLES, TEXT_FIELDS, MAX_FOTOS_POR_ENVIO, ENVIO_SELECT,
  fullname, personaConNombre, log, diasRetirar, cobradoAqui, anotarCobro, tasaLegible, guardarTasa, tasaDe,
  limpiarEnvio, envioDict, cambiosTxt, qsUno, filtro, esImagen,
} from "./reglas.js";
import { consultarBcv, concatenar } from "./bcv.js";

const MAX_BODY = 64 * 1024;
const MAX_IMPORTAR = 512 * 1024;
const MAX_FOTO = 8 * 1024 * 1024;
const SESION_DIAS = 30;
const EQUIPO_DIAS = 400;          // lo más que un navegador guarda una cookie; se renueva cada vez que se abre
const CODIGO_MINUTOS = 15;
const MAX_CODIGOS = 10;
const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])$/;
const CSP = "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; "
  + "connect-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; "
  + "form-action 'self'; object-src 'none'";
const SIN_EQUIPO = "Este equipo todavía no tiene permiso para abrir el sistema. Pide un código a la administración.";
const IMPORTANDO = "Se están trayendo los datos de la PC. Espera a que termine.";
const CLASES_FOTO = ["paquete", "guia", "otra"];

/* ------------------------------------------------------------ el Worker */
const oficina = (env) => env.OFICINA.get(env.OFICINA.idFromName("oficina"));

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.protocol === "http:" && !LOCAL.test(url.hostname)) {
      url.protocol = "https:";
      return Response.redirect(url.toString(), 301);
    }
    if (url.pathname.startsWith("/api/")) {
      // La dirección de quien pregunta la pone Cloudflare: la que venga en la petición no se cree
      const h = new Headers(req.headers);
      h.set("X-Envios-IP", req.headers.get("CF-Connecting-IP") || "local");
      return oficina(env).fetch(new Request(req, { headers: h, duplex: "half" }));
    }
    return env.ASSETS.fetch(req);
  },
  async scheduled(evento, env, ctx) {
    ctx.waitUntil(oficina(env).fetch("https://oficina.interna/__bcv", { method: "POST" }));
  },
};

/* ------------------------------------------------------------ respuestas */
function respuesta(status, cuerpo, tipo, extra, cache, https) {
  const h = new Headers();
  h.set("Content-Type", tipo);
  h.set("X-Content-Type-Options", "nosniff");
  h.set("X-Frame-Options", "DENY");
  h.set("Referrer-Policy", "no-referrer");
  h.set("Content-Security-Policy", CSP);
  h.set("Cache-Control", cache || "no-store");
  if (https) h.set("Strict-Transport-Security", "max-age=31536000");
  for (const [k, v] of extra || []) h.append(k, v);
  return new Response(cuerpo, { status, headers: h });
}
const json = (https, status, datos, extra) =>
  respuesta(status, JSON.stringify(datos === undefined ? null : datos), "application/json; charset=utf-8", extra, null, https);

/* ------------------------------------------------------------ lo que llega */
async function leerCuerpo(req, limite) {
  const largo = req.headers.get("Content-Length");
  if (largo !== null) {
    const n = pyInt(largo);
    if (n === null) throw new Rechazo("Petición inválida");
    if (n < 0 || n > limite) throw new Rechazo("Petición demasiado grande", 413);
  }
  if (!req.body) return new Uint8Array(0);
  const lector = req.body.getReader(), partes = [];
  let n = 0;
  for (;;) {
    const { done, value } = await lector.read();
    if (done) break;
    n += value.length;
    if (n > limite) {
      lector.cancel().catch(() => {});
      throw new Rechazo("Petición demasiado grande", 413);
    }
    partes.push(value);
  }
  return concatenar(partes, n);
}
async function leerJson(req, limite) {
  const b = await leerCuerpo(req, limite || MAX_BODY);
  if (!b.length) return {};
  let data;
  try {
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b));
  } catch (e) {
    throw new Rechazo("JSON inválido");
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) throw new Rechazo("Datos inválidos");
  return data;
}
const tiene = (d, k) => Object.prototype.hasOwnProperty.call(d, k);

/* La petición viene de la página del sistema, no de otro sitio (igual que same_origin_ok de server.py). */
function mismoOrigen(req, url) {
  if (req.headers.get("X-Requested-With") !== "control-envios") return false;
  const origen = req.headers.get("Origin");
  if (origen) {
    let host;
    try { host = new URL(origen).host; } catch (e) { return false; }
    if (host !== url.host) return false;
  }
  return true;
}

const registroListo = (env) => typeof env.REGISTRO === "string" && env.REGISTRO.length >= 16;
/* round() de Python: los .5 van al par. */
function pyRound(x) {
  const f = Math.floor(x), d = x - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}
function limiteDe(qs, defecto) {
  const v = qsUno(qs, "limite");
  if (!v) return defecto;
  if (!/^[0-9]{1,4}$/.test(v) || +v < 1 || +v > 1000) throw new Rechazo("Límite inválido");
  return +v;
}
/* «2026-12-10_345»: dónde sigue una lista que viene en partes (la fecha y el número del último envío). */
function paginaDe(v) {
  const m = /^(.{10})_([0-9]{1,12})$/.exec(v);
  if (!m) throw new Rechazo("Página inválida");
  return [fechaValida(m[1], "página"), Number(m[2])];
}
const csvCampo = (v) => (/[;"\r\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v);
/* Evita que Excel ejecute fórmulas escritas en un campo de texto. */
const seguro = (t) => (["=", "+", "-", "@", "\t", "\r"].includes(t.slice(0, 1)) ? "'" + t : t);
const CABECERA_CSV = [
  "Empresa", "Fecha", "Tipo", "Guía", "Estado", "Moneda", "Forma de pago",
  "Remitente nombre", "Remitente apellido", "Remitente cédula", "Remitente celular",
  "Destino", "Cobro a destino", "Paquete (remitente)", "Monto total",
  "Destinatario nombre", "Destinatario apellido", "Destinatario cédula", "Destinatario celular",
  "Paquete (destinatario)", "Monto cancelado", "Saldo por cobrar", "Notas",
];
/* Lo que lleva el respaldo de la nube. De las personas no va el PIN; de la nube no van las sesiones, los equipos, los
   códigos ni la pimienta: el respaldo sirve para no perder datos, no para entrar al sistema. */
const TABLAS_RESPALDO = new Map([
  ["empresas", "SELECT rowid AS _fila, * FROM empresas"],
  ["personas", "SELECT rowid AS _fila, id, nombre, rol, activo, creado, pin <> '' AS tiene_pin FROM personas"],
  ["envios", "SELECT rowid AS _fila, * FROM envios"],
  ["cobros", "SELECT rowid AS _fila, * FROM cobros"],
  ["tasas", "SELECT rowid AS _fila, * FROM tasas"],
  ["fotos", "SELECT rowid AS _fila, * FROM fotos"],
  ["bitacora", "SELECT rowid AS _fila, * FROM bitacora"],
  ["ajustes", "SELECT rowid AS _fila, * FROM ajustes"],
]);
/* El nombre de un equipo: «Teléfono de Ana». */
function nombreEquipo(v) {
  const t = pySplit(pyTexto(v)).join(" ").normalize("NFC");
  if (pyLen(t) < 1 || pyLen(t) > 40) throw new Rechazo("Ponle un nombre al equipo, de 1 a 40 letras (por ejemplo: Teléfono de Ana)");
  if (/\p{C}/u.test(t)) throw new Rechazo("El nombre tiene caracteres que no se pueden usar");
  return t;
}
const esEntero = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const txtImp = (v, max) => (v === null || v === undefined ? "" : pyCorta(String(v), max));
function fechaImp(v) {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  try { return fechaValida(v); } catch (e) { return null; }
}

/* Lo cobrado en el día, todo en bolívares y todo en dólares, con la tasa de ese día. server.py lo calcula con
   Decimal y redondea los .5 hacia afuera; aquí con enteros exactos: U y B en centavos, la tasa M/10^s.
   en_bs = (U·M + B·10^s) / 10^s   y   en_usd = (U·M + B·10^s) / M. */
export function equivalencia(valor, usd, bs) {
  const [ent, dec = ""] = String(valor).split(".");
  const M = BigInt(ent + dec), escala = 10n ** BigInt(dec.length);
  const N = BigInt(usd) * M + BigInt(bs) * escala;
  return { en_bs: Number(dividirRedondeando(N, escala)), en_usd: Number(dividirRedondeando(N, M)) };
}
function dividirRedondeando(num, den) {
  const neg = num < 0n, a = neg ? -num : num;
  let q = a / den;
  if ((a % den) * 2n >= den) q += 1n;
  return neg ? -q : q;
}

/* ------------------------------------------------------------ la oficina */
export class Oficina {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env || {};
    this.db = new Base(ctx.storage);
    ctx.blockConcurrencyWhile(async () => this.db.preparar());
  }

  async fetch(req) {
    const url = new URL(req.url), https = url.protocol === "https:";
    try {
      if (url.pathname === "/__bcv") {
        // Solo la tarea programada llega aquí: el Worker pasa a la oficina nada más que lo de /api/
        if (req.method === "POST") {
          // De paso se borran las sesiones, los códigos y los frenos vencidos (con las direcciones de internet que
          // anotan), como al arrancar: preparar() se puede correr todas las veces
          this.db.preparar();
          try { await this.buscarBcv(); } catch (e) { /* sin conexión o la página cambió: se intenta en tres horas */ }
        }
        return new Response(null, { status: 204 });
      }
      return await this.atender(req, url, https);
    } catch (e) {
      if (e instanceof Rechazo) return json(https, e.status, { error: e.mensaje });
      if (/constraint failed/i.test(String(e && e.message))) return json(https, 409, { error: "Ese dato ya existe o no es válido" });
      console.error("Error:", (e && e.stack) || e);
      return json(https, 500, { error: "Error interno" });
    }
  }

  async atender(req, url, https) {
    const metodo = req.method === "HEAD" ? "GET" : req.method;
    if (!["GET", "POST", "PUT", "DELETE"].includes(metodo)) throw new Rechazo("Petición no admitida", 405);
    if (!url.pathname.startsWith("/api/")) throw new Rechazo("No encontrado", 404);
    if (metodo !== "GET" && !mismoOrigen(req, url)) throw new Rechazo("Petición rechazada", 403);
    const partes = url.pathname.replace(/^\/+|\/+$/g, "").split("/").slice(1);
    const c = { req, url, https, metodo, partes, qs: url.searchParams, ip: req.headers.get("X-Envios-IP") || "local" };
    await this.reconocerEquipo(c);
    const configurado = this.configurado();
    const clave = metodo + " " + (partes[0] || "");

    if (clave === "GET estado") return this.estado(c, configurado);
    if (clave === "POST equipo") return this.autorizarEquipo(c);
    if (clave === "POST configurar") return this.configurar(c);
    if (clave === "POST salir") return this.salir(c);
    if (!c.equipo) throw new Rechazo(SIN_EQUIPO, 401);
    if (clave === "POST entrar") return this.entrar(c, configurado);

    // Todo lo demás necesita sesión
    c.yo = configurado ? await this.sesion(c) : null;
    if (!c.yo) throw new Rechazo("Sesión vencida", 401);
    if (partes[0] === "importar") return this.importar(c);

    if (partes.length > 3) throw new Rechazo("No encontrado", 404);
    let rid = null;
    if (partes.length >= 2) {
      if (!/^[0-9]{1,12}$/.test(partes[1])) throw new Rechazo("No encontrado", 404);
      rid = Number(partes[1]);
    }
    const sub = partes.length === 3 ? partes[2] : null;
    if (sub !== null && partes[0] !== "envios") throw new Rechazo("No encontrado", 404);

    if (partes[0] === "empresas") return this.empresas(c, rid);
    if (partes[0] === "envios") {
      if (sub === "fotos") return this.fotosEnvio(c, rid);
      if (sub === "aviso") return this.aviso(c, rid);
      if (sub === "historial") return this.historial(c, rid);
      if (sub !== null) throw new Rechazo("No encontrado", 404);
      return this.envios(c, rid);
    }
    if (partes[0] === "fotos" && rid !== null) return this.foto(c, rid);
    if (partes[0] === "personas") return this.personas(c, rid);
    if (partes[0] === "equipos") return this.equipos(c, rid);
    if (rid !== null) throw new Rechazo("No encontrado", 404);

    switch (clave) {
      case "GET resumen": return this.resumen(c);
      case "GET cliente": return this.cliente(c);
      case "GET exportar": return this.exportar(c);
      case "GET cierre": return this.cierre(c);
      case "GET tasa": return this.tasa(c);
      case "POST tasa": return this.tasaManual(c);
      case "POST tasa-bcv": return this.tasaBcv(c);
      case "GET bitacora": this.exigirAdmin(c.yo); return this.bitacora(c);
      case "GET respaldo": this.exigirAdmin(c.yo); return this.respaldo(c);
      case "GET telefono": return json(c.https, 200, { lan: false, urls: [], qr: "" });
      case "GET actualizacion": return json(c.https, 200, {
        actual: VERSION, ultima: null, disponible: false, notas: "", puede_instalar: false,
        motivo: "La versión en la nube se pone al día sola: no hay nada que instalar.", error: null,
      });
      case "POST actualizacion":
        this.exigirAdmin(c.yo);
        throw new Rechazo("La versión en la nube se pone al día sola: no hay nada que instalar.", 403);
      case "GET ajustes": return json(c.https, 200, { oficina: this.db.ajuste("oficina", ""), dias_retirar: diasRetirar(this.db) });
      case "PUT ajustes": return this.ajustes(c);
      case "POST pin": return this.cambiarPin(c);
    }
    throw new Rechazo("No encontrado", 404);
  }

  /* ---------------------------------------------------------- equipos, sesiones y PIN */
  configurado() {
    return Boolean(this.db.uno("SELECT 1 AS x FROM personas WHERE rol = 'admin' AND activo = 1 AND pin <> ''"));
  }

  async reconocerEquipo(c) {
    c.equipo = null;
    c.tokenEquipo = null;
    const tok = leerCookie(c.req, nombreCookie("envios_equipo", c.https));
    if (!tok) return;
    const e = this.db.uno("SELECT * FROM equipos WHERE huella = ? AND activo = 1", await sha256(tok));
    if (!e) return;
    c.equipo = e;
    c.tokenEquipo = tok;
    // Cuándo se usó por última vez, como mucho una vez por hora
    if (!e.ultimo || e.ultimo < veIso(reloj.ahora() - 3600e3).replace("T", " ")) {
      this.db.correr("UPDATE equipos SET ultimo = ? WHERE id = ?", ahoraDb(), e.id);
    }
  }

  async sesion(c) {
    const tok = leerCookie(c.req, nombreCookie("envios_sesion", c.https));
    if (!tok || !c.equipo) return null;
    return this.db.uno(
      "SELECT p.* FROM sesiones s JOIN personas p ON p.id = s.persona_id "
      + "WHERE s.token_hash = ? AND s.expira > ? AND s.equipo_id = ? AND p.activo = 1 AND p.pin <> ''",
      await sha256(tok), ahoraIso(), c.equipo.id);
  }

  async llave() {
    const token = azarB64url(32);
    return { token, huella: await sha256(token) };
  }
  guardarSesion(llave, persona, equipoId) {
    this.db.correr("INSERT INTO sesiones (token_hash, expira, persona_id, equipo_id) VALUES (?, ?, ?, ?)",
      llave.huella, veIso(reloj.ahora() + SESION_DIAS * 86400e3), persona.id, equipoId);
  }
  respuestaSesion(c, llave, persona, extra) {
    return json(c.https, 200, { ok: true, yo: { id: persona.id, nombre: persona.nombre, rol: persona.rol } },
      [["Set-Cookie", galleta("envios_sesion", llave.token, SESION_DIAS * 86400, c.https)], ...(extra || [])]);
  }

  async estado(c, configurado) {
    const yo = configurado && c.equipo ? await this.sesion(c) : null;
    const extra = c.equipo ? [["Set-Cookie", galleta("envios_equipo", c.tokenEquipo, EQUIPO_DIAS * 86400, c.https)]] : [];
    return json(c.https, 200, {
      configurado,
      sesion: yo !== null,
      yo: yo ? { id: yo.id, nombre: yo.nombre, rol: yo.rol } : null,
      personas: configurado && c.equipo
        ? this.db.todos("SELECT id, nombre FROM personas WHERE activo = 1 AND pin <> '' ORDER BY nombre") : [],
      oficina: c.equipo ? this.db.ajuste("oficina", "") : "",
      version: VERSION,
      esta_pc: false,
      nube: true,
      equipo: Boolean(c.equipo),
      equipo_nombre: c.equipo ? c.equipo.nombre : "",
      registro: registroListo(this.env),
    }, extra);
  }

  /* Freno para lo que se puede adivinar sin estar autorizado (los códigos y la clave de registro): unos pocos
     intentos por dirección y un tope para todos juntos, por si alguien prueba desde muchas direcciones. */
  frenar(c, base, porIp, todos) {
    const espera = Math.max(this.esperaVentana(`${base}:ip:${c.ip}`, porIp, 900), this.esperaVentana(`${base}:todos`, todos, 3600));
    if (espera) throw new Rechazo(`Demasiados intentos. Espera ${Math.max(1, Math.ceil(espera / 60))} min`, 429);
  }
  contarIntento(c, base) {
    this.contarVentana(`${base}:ip:${c.ip}`, 900);
    this.contarVentana(`${base}:todos`, 3600);
  }
  esperaVentana(clave, max, segundos) {
    const st = this.db.cache(clave);
    if (!st || st.n < max || reloj.ahora() - st.desde >= segundos * 1000) return 0;
    return Math.max(1, Math.ceil((st.desde + segundos * 1000 - reloj.ahora()) / 1000));
  }
  contarVentana(clave, segundos) {
    const ahora = reloj.ahora();
    let st = this.db.cache(clave);
    if (!st || ahora - st.desde >= segundos * 1000) st = { n: 0, desde: ahora };
    st.n += 1;
    this.db.ponerCache(clave, st, (st.desde + segundos * 1000 - ahora) / 1000);
  }

  /* Los intentos de PIN, como LoginLimiter de server.py: 5 fallos bloquean 5 minutos, luego el doble. Se cuenta por
     equipo y por persona. */
  bloqueo(clave) {
    const st = this.db.cache(clave), ahora = reloj.ahora();
    return st && st[1] > ahora ? Math.floor((st[1] - ahora) / 1000) + 1 : 0;
  }
  fallo(clave) {
    const ahora = reloj.ahora(), st = this.db.cache(clave) || [0, 0, 0];
    st[0] += 1;
    if (st[0] >= 5) {
      st[2] += 1;
      st[1] = ahora + 300e3 * 2 ** Math.min(st[2] - 1, 6);
      st[0] = 0;
    }
    this.db.ponerCache(clave, st, (Math.max(st[1], ahora) - ahora) / 1000 + 86400);
  }

  async autorizarEquipo(c) {
    const data = await leerJson(c.req);
    if (c.equipo) return json(c.https, 200, { ok: true, ya: true, nombre: c.equipo.nombre });
    this.frenar(c, "alta", 10, 200);
    const codigo = typeof data.codigo === "string" ? data.codigo.replace(/[\s.-]/g, "") : "";
    if (!/^[0-9]{8}$/.test(codigo)) throw new Rechazo("Escribe el código de 8 números que te dio la administración");
    const huella = await sha256("codigo:" + codigo), llave = await this.llave();
    const inv = this.db.uno("SELECT * FROM invitaciones WHERE huella = ? AND vence > ?", huella, reloj.ahora());
    if (!inv) {
      this.contarIntento(c, "alta");
      throw new Rechazo("Ese código no sirve o ya venció. Pide uno nuevo a la administración.");
    }
    const por = inv.por ? this.db.uno("SELECT * FROM personas WHERE id = ?", inv.por) : null;
    this.db.tx(() => {
      this.db.correr("DELETE FROM invitaciones WHERE huella = ?", huella);
      this.db.correr("INSERT INTO equipos (huella, nombre, creado, por) VALUES (?, ?, ?, ?)", llave.huella, inv.nombre, ahoraDb(), inv.por);
      log(this.db, por, "equipo", `Se autorizó el equipo «${inv.nombre}» con su código`);
    });
    return json(c.https, 200, { ok: true, nombre: inv.nombre },
      [["Set-Cookie", galleta("envios_equipo", llave.token, EQUIPO_DIAS * 86400, c.https)]]);
  }

  /* La primera administración (o recuperar el acceso), con la clave de registro. En la PC esto se hacía solo desde
     la PC de la oficina (y --borrar-pin para recuperar). Autoriza también este equipo. */
  async configurar(c) {
    const data = await leerJson(c.req);
    if (!registroListo(this.env)) throw new Rechazo("Falta poner la clave de registro en Cloudflare (REGISTRO). La guía dice cómo.", 503);
    this.frenar(c, "registro", 5, 50);
    const dada = typeof data.codigo === "string" ? pyStrip(data.codigo) : "";
    if (!igual(await sha256(dada), await sha256(this.env.REGISTRO))) {
      this.contarIntento(c, "registro");
      throw new Rechazo("La clave de registro no es correcta", 403);
    }
    const nombre = nombreValido(pyVerdad(data.nombre) ? data.nombre : "Administración");
    const pin = pinValido(data.pin);
    const oficinaNombre = pyCorta(pyStrip(pyTexto(data.oficina)), 60);
    const pinHash = await cifrarPin(pin, this.db.pimienta());
    const sesion = await this.llave();
    const equipo = c.equipo ? null : await this.llave();
    let persona;
    this.db.tx(() => {
      const yaEstaba = this.configurado();
      const existe = personaConNombre(this.db, nombre);
      let pid;
      if (existe) {
        this.db.correr("UPDATE personas SET pin = ?, rol = 'admin', activo = 1 WHERE id = ?", pinHash, existe.id);
        this.db.correr("DELETE FROM sesiones WHERE persona_id = ?", existe.id);
        pid = existe.id;
      } else {
        pid = this.db.crear("INSERT INTO personas (nombre, pin, rol, creado) VALUES (?, ?, 'admin', ?)", nombre, pinHash, ahoraDb());
      }
      if (oficinaNombre || this.db.ajuste("oficina", null) === null) this.db.ponerAjuste("oficina", oficinaNombre);
      persona = this.db.uno("SELECT * FROM personas WHERE id = ?", pid);
      log(this.db, persona, "pin", yaEstaba
        ? "Recuperó el acceso de la administración con la clave de registro" : "Creó el PIN de la administración");
      let equipoId = c.equipo ? c.equipo.id : null;
      if (equipo) {
        const nombreEq = yaEstaba ? "Equipo de recuperación" : "Primer equipo";
        equipoId = this.db.crear("INSERT INTO equipos (huella, nombre, creado, por) VALUES (?, ?, ?, ?)", equipo.huella, nombreEq, ahoraDb(), pid);
        log(this.db, persona, "equipo", `Autorizó este equipo («${nombreEq}»)`);
      }
      this.guardarSesion(sesion, persona, equipoId);
    });
    const extra = equipo ? [["Set-Cookie", galleta("envios_equipo", equipo.token, EQUIPO_DIAS * 86400, c.https)]] : [];
    return this.respuestaSesion(c, sesion, persona, extra);
  }

  async entrar(c, configurado) {
    if (!configurado) throw new Rechazo("Primero crea el PIN", 409);
    const data = await leerJson(c.req);
    const pid = pyInt(data.persona_id);
    if (pid === null) throw new Rechazo("Elige quién eres");
    const kEquipo = `pin:equipo:${c.equipo.id}`, kPersona = `pin:persona:${pid}`;
    const espera = Math.max(this.bloqueo(kEquipo), this.bloqueo(kPersona));
    if (espera) throw new Rechazo(`Demasiados intentos. Espera ${Math.max(1, pyRound(espera / 60))} min`, 429);
    // El intento se cuenta antes de comprobar el PIN: así muchos intentos a la vez no se saltan el freno
    this.fallo(kEquipo);
    this.fallo(kPersona);
    const persona = this.db.uno("SELECT * FROM personas WHERE id = ? AND activo = 1 AND pin <> ''", pid);
    const pin = typeof data.pin === "string" && pyLen(data.pin) <= 64 ? data.pin : null;
    const bueno = await comprobarPin(pin || "", persona ? persona.pin : "", this.db.pimienta());
    if (!(persona && pin !== null && bueno)) throw new Rechazo("PIN incorrecto", 401);
    this.db.quitarCache(kEquipo);
    this.db.quitarCache(kPersona);
    const sesion = await this.llave();
    const yo = this.db.tx(() => {
      const p = this.db.uno("SELECT * FROM personas WHERE id = ? AND activo = 1 AND pin <> ''", pid);
      if (!p) throw new Rechazo("PIN incorrecto", 401);
      log(this.db, p, "entrar", "Entró al sistema");
      this.guardarSesion(sesion, p, c.equipo.id);
      return p;
    });
    return this.respuestaSesion(c, sesion, yo);
  }

  async salir(c) {
    const tok = leerCookie(c.req, nombreCookie("envios_sesion", c.https));
    if (tok) this.db.correr("DELETE FROM sesiones WHERE token_hash = ?", await sha256(tok));
    return json(c.https, 200, { ok: true }, [["Set-Cookie", galleta("envios_sesion", "", 0, c.https)]]);
  }

  async cambiarPin(c) {
    const data = await leerJson(c.req);
    const k = `pin:persona:${c.yo.id}`, espera = this.bloqueo(k);
    if (espera) throw new Rechazo(`Demasiados intentos. Espera ${Math.max(1, pyRound(espera / 60))} min`, 429);
    this.fallo(k);
    const actual = typeof data.actual === "string" && pyLen(data.actual) <= 64 ? data.actual : null;
    const bueno = await comprobarPin(actual || "", c.yo.pin, this.db.pimienta());
    if (!(actual !== null && bueno)) throw new Rechazo("El PIN actual no es correcto", 400);
    this.db.quitarCache(k);
    const pinHash = await cifrarPin(pinValido(data.nuevo), this.db.pimienta());
    const sesion = await this.llave();
    const yo = this.db.tx(() => {
      this.db.correr("UPDATE personas SET pin = ? WHERE id = ?", pinHash, c.yo.id);
      this.db.correr("DELETE FROM sesiones WHERE persona_id = ?", c.yo.id);
      log(this.db, c.yo, "pin", "Cambió su PIN");
      const p = this.db.uno("SELECT * FROM personas WHERE id = ?", c.yo.id);
      this.guardarSesion(sesion, p, c.equipo.id);
      return p;
    });
    return this.respuestaSesion(c, sesion, yo);
  }

  exigirAdmin(yo) {
    if (yo.rol !== "admin") throw new Rechazo("Solo la administración puede hacer esto", 403);
  }
  estadoImportacion() {
    try { return JSON.parse(this.db.ajuste("importacion", "null")); } catch (e) { return null; }
  }
  exigirSinImportar() {
    const st = this.estadoImportacion();
    if (st && !st.terminado) throw new Rechazo(IMPORTANDO, 409);
  }
  fotosR2() {
    if (!this.env.FOTOS) throw new Rechazo("Las fotos no están activadas en Cloudflare (falta el depósito R2). La guía dice cómo.", 503);
    return this.env.FOTOS;
  }

  /* ---------------------------------------------------------- equipos (solo la administración) */
  async equipos(c, rid) {
    this.exigirAdmin(c.yo);
    if (c.metodo === "GET" && rid === null) {
      const equipos = this.db.todos(
        "SELECT q.id, q.nombre, q.creado, q.ultimo, q.activo, q.quitado, p.nombre AS por "
        + "FROM equipos q LEFT JOIN personas p ON p.id = q.por ORDER BY q.activo DESC, q.id DESC");
      for (const e of equipos) e.este = e.id === c.equipo.id;
      const codigos = this.db.todos(
        "SELECT i.nombre, i.vence, p.nombre AS por FROM invitaciones i LEFT JOIN personas p ON p.id = i.por "
        + "WHERE i.vence > ? ORDER BY i.vence", reloj.ahora());
      for (const k of codigos) k.vence = veIso(k.vence);
      return json(c.https, 200, { equipos, codigos });
    }
    if (c.metodo === "POST" && rid === null) {
      const nombre = nombreEquipo((await leerJson(c.req)).nombre);
      for (let intento = 0; intento < 5; intento++) {
        const codigo = azarDigitos(8), huella = await sha256("codigo:" + codigo);
        const r = this.db.tx(() => {
          if (this.db.uno("SELECT 1 AS x FROM invitaciones WHERE huella = ?", huella)) return null;
          this.db.correr("DELETE FROM invitaciones WHERE vence <= ?", reloj.ahora());
          if (this.db.valor("SELECT COUNT(*) AS n FROM invitaciones") >= MAX_CODIGOS) {
            throw new Rechazo("Hay demasiados códigos sin usar. Espera unos minutos a que venzan.", 409);
          }
          const vence = reloj.ahora() + CODIGO_MINUTOS * 60e3;
          this.db.correr("INSERT INTO invitaciones (huella, nombre, por, vence) VALUES (?, ?, ?, ?)", huella, nombre, c.yo.id, vence);
          log(this.db, c.yo, "equipo", `Creó un código para autorizar el equipo «${nombre}»`);
          return json(c.https, 201, { codigo, nombre, vence: veIso(vence), minutos: CODIGO_MINUTOS });
        });
        if (r) return r;
      }
      throw new Rechazo("No se pudo crear el código. Intenta de nuevo.", 500);
    }
    if (rid === null) throw new Rechazo("No encontrado", 404);
    const e = this.db.uno("SELECT * FROM equipos WHERE id = ?", rid);
    if (!e) throw new Rechazo("Ese equipo no existe", 404);
    if (c.metodo === "PUT") {
      const nombre = nombreEquipo((await leerJson(c.req)).nombre);
      if (nombre !== e.nombre) {
        this.db.tx(() => {
          this.db.correr("UPDATE equipos SET nombre = ? WHERE id = ?", nombre, rid);
          log(this.db, c.yo, "equipo", `Cambió el nombre del equipo «${e.nombre}» a «${nombre}»`);
        });
      }
      return json(c.https, 200, { ok: true });
    }
    if (c.metodo === "DELETE") {
      if (e.id === c.equipo.id) throw new Rechazo("No puedes quitar el equipo que estás usando");
      if (e.activo) {
        this.db.tx(() => {
          this.db.correr("UPDATE equipos SET activo = 0, quitado = ? WHERE id = ?", ahoraDb(), rid);
          this.db.correr("DELETE FROM sesiones WHERE equipo_id = ?", rid);
          log(this.db, c.yo, "equipo", `Le quitó el permiso al equipo «${e.nombre}»`);
        });
      }
      return json(c.https, 200, { ok: true });
    }
    throw new Rechazo("No encontrado", 404);
  }

  /* ---------------------------------------------------------- personas */
  async personas(c, rid) {
    this.exigirAdmin(c.yo);
    if (c.metodo === "GET" && rid === null) {
      return json(c.https, 200, this.db.todos(
        "SELECT p.id, p.nombre, p.rol, p.activo, p.creado, p.pin <> '' AS tiene_pin, "
        + "(SELECT MAX(b.momento) FROM bitacora b WHERE b.persona_id = p.id AND b.accion = 'entrar') AS ultima "
        + "FROM personas p ORDER BY p.activo DESC, p.nombre"));
    }
    if (c.metodo === "POST" && rid === null) {
      const data = await leerJson(c.req);
      const nombre = nombreValido(data.nombre);
      const rol = pyVerdad(data.rol) ? data.rol : "empleado";
      if (!ROLES.includes(rol)) throw new Rechazo("Rol inválido");
      const pin = pinValido(data.pin);
      if (personaConNombre(this.db, nombre)) throw new Rechazo("Ya hay una persona con ese nombre", 409);
      const pinHash = await cifrarPin(pin, this.db.pimienta());
      return this.db.tx(() => {
        if (personaConNombre(this.db, nombre)) throw new Rechazo("Ya hay una persona con ese nombre", 409);
        const pid = this.db.crear("INSERT INTO personas (nombre, pin, rol, creado) VALUES (?, ?, ?, ?)", nombre, pinHash, rol, ahoraDb());
        log(this.db, c.yo, "persona", `Agregó a ${nombre} (${rol === "admin" ? "administración" : "empleado"})`);
        return json(c.https, 201, { id: pid, nombre, rol, activo: 1 });
      });
    }
    if (rid === null || c.metodo !== "PUT") throw new Rechazo("No encontrado", 404);
    if (!this.db.uno("SELECT 1 AS x FROM personas WHERE id = ?", rid)) throw new Rechazo("Esa persona no existe", 404);
    const data = await leerJson(c.req);
    /* Qué cambia, con los mismos textos y en el mismo orden que server.py. Se calcula dos veces: antes de cifrar el
       PIN nuevo (para avisar enseguida si algo está mal) y otra vez, ya con el PIN cifrado, al guardar. */
    const plan = (p, pinHash) => {
      const cambios = {}, notas = [];
      if (tiene(data, "nombre")) {
        const nombre = nombreValido(data.nombre);
        if (nombre !== p.nombre) {
          if (personaConNombre(this.db, nombre, rid)) throw new Rechazo("Ya hay una persona con ese nombre", 409);
          cambios.nombre = nombre;
          notas.push(`nombre: ${p.nombre} → ${nombre}`);
        }
      }
      if (tiene(data, "rol")) {
        if (!ROLES.includes(data.rol)) throw new Rechazo("Rol inválido");
        if (data.rol !== p.rol) {
          cambios.rol = data.rol;
          notas.push("ahora es " + (data.rol === "admin" ? "administración" : "empleado"));
        }
      }
      if (tiene(data, "activo")) {
        const activo = data.activo === true || data.activo === 1 ? 1 : 0;
        if (activo !== p.activo) {
          if (!activo && rid === c.yo.id) throw new Rechazo("No puedes desactivarte a ti mismo");
          cambios.activo = activo;
          notas.push(activo ? "activada de nuevo" : "desactivada");
        }
      }
      if (pyVerdad(data.pin)) {
        pinValido(data.pin);
        cambios.pin = pinHash;
        notas.push("PIN nuevo");
      }
      return { cambios, notas };
    };
    const primero = plan(this.db.uno("SELECT * FROM personas WHERE id = ?", rid), null);
    const pinHash = "pin" in primero.cambios ? await cifrarPin(data.pin, this.db.pimienta()) : null;
    return this.db.tx(() => {
      const p = this.db.uno("SELECT * FROM personas WHERE id = ?", rid);
      if (!p) throw new Rechazo("Esa persona no existe", 404);
      const { cambios, notas } = plan(p, pinHash);
      if (!Object.keys(cambios).length) return json(c.https, 200, { ok: true });
      const nuevoRol = "rol" in cambios ? cambios.rol : p.rol;
      const nuevoActivo = "activo" in cambios ? cambios.activo : p.activo;
      if (p.rol === "admin" && p.activo && (nuevoRol !== "admin" || !nuevoActivo)) {
        const otros = this.db.valor(
          "SELECT COUNT(*) AS n FROM personas WHERE rol = 'admin' AND activo = 1 AND pin <> '' AND id <> ?", rid);
        if (!otros) throw new Rechazo("Tiene que quedar al menos una persona de la administración");
      }
      const claves = Object.keys(cambios);   // nombre, rol, activo, pin: fijas de arriba, nunca del usuario
      this.db.correr(`UPDATE personas SET ${claves.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, ...claves.map((k) => cambios[k]), rid);
      if ("pin" in cambios || cambios.activo === 0 || "rol" in cambios) this.db.correr("DELETE FROM sesiones WHERE persona_id = ?", rid);
      log(this.db, c.yo, "persona", `${"nombre" in cambios ? cambios.nombre : p.nombre}: ` + notas.join(", "));
      return json(c.https, 200, { ok: true });
    });
  }

  /* ---------------------------------------------------------- empresas */
  async empresas(c, rid) {
    if (c.metodo === "GET" && rid === null) {
      return json(c.https, 200, this.db.todos(
        "SELECT m.id, m.nombre, m.orden, "
        + "(SELECT COUNT(*) FROM envios e WHERE e.empresa_id = m.id AND e.eliminado = 0) AS envios "
        + "FROM empresas m ORDER BY m.orden, m.id"));
    }
    this.exigirAdmin(c.yo);
    if (c.metodo === "POST" && rid === null) {
      const nombre = pyStrip(pyTexto((await leerJson(c.req)).nombre));
      if (!(pyLen(nombre) >= 1 && pyLen(nombre) <= 40)) throw new Rechazo("Escribe un nombre de 1 a 40 caracteres");
      this.exigirSinImportar();
      return this.db.tx(() => {
        const orden = this.db.valor("SELECT COALESCE(MAX(orden), -1) + 1 AS o FROM empresas");
        const id = this.db.crear("INSERT INTO empresas (nombre, orden, creado) VALUES (?, ?, ?)", nombre, orden, ahoraDb());
        log(this.db, c.yo, "empresa", `Agregó la empresa ${nombre}`);
        return json(c.https, 201, { id, nombre, orden, envios: 0 });
      });
    }
    if (rid === null) throw new Rechazo("No encontrado", 404);
    const emp = this.db.uno("SELECT * FROM empresas WHERE id = ?", rid);
    if (!emp) throw new Rechazo("No encontrado", 404);
    if (c.metodo === "PUT") {
      const nombre = pyStrip(pyTexto((await leerJson(c.req)).nombre));
      if (!(pyLen(nombre) >= 1 && pyLen(nombre) <= 40)) throw new Rechazo("Escribe un nombre de 1 a 40 caracteres");
      this.exigirSinImportar();
      return this.db.tx(() => {
        this.db.correr("UPDATE empresas SET nombre = ? WHERE id = ?", nombre, rid);
        log(this.db, c.yo, "empresa", `Cambió el nombre de ${emp.nombre} a ${nombre}`);
        return json(c.https, 200, { id: rid, nombre });
      });
    }
    if (c.metodo === "DELETE") {
      this.exigirSinImportar();
      return this.db.tx(() => {
        if (this.db.valor("SELECT COUNT(*) AS n FROM envios WHERE empresa_id = ?", rid)) {
          throw new Rechazo("Esta empresa tiene envíos registrados y no se puede borrar", 409);
        }
        this.db.correr("DELETE FROM empresas WHERE id = ?", rid);
        log(this.db, c.yo, "empresa", `Borró la pestaña ${emp.nombre} (no tenía envíos)`);
        return json(c.https, 200, { ok: true });
      });
    }
    throw new Rechazo("No encontrado", 404);
  }

  /* ---------------------------------------------------------- envíos */
  getEnvio(rid) {
    const row = this.db.uno(`${ENVIO_SELECT} WHERE e.id = ? AND e.eliminado = 0`, rid);
    if (!row) throw new Rechazo("Ese envío no existe", 404);
    return row;
  }

  async envios(c, rid) {
    if (c.metodo === "GET" && rid === null) {
      const { where, args } = filtro(this.db, c.qs);
      let w = where;
      const a = [...args];
      // En la nube la página pide la lista en partes: «antes» dice desde dónde sigue
      const antes = qsUno(c.qs, "antes");
      if (antes) {
        const [f, i] = paginaDe(antes);
        w += " AND (e.fecha < ? OR (e.fecha = ? AND e.id < ?))";
        a.push(f, f, i);
      }
      const limite = limiteDe(c.qs, 1000);
      const filas = this.db.todos(`${ENVIO_SELECT} WHERE ${w} ORDER BY e.fecha DESC, e.id DESC LIMIT ${limite}`, ...a);
      return json(c.https, 200, filas.map(envioDict));
    }
    if (c.metodo === "POST" && rid === null) {
      this.exigirSinImportar();
      const data = limpiarEnvio(this.db, await leerJson(c.req));
      const h = hoy();
      data.estado_desde = data.fecha > h ? h : data.fecha;
      data.creado_por = data.actualizado_por = c.yo.id;
      data.creado = data.actualizado = ahoraDb();
      const eid = this.db.tx(() => {
        const cols = Object.keys(data);   // nombres fijos de limpiarEnvio, nunca del usuario
        const id = this.db.crear(`INSERT INTO envios (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, ...cols.map((k) => data[k]));
        const dia = data.fecha <= h ? data.fecha : h;
        const m = cobradoAqui(data.tipo, data.cobro_destino, data.monto_total, data.monto_cancelado);
        anotarCobro(this.db, c.yo, id, data.empresa_id, dia, [0, data.moneda], [m, data.moneda], data.forma_pago);
        const quien = data.tipo === "salida" ? fullname(data.rem_nombre, data.rem_apellido) : fullname(data.des_nombre, data.des_apellido);
        log(this.db, c.yo, "crear",
          `Registró un envío que ${data.tipo === "salida" ? "sale" : "llega"}`
          + (data.guia ? `, guía ${data.guia}` : "") + (quien ? `, de ${quien}` : ""), id);
        return id;
      });
      return json(c.https, 201, envioDict(this.getEnvio(eid)));
    }
    if (rid === null) throw new Rechazo("No encontrado", 404);
    const fila = this.getEnvio(rid);
    if (c.metodo === "GET") return json(c.https, 200, envioDict(fila));
    if (c.metodo === "PUT") {
      this.exigirSinImportar();
      const data = limpiarEnvio(this.db, await leerJson(c.req));
      return this.db.tx(() => {
        const row = this.getEnvio(rid);
        const detalle = cambiosTxt(this.db, row, data);
        const todo = Object.assign({}, data, { actualizado_por: c.yo.id });
        if (data.estado !== row.estado) todo.estado_desde = hoy();
        todo.actualizado = ahoraDb();
        const claves = Object.keys(todo);
        this.db.correr(`UPDATE envios SET ${claves.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, ...claves.map((k) => todo[k]), rid);
        const antes = [cobradoAqui(row.tipo, row.cobro_destino, row.monto_total, row.monto_cancelado), row.moneda];
        const despues = [cobradoAqui(data.tipo, data.cobro_destino, data.monto_total, data.monto_cancelado), data.moneda];
        anotarCobro(this.db, c.yo, rid, data.empresa_id, hoy(), antes, despues, data.forma_pago);
        if (detalle) log(this.db, c.yo, "cambiar", detalle, rid);
        return json(c.https, 200, envioDict(this.getEnvio(rid)));
      });
    }
    if (c.metodo === "DELETE") {
      this.exigirAdmin(c.yo);
      this.exigirSinImportar();
      // Se marca como eliminado; la fila sigue en la base y en los respaldos.
      this.db.tx(() => {
        this.db.correr("UPDATE envios SET eliminado = 1, actualizado = ?, actualizado_por = ? WHERE id = ?", ahoraDb(), c.yo.id, rid);
        const antes = [cobradoAqui(fila.tipo, fila.cobro_destino, fila.monto_total, fila.monto_cancelado), fila.moneda];
        anotarCobro(this.db, c.yo, rid, fila.empresa_id, hoy(), antes, [0, fila.moneda], fila.forma_pago);
        log(this.db, c.yo, "eliminar", "Eliminó el envío" + (fila.guia ? ` con guía ${fila.guia}` : ""), rid);
      });
      return json(c.https, 200, { ok: true });
    }
    throw new Rechazo("No encontrado", 404);
  }

  /* Anota que se le avisó a alguien por WhatsApp. El mensaje lo arma el navegador. */
  async aviso(c, rid) {
    if (c.metodo !== "POST") throw new Rechazo("No encontrado", 404);
    this.getEnvio(rid);
    const data = await leerJson(c.req);
    const a = data.a;
    if (a !== "rem" && a !== "des") throw new Rechazo("¿A quién se avisó?");
    this.exigirSinImportar();
    return this.db.tx(() => {
      const row = this.getEnvio(rid);
      const nombre = fullname(row[`${a}_nombre`], row[`${a}_apellido`]) || (a === "rem" ? "remitente" : "destinatario");
      this.db.correr("UPDATE envios SET avisado = ? WHERE id = ?", ahoraDb(), rid);
      log(this.db, c.yo, "aviso", `Avisó por WhatsApp a ${nombre} (${ESTADO_TXT[row.estado].toLowerCase()})`, rid);
      return json(c.https, 200, envioDict(this.getEnvio(rid)));
    });
  }

  historial(c, rid) {
    if (c.metodo !== "GET") throw new Rechazo("No encontrado", 404);
    this.getEnvio(rid);
    return json(c.https, 200, this.db.todos(
      "SELECT momento, persona, accion, detalle FROM bitacora WHERE envio_id = ? ORDER BY id DESC LIMIT 200", rid));
  }

  /* ---------------------------------------------------------- fotos */
  async fotosEnvio(c, rid) {
    const row = this.getEnvio(rid);
    if (c.metodo === "GET") {
      return json(c.https, 200, this.db.todos(
        "SELECT f.id, f.clase, f.bytes, f.subida, p.nombre AS persona FROM fotos f "
        + "LEFT JOIN personas p ON p.id = f.persona_id "
        + "WHERE f.envio_id = ? AND f.descartada = 0 ORDER BY f.id", rid));
    }
    if (c.metodo !== "POST") throw new Rechazo("No encontrado", 404);
    const clase = qsUno(c.qs, "clase") || "otra";
    if (!CLASES_FOTO.includes(clase)) throw new Rechazo("Tipo de foto inválido");
    const clave = qsUno(c.qs, "clave");
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(clave)) throw new Rechazo("Falta la clave de la foto");
    // El mismo envío repetido (se cortó la señal): no se guarda dos veces.
    const repetida = () => {
      const ya = this.db.uno("SELECT id, envio_id FROM fotos WHERE clave = ?", clave);
      if (!ya) return null;
      if (ya.envio_id !== rid) throw new Rechazo("Clave de foto repetida", 409);
      return json(c.https, 200, { id: ya.id, repetida: true });
    };
    const lleno = () => {
      if (this.db.valor("SELECT COUNT(*) AS n FROM fotos WHERE envio_id = ? AND descartada = 0", rid) >= MAX_FOTOS_POR_ENVIO) {
        throw new Rechazo(`Este envío ya tiene ${MAX_FOTOS_POR_ENVIO} fotos`, 409);
      }
    };
    const ya = repetida();
    if (ya) return ya;
    lleno();
    this.exigirSinImportar();
    const r2 = this.fotosR2();
    const datos = await leerCuerpo(c.req, MAX_FOTO);
    if (!esImagen(datos)) throw new Rechazo("Eso no es una foto JPG");
    const archivo = `${rid}/${clase}-${sello()}-${azarHex(4)}.jpg`;
    try {
      await r2.put("fotos/" + archivo, datos, { httpMetadata: { contentType: "image/jpeg" } });
    } catch (e) {
      throw new Rechazo("No se pudo guardar la foto. Intenta de nuevo.", 502);
    }
    // Mientras se guardaba la foto pudo llegar la misma (otra vez) o la número 40: se revisa de nuevo
    let sobra = true;
    try {
      return this.db.tx(() => {
        const otra = repetida();
        if (otra) return otra;
        this.getEnvio(rid);
        lleno();
        this.exigirSinImportar();
        const fid = this.db.crear(
          "INSERT INTO fotos (envio_id, clase, archivo, bytes, clave, persona_id, subida) VALUES (?, ?, ?, ?, ?, ?, ?)",
          rid, clase, archivo, datos.length, clave, c.yo.id, ahoraDb());
        const txt = { paquete: "del paquete", guia: "de la guía", otra: "" }[clase];
        log(this.db, c.yo, "foto", pyStrip(`Subió una foto ${txt}`), row.id);
        sobra = false;
        return json(c.https, 201, { id: fid, clase });
      });
    } finally {
      if (sobra) await r2.delete("fotos/" + archivo).catch(() => {});
    }
  }

  async foto(c, rid) {
    // Para el respaldo, la administración también recibe las fotos quitadas: no se borran, se descartan
    const todas = c.metodo === "GET" && qsUno(c.qs, "respaldo") === "1" && c.yo.rol === "admin";
    const f = this.db.uno(`SELECT * FROM fotos WHERE id = ?${todas ? "" : " AND descartada = 0"}`, rid);
    if (!f) throw new Rechazo("Esa foto no existe", 404);
    if (c.metodo === "GET") {
      const obj = await this.fotosR2().get("fotos/" + f.archivo);
      if (!obj) throw new Rechazo("Esa foto no existe", 404);
      return respuesta(200, obj.body, "image/jpeg", [["Content-Disposition", "inline"]], "private, max-age=86400", c.https);
    }
    if (c.metodo === "DELETE") {
      // No se borra: se descarta. La foto sigue en el depósito y en los respaldos.
      if (c.yo.rol !== "admin" && f.persona_id !== c.yo.id) throw new Rechazo("Solo quien la subió o la administración puede quitarla", 403);
      this.exigirSinImportar();
      this.db.tx(() => {
        this.db.correr("UPDATE fotos SET descartada = 1 WHERE id = ?", rid);
        log(this.db, c.yo, "foto", "Quitó una foto", f.envio_id);
      });
      return json(c.https, 200, { ok: true });
    }
    throw new Rechazo("No encontrado", 404);
  }

  /* ---------------------------------------------------------- resumen, clientes, tasa y cierre */
  resumen(c) {
    const empresa = qsUno(c.qs, "empresa");
    if (!/^[0-9]+$/.test(empresa)) throw new Rechazo("Empresa inválida");
    const eid = Number(empresa), h = hoy();
    const mes = this.db.uno(
      "SELECT COUNT(*) AS total, COALESCE(SUM(tipo = 'salida'), 0) AS salidas, COALESCE(SUM(tipo = 'entrada'), 0) AS entradas "
      + "FROM envios WHERE empresa_id = ? AND eliminado = 0 AND fecha >= ?", eid, h.slice(0, 8) + "01");
    const porRetirar = this.db.valor(
      "SELECT COUNT(*) AS n FROM envios WHERE empresa_id = ? AND eliminado = 0 AND estado = 'en_oficina'", eid);
    const dias = diasRetirar(this.db);
    const viejos = this.db.valor(
      "SELECT COUNT(*) AS n FROM envios WHERE empresa_id = ? AND eliminado = 0 AND estado = 'en_oficina' AND estado_desde <= ?",
      eid, masDias(h, -dias));
    const porCobrar = {}, cajaHoy = {};
    for (const r of this.db.todos(
      "SELECT moneda, SUM(monto_total - monto_cancelado) AS saldo, COUNT(*) AS n FROM envios "
      + "WHERE empresa_id = ? AND eliminado = 0 AND cobro_destino = 1 AND monto_total > monto_cancelado GROUP BY moneda", eid)) {
      porCobrar[r.moneda] = { saldo: r.saldo, envios: r.n };
    }
    for (const r of this.db.todos("SELECT moneda, SUM(monto) AS total FROM cobros WHERE fecha = ? GROUP BY moneda", h)) {
      if (r.total) cajaHoy[r.moneda] = r.total;
    }
    return json(c.https, 200, {
      mes, por_retirar: porRetirar, viejos, dias_retirar: dias, por_cobrar: porCobrar, caja_hoy: cajaHoy, tasa: tasaDe(this.db, h),
    });
  }

  /* Los últimos datos conocidos de una cédula, para no escribirlos de nuevo. */
  cliente(c) {
    const cedula = pyCorta(pyStrip(qsUno(c.qs, "cedula")), 20);
    if (pyLen(cedula) < 4) return json(c.https, 200, null);
    return json(c.https, 200, this.db.uno(
      "SELECT nombre, apellido, cel, (SELECT COUNT(*) FROM envios WHERE eliminado = 0 "
      + " AND (rem_cedula = ? OR des_cedula = ?)) AS envios FROM ("
      + " SELECT rem_nombre AS nombre, rem_apellido AS apellido, rem_cel AS cel, actualizado, id"
      + " FROM envios WHERE rem_cedula = ? AND eliminado = 0 AND rem_nombre <> ''"
      + " UNION ALL"
      + " SELECT des_nombre, des_apellido, des_cel, actualizado, id"
      + " FROM envios WHERE des_cedula = ? AND eliminado = 0 AND des_nombre <> ''"
      + ") ORDER BY actualizado DESC, id DESC LIMIT 1", cedula, cedula, cedula, cedula));
  }

  estadoBcv() {
    let st = null;
    try { st = JSON.parse(this.db.ajuste("bcv_estado", "null")); } catch (e) { st = null; }
    return st && typeof st === "object" ? st : { ultimo_intento: null, error: null };
  }
  /* Busca la tasa del BCV y la guarda. Devuelve la tasa o lanza un Rechazo (actualizar_tasa_bcv de server.py). */
  async buscarBcv() {
    const st = this.estadoBcv();
    st.ultimo_intento = ahoraIso();
    this.db.ponerAjuste("bcv_estado", JSON.stringify(st));
    let tasa;
    try {
      tasa = await consultarBcv();
    } catch (e) {
      st.error = e instanceof Rechazo ? e.mensaje : "No se pudo consultar el BCV. Escribe la tasa a mano.";
      this.db.ponerAjuste("bcv_estado", JSON.stringify(st));
      throw e instanceof Rechazo ? e : new Rechazo(st.error, 502);
    }
    st.error = null;
    this.db.tx(() => {
      this.db.ponerAjuste("bcv_estado", JSON.stringify(st));
      if (guardarTasa(this.db, tasa.fecha, tasa.valor, "bcv", null)) log(this.db, null, "tasa", `Tasa BCV ${tasaLegible(tasa.fecha, tasa.valor)}`);
    });
    return tasa;
  }

  tasa(c, extra) {
    const recientes = this.db.todos(
      "SELECT t.fecha, t.valor, t.fuente, t.momento, p.nombre AS persona FROM tasas t "
      + "LEFT JOIN personas p ON p.id = t.persona_id ORDER BY t.fecha DESC LIMIT 10");
    return json(c.https, 200, Object.assign({ hoy: tasaDe(this.db, hoy()), recientes, bcv: this.estadoBcv() }, extra || {}));
  }

  async tasaManual(c) {
    const data = await leerJson(c.req);
    const valor = aTasa(data.valor);
    const fecha = fechaValida(pyVerdad(data.fecha) ? data.fecha : hoy());
    this.db.tx(() => {
      guardarTasa(this.db, fecha, valor, "manual", c.yo);
      log(this.db, c.yo, "tasa", `Escribió la tasa ${tasaLegible(fecha, valor)}`);
    });
    return this.tasa(c);
  }

  async tasaBcv(c) {
    // La página del BCV no se pide más de una vez por minuto, aunque se toque el botón muchas veces
    if (this.esperaVentana("bcv:manual", 1, 60)) throw new Rechazo("Espera un minuto antes de buscar la tasa otra vez", 429);
    this.contarVentana("bcv:manual", 60);
    let tasa;
    try {
      tasa = await this.buscarBcv();
    } catch (e) {
      throw e instanceof Rechazo ? new Rechazo(e.mensaje, 502) : e;
    }
    return this.tasa(c, { buscada: tasa });
  }

  cierre(c) {
    const dia = fechaValida(qsUno(c.qs, "fecha") || hoy());
    let where = "c.fecha = ?";
    const args = [dia];
    const empresa = qsUno(c.qs, "empresa");
    if (empresa) {
      if (!/^[0-9]+$/.test(empresa)) throw new Rechazo("Empresa inválida");
      where += " AND c.empresa_id = ?";
      args.push(Number(empresa));
    }
    const movs = this.db.todos(
      "SELECT c.id, c.momento, c.monto, c.moneda, c.forma, c.nota, c.envio_id, "
      + "m.nombre AS empresa, p.nombre AS persona, e.guia, e.tipo, e.eliminado, "
      + "CASE WHEN e.tipo = 'salida' THEN e.rem_nombre || ' ' || e.rem_apellido "
      + "ELSE e.des_nombre || ' ' || e.des_apellido END AS cliente "
      + "FROM cobros c JOIN envios e ON e.id = c.envio_id JOIN empresas m ON m.id = c.empresa_id "
      + `LEFT JOIN personas p ON p.id = c.persona_id WHERE ${where} ORDER BY c.momento, c.id`, ...args);
    const totales = {};
    for (const r of movs) {
      const t = totales[r.moneda] || (totales[r.moneda] = { total: 0, formas: {} });
      t.total += r.monto;
      t.formas[r.forma] = (t.formas[r.forma] || 0) + r.monto;
    }
    let regWhere = "fecha = ? AND eliminado = 0", entWhere = "estado = 'entregado' AND estado_desde = ? AND eliminado = 0";
    const regArgs = [dia], entArgs = [dia];
    if (empresa) {
      regWhere += " AND empresa_id = ?";
      regArgs.push(Number(empresa));
      entWhere += " AND empresa_id = ?";
      entArgs.push(Number(empresa));
    }
    const registrados = this.db.uno(
      `SELECT COALESCE(SUM(tipo = 'salida'), 0) AS salidas, COALESCE(SUM(tipo = 'entrada'), 0) AS entradas FROM envios WHERE ${regWhere}`, ...regArgs);
    // Entregados ese día: los que pasaron a «Entregado» ese día (o se registraron ya entregados)
    const entregados = this.db.valor(`SELECT COUNT(*) AS n FROM envios WHERE ${entWhere}`, ...entArgs);
    const tasa = tasaDe(this.db, dia);
    const equivalente = tasa && Object.keys(totales).length
      ? equivalencia(tasa.valor, (totales.USD || {}).total || 0, (totales.Bs || {}).total || 0) : null;
    return json(c.https, 200, {
      fecha: dia, movimientos: movs, totales, registrados, entregados, tasa, equivalente, formas: FORMAS_PAGO,
    });
  }

  bitacora(c) {
    const where = ["1 = 1"], args = [];
    const persona = qsUno(c.qs, "persona");
    if (persona) {
      if (!/^[0-9]+$/.test(persona)) throw new Rechazo("Persona inválida");
      where.push("b.persona_id = ?");
      args.push(Number(persona));
    }
    const dia = qsUno(c.qs, "fecha");
    if (dia) {
      where.push("substr(b.momento, 1, 10) = ?");
      args.push(fechaValida(dia));
    }
    return json(c.https, 200, this.db.todos(
      "SELECT b.id, b.momento, b.persona, b.accion, b.detalle, b.envio_id, e.guia "
      + "FROM bitacora b LEFT JOIN envios e ON e.id = b.envio_id "
      + `WHERE ${where.join(" AND ")} ORDER BY b.id DESC LIMIT 400`, ...args));
  }

  /* La lista en CSV para Excel. Con «limite» viene en partes: la cabecera X-Siguiente dice desde dónde sigue. */
  exportar(c) {
    const { where, args } = filtro(this.db, c.qs);
    let w = where;
    const a = [...args];
    const despues = qsUno(c.qs, "despues");
    if (despues) {
      const [f, i] = paginaDe(despues);
      w += " AND (e.fecha > ? OR (e.fecha = ? AND e.id > ?))";
      a.push(f, f, i);
    }
    const limite = qsUno(c.qs, "limite") ? limiteDe(c.qs, 500) : 0;
    const filas = this.db.todos(
      `SELECT e.*, m.nombre AS empresa FROM envios e JOIN empresas m ON m.id = e.empresa_id WHERE ${w} ORDER BY e.fecha, e.id`
      + (limite ? ` LIMIT ${limite}` : ""), ...a);
    const lineas = despues ? [] : [CABECERA_CSV.join(";")];
    for (const r of filas) {
      const d = envioDict(r);
      lineas.push([
        seguro(r.empresa), d.fecha, d.tipo === "salida" ? "Sale" : "Llega",
        seguro(d.guia), ESTADO_TXT[d.estado], d.moneda, tiene(FORMAS_PAGO, d.forma_pago) ? FORMAS_PAGO[d.forma_pago] : "",
        seguro(d.rem_nombre), seguro(d.rem_apellido), seguro(d.rem_cedula), seguro(d.rem_cel),
        seguro(d.destino), d.cobro_destino ? "Sí" : "No", seguro(d.rem_paquete),
        centavosTxt(d.monto_total),
        seguro(d.des_nombre), seguro(d.des_apellido), seguro(d.des_cedula), seguro(d.des_cel),
        seguro(d.des_paquete), centavosTxt(d.monto_cancelado), centavosTxt(d.saldo), seguro(d.notas),
      ].map(csvCampo).join(";"));
    }
    const cuerpo = (despues ? "" : "﻿") + lineas.map((l) => l + "\r\n").join("");
    const extra = [["Content-Disposition", `attachment; filename="envios-${hoy()}.csv"`]];
    if (limite && filas.length === limite) {
      const u = filas[filas.length - 1];
      extra.push(["X-Siguiente", `${u.fecha}_${u.id}`]);
    }
    return respuesta(200, cuerpo, "text/csv; charset=utf-8", extra, null, c.https);
  }

  /* El respaldo de la nube lo arma la página: pide aquí cada tabla en partes y cada foto, y hace el zip.
     Sin «tabla»: cuántas filas tiene cada una (y queda en la bitácora que se sacó un respaldo). */
  respaldo(c) {
    const tabla = qsUno(c.qs, "tabla");
    if (!tabla) {
      const tablas = {};
      for (const t of TABLAS_RESPALDO.keys()) tablas[t] = this.db.valor(`SELECT COUNT(*) AS n FROM ${t}`);
      this.db.tx(() => log(this.db, c.yo, "respaldo", "Descargó un respaldo"));
      return json(c.https, 200, { version: VERSION, momento: ahoraDb(), oficina: this.db.ajuste("oficina", ""), tablas });
    }
    const sql = TABLAS_RESPALDO.get(tabla);
    if (!sql) throw new Rechazo("Tabla inválida");
    const desde = qsUno(c.qs, "desde") || "0";
    if (!/^[0-9]{1,15}$/.test(desde)) throw new Rechazo("Página inválida");
    const limite = limiteDe(c.qs, 250);
    const filas = this.db.todos(`${sql} WHERE rowid > ? ORDER BY rowid LIMIT ${limite}`, Number(desde));
    const siguiente = filas.length === limite ? filas[filas.length - 1]._fila : null;
    for (const f of filas) delete f._fila;
    return json(c.https, 200, { filas, siguiente });
  }

  async ajustes(c) {
    this.exigirAdmin(c.yo);
    const data = await leerJson(c.req);
    this.db.tx(() => {
      if (tiene(data, "oficina")) this.db.ponerAjuste("oficina", pyCorta(pyStrip(pyTexto(data.oficina)), 60));
      if (tiene(data, "dias_retirar")) {
        const n = pyInt(data.dias_retirar);
        if (n === null) throw new Rechazo("Escribe un número de días");
        if (!(n >= 1 && n <= 90)) throw new Rechazo("Escribe entre 1 y 90 días");
        this.db.ponerAjuste("dias_retirar", String(n));
      }
      log(this.db, c.yo, "ajustes", "Cambió los ajustes de la oficina");
    });
    return json(c.https, 200, { oficina: this.db.ajuste("oficina", ""), dias_retirar: diasRetirar(this.db) });
  }

  /* ---------------------------------------------------------- traer los datos de la PC
     La página lee el respaldo de la 1.4 (el zip con envios.db) y manda: primero las empresas, las personas y los
     ajustes («inicio»), después las filas por partes («filas»), cada foto («foto») y al final «fin». Se puede
     cortar y seguir con el mismo archivo; mientras no se termina, se puede deshacer todo («deshacer»).
     Los números de envío, de cobro, de foto y de la bitácora se conservan: los recibos y las etiquetas impresas
     dicen «N.º» de cada envío. Las personas llegan sin PIN (no se pueden traer: se le pone uno nuevo a cada una). */
  async importar(c) {
    this.exigirAdmin(c.yo);
    const paso = c.partes[1] || "";
    if (c.partes.length > 2) throw new Rechazo("No encontrado", 404);
    if (c.metodo === "GET" && paso === "") {
      const st = this.estadoImportacion(), enCurso = Boolean(st && !st.terminado);
      const envios = this.db.valor("SELECT COUNT(*) AS n FROM envios");
      return json(c.https, 200, {
        estado: st, envios, puede: envios === 0 || enCurso,
        fotos_listas: enCurso ? this.db.todos("SELECT id FROM fotos").map((r) => r.id) : [],
      });
    }
    if (c.metodo !== "POST") throw new Rechazo("No encontrado", 404);
    if (paso === "foto") return this.importarFoto(c);
    const data = await leerJson(c.req, MAX_IMPORTAR);
    if (paso === "inicio") return this.importarInicio(c, data);
    const st = this.estadoImportacion();
    if (!st || st.terminado || st.huella !== data.huella) {
      throw new Rechazo("No se están trayendo esos datos ahora. Elige el respaldo y empieza otra vez.", 409);
    }
    if (paso === "filas") return this.importarFilas(c, st, data);
    if (paso === "fin") return this.importarFin(c, st);
    if (paso === "deshacer") return this.importarDeshacer(c, st);
    throw new Rechazo("No encontrado", 404);
  }

  importarInicio(c, data) {
    const huella = typeof data.huella === "string" && /^[0-9a-f]{64}$/.test(data.huella) ? data.huella : null;
    if (!huella) throw new Rechazo("No se pudo leer bien el archivo. Elige el respaldo otra vez.");
    const st = this.estadoImportacion();
    if (st && !st.terminado) {
      if (st.huella === huella) return json(c.https, 200, { ok: true, reanuda: true, estado: st });
      throw new Rechazo("Ya se están trayendo los datos de otro respaldo. Termina o deshaz ese primero.", 409);
    }
    if (this.db.valor("SELECT COUNT(*) AS n FROM envios")) {
      throw new Rechazo("Este sistema ya tiene envíos. Los datos de la PC se traen solo a un sistema que todavía no tiene ninguno.", 409);
    }
    const empresas = Array.isArray(data.empresas) ? data.empresas : [];
    const personas = Array.isArray(data.personas) ? data.personas : [];
    if (empresas.length > 200 || personas.length > 1000) throw new Rechazo("El respaldo tiene demasiadas empresas o personas");
    const maxBit = esEntero(data.max_bitacora, 0, 1e12) ? data.max_bitacora : null;
    if (maxBit === null) throw new Rechazo("No se pudo leer bien el archivo. Elige el respaldo otra vez.");
    const emps = empresas.map((e) => {
      const nombre = e ? pyStrip(txtImp(e.nombre, 40)) : "";
      if (!e || !esEntero(e.id, 1, 1e12) || !nombre) throw new Rechazo("Una empresa del respaldo tiene datos que no se entienden");
      return { id: e.id, nombre, orden: esEntero(e.orden, -1e9, 1e9) ? e.orden : 0 };
    });
    const pers = personas.map((p) => {
      if (!p || !esEntero(p.id, 1, 1e12)) throw new Rechazo("Una persona del respaldo tiene datos que no se entienden");
      let nombre;
      try { nombre = nombreValido(p.nombre); } catch (e) { nombre = pyStrip(txtImp(p.nombre, 40)) || `Persona ${p.id}`; }
      return {
        id: p.id, nombre, rol: ROLES.includes(p.rol) ? p.rol : "empleado", activo: p.activo === 0 || p.activo === false ? 0 : 1,
        creado: txtImp(p.creado, 30) || ahoraDb(),
      };
    });
    const aj = data.ajustes && typeof data.ajustes === "object" ? data.ajustes : {};
    return this.db.tx(() => {
      this.db.correr("DELETE FROM importado");
      for (const e of emps) {
        const r = this.db.uno("SELECT id FROM empresas WHERE nombre = ? COLLATE NOCASE", e.nombre);
        const nuevo = r ? r.id : this.db.crear("INSERT INTO empresas (nombre, orden, creado) VALUES (?, ?, ?)", e.nombre, e.orden, ahoraDb());
        this.db.correr("INSERT OR REPLACE INTO importado (tabla, viejo, nuevo, creado) VALUES ('empresas', ?, ?, ?)", String(e.id), nuevo, r ? 0 : 1);
      }
      for (const p of pers) {
        const r = personaConNombre(this.db, p.nombre);
        const nuevo = r ? r.id : this.db.crear("INSERT INTO personas (nombre, pin, rol, activo, creado) VALUES (?, '', ?, ?, ?)", p.nombre, p.rol, p.activo, p.creado);
        this.db.correr("INSERT OR REPLACE INTO importado (tabla, viejo, nuevo, creado) VALUES ('personas', ?, ?, ?)", String(p.id), nuevo, r ? 0 : 1);
      }
      // La bitácora de la PC conserva sus números; lo que ya tenía la nube pasa a ir después
      if (maxBit > 0) {
        this.db.correr("UPDATE bitacora SET id = -id");
        this.db.correr("UPDATE bitacora SET id = -id + ?", maxBit);
      }
      const ofi = pyCorta(pyStrip(txtImp(aj.oficina, 200)), 60);
      if (ofi && !this.db.ajuste("oficina", "")) this.db.ponerAjuste("oficina", ofi);
      const dias = pyInt(aj.dias_retirar);
      if (dias !== null && dias >= 1 && dias <= 90) this.db.ponerAjuste("dias_retirar", String(dias));
      const nuevo = {
        huella, inicio: ahoraDb(), por: c.yo.nombre, max_bitacora: maxBit, terminado: false,
        envios: esEntero(data.envios, 0, 1e9) ? data.envios : null, fotos: esEntero(data.fotos, 0, 1e9) ? data.fotos : null,
      };
      this.db.ponerAjuste("importacion", JSON.stringify(nuevo));
      log(this.db, c.yo, "importar", "Empezó a traer los datos de la PC");
      return json(c.https, 200, { ok: true, estado: nuevo });
    });
  }

  mapas() {
    const m = { empresas: new Map(), personas: new Map() };
    for (const r of this.db.todos("SELECT tabla, viejo, nuevo FROM importado WHERE tabla IN ('empresas', 'personas')")) m[r.tabla].set(r.viejo, r.nuevo);
    return m;
  }

  importarFilas(c, st, data) {
    const tabla = data.tabla;
    if (!["envios", "cobros", "tasas", "bitacora"].includes(tabla)) throw new Rechazo("Tabla inválida");
    const filas = Array.isArray(data.filas) ? data.filas : null;
    if (!filas || filas.length > 200) throw new Rechazo("Se mandaron demasiadas filas juntas");
    const m = this.mapas();
    const persona = (v) => (v === null || v === undefined || !m.personas.has(String(v)) ? null : m.personas.get(String(v)));
    const existeEnvio = (id) => esEntero(id, 1, 1e12) && Boolean(this.db.uno("SELECT 1 AS x FROM envios WHERE id = ?", id));
    return this.db.tx(() => {
      let nuevas = 0;
      for (const f of filas) {
        const de = (que) => new Rechazo(`${que} del respaldo tiene un dato que no se entiende`);
        if (!f || typeof f !== "object") throw de("Una fila");
        let q;
        if (tabla === "envios") {
          const empresa = m.empresas.get(String(f.empresa_id));
          const fecha = fechaImp(f.fecha);
          const forma = f.forma_pago === undefined || f.forma_pago === null ? "" : f.forma_pago;
          if (!esEntero(f.id, 1, 1e12) || empresa === undefined || !TIPOS.includes(f.tipo) || !ESTADOS.includes(f.estado)
            || !MONEDAS.includes(f.moneda) || !fecha || typeof forma !== "string" || !tiene(FORMAS_PAGO, forma)
            || !esEntero(f.monto_total, 0, 1e12) || !esEntero(f.monto_cancelado, 0, 1e12)) throw de(`El envío N.º ${f.id}`);
          const fila = {
            id: f.id, empresa_id: empresa, tipo: f.tipo, fecha, estado: f.estado, moneda: f.moneda,
            cobro_destino: f.cobro_destino === 1 || f.cobro_destino === true ? 1 : 0,
            monto_total: f.monto_total, monto_cancelado: f.monto_cancelado,
            eliminado: f.eliminado === 1 || f.eliminado === true ? 1 : 0,
            creado: txtImp(f.creado, 30) || ahoraDb(), actualizado: txtImp(f.actualizado, 30) || ahoraDb(),
            forma_pago: forma,
            estado_desde: typeof f.estado_desde === "string" && f.estado_desde && f.estado_desde.length <= 10 ? f.estado_desde : fecha,
            avisado: txtImp(f.avisado, 30), creado_por: persona(f.creado_por), actualizado_por: persona(f.actualizado_por),
          };
          for (const [campo, max] of TEXT_FIELDS) fila[campo] = txtImp(f[campo], max);
          const cols = Object.keys(fila);
          q = this.db.todos(`INSERT INTO envios (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")}) ON CONFLICT(id) DO NOTHING RETURNING id`,
            ...cols.map((k) => fila[k]));
        } else if (tabla === "cobros") {
          const empresa = m.empresas.get(String(f.empresa_id));
          const fecha = fechaImp(f.fecha);
          const forma = f.forma === undefined || f.forma === null ? "" : String(f.forma);
          if (!esEntero(f.id, 1, 1e12) || !existeEnvio(f.envio_id) || empresa === undefined || !fecha
            || !esEntero(f.monto, -1e13, 1e13) || !MONEDAS.includes(f.moneda)) throw de(`El cobro N.º ${f.id}`);
          q = this.db.todos(
            "INSERT INTO cobros (id, envio_id, empresa_id, fecha, momento, monto, moneda, forma, persona_id, nota) "
            + "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING RETURNING id",
            f.id, f.envio_id, empresa, fecha, txtImp(f.momento, 30) || ahoraDb(), f.monto, f.moneda, pyCorta(forma, 20),
            persona(f.persona_id), txtImp(f.nota, 200));
        } else if (tabla === "tasas") {
          const fecha = fechaImp(f.fecha);
          if (!fecha || typeof f.valor !== "string" || !/^[0-9]{1,9}\.[0-9]{1,8}$/.test(f.valor) || !/[1-9]/.test(f.valor)
            || !["bcv", "manual"].includes(f.fuente)) throw de(`La tasa del ${f.fecha}`);
          // Si la nube ya tiene la tasa de ese día, se queda la de la nube
          q = this.db.todos(
            "INSERT INTO tasas (fecha, valor, fuente, persona_id, momento) VALUES (?, ?, ?, ?, ?) ON CONFLICT(fecha) DO NOTHING RETURNING fecha",
            fecha, f.valor, f.fuente, persona(f.persona_id), txtImp(f.momento, 30) || ahoraDb());
          if (q.length) this.db.correr("INSERT OR REPLACE INTO importado (tabla, viejo, nuevo, creado) VALUES ('tasas', ?, NULL, 1)", fecha);
        } else {
          if (!esEntero(f.id, 1, st.max_bitacora) || typeof f.accion !== "string" || !f.accion) throw de(`La línea ${f.id} de la bitácora`);
          q = this.db.todos(
            "INSERT INTO bitacora (id, momento, persona_id, persona, accion, envio_id, detalle) VALUES (?, ?, ?, ?, ?, ?, ?) "
            + "ON CONFLICT(id) DO NOTHING RETURNING id",
            f.id, txtImp(f.momento, 30) || ahoraDb(), persona(f.persona_id), txtImp(f.persona, 100), pyCorta(f.accion, 30),
            existeEnvio(f.envio_id) ? f.envio_id : null, txtImp(f.detalle, 600));
        }
        nuevas += q.length;
      }
      return json(c.https, 200, { ok: true, nuevas });
    });
  }

  async importarFoto(c) {
    const q = (k) => qsUno(c.qs, k);
    const vigente = () => {
      const st = this.estadoImportacion();
      if (!st || st.terminado || st.huella !== q("huella")) {
        throw new Rechazo("No se están trayendo esos datos ahora. Elige el respaldo y empieza otra vez.", 409);
      }
    };
    vigente();
    const id = /^[0-9]{1,12}$/.test(q("id")) ? Number(q("id")) : 0;
    if (!id) throw new Rechazo("Una foto del respaldo tiene un dato que no se entiende");
    if (this.db.uno("SELECT 1 AS x FROM fotos WHERE id = ?", id)) return json(c.https, 200, { ok: true, ya: true });
    const envio = /^[0-9]{1,12}$/.test(q("envio_id")) ? Number(q("envio_id")) : 0;
    const archivo = q("archivo"), am = /^([0-9]{1,12})\/[A-Za-z0-9._-]{1,100}\.jpg$/.exec(archivo);
    if (!envio || !this.db.uno("SELECT 1 AS x FROM envios WHERE id = ?", envio) || !CLASES_FOTO.includes(q("clase"))
      || !am || Number(am[1]) !== envio || archivo.includes("..") || !/^[A-Za-z0-9_-]{16,64}$/.test(q("clave"))
      || !["0", "1", ""].includes(q("descartada"))) throw new Rechazo(`La foto N.º ${id} del respaldo tiene un dato que no se entiende`);
    const m = this.mapas();
    const persona = m.personas.has(q("persona_id")) ? m.personas.get(q("persona_id")) : null;
    const r2 = this.fotosR2();
    const datos = await leerCuerpo(c.req, MAX_FOTO);
    if (!esImagen(datos)) throw new Rechazo(`La foto N.º ${id} del respaldo no es una foto JPG`);
    await r2.put("fotos/" + archivo, datos, { httpMetadata: { contentType: "image/jpeg" } });
    this.db.tx(() => {
      vigente();
      if (this.db.uno("SELECT 1 AS x FROM fotos WHERE id = ?", id)) return;
      this.db.correr(
        "INSERT INTO fotos (id, envio_id, clase, archivo, bytes, clave, persona_id, subida, descartada) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        id, envio, q("clase"), archivo, datos.length, q("clave"), persona, pyCorta(q("subida"), 30) || ahoraDb(), q("descartada") === "1" ? 1 : 0);
    });
    return json(c.https, 200, { ok: true });
  }

  importarFin(c, st) {
    return this.db.tx(() => {
      const traidos = {
        envios: this.db.valor("SELECT COUNT(*) AS n FROM envios"),
        fotos: this.db.valor("SELECT COUNT(*) AS n FROM fotos"),
        cobros: this.db.valor("SELECT COUNT(*) AS n FROM cobros"),
        bitacora: this.db.valor("SELECT COUNT(*) AS n FROM bitacora WHERE id <= ?", st.max_bitacora),
      };
      const fin = Object.assign({}, st, { terminado: true, fin: ahoraDb(), traidos });
      this.db.ponerAjuste("importacion", JSON.stringify(fin));
      this.db.correr("DELETE FROM importado");
      log(this.db, c.yo, "importar", `Terminó de traer los datos de la PC: ${traidos.envios} envíos y ${traidos.fotos} fotos`);
      return json(c.https, 200, { ok: true, estado: fin });
    });
  }

  async importarDeshacer(c, st) {
    // Antes de empezar la nube no tenía envíos: todos los envíos, cobros y fotos que hay ahora vinieron de la PC
    const llaves = this.db.todos("SELECT archivo FROM fotos").map((r) => "fotos/" + r.archivo);
    this.db.tx(() => {
      this.db.correr("DELETE FROM bitacora WHERE id <= ?", st.max_bitacora);
      this.db.correr("DELETE FROM bitacora WHERE envio_id IS NOT NULL");
      this.db.correr("DELETE FROM fotos");
      this.db.correr("DELETE FROM cobros");
      this.db.correr("DELETE FROM envios");
      this.db.correr("DELETE FROM tasas WHERE fecha IN (SELECT viejo FROM importado WHERE tabla = 'tasas')");
      for (const r of this.db.todos("SELECT nuevo FROM importado WHERE tabla = 'personas' AND creado = 1")) {
        this.db.correr(
          "DELETE FROM personas WHERE id = ? AND NOT EXISTS (SELECT 1 FROM bitacora WHERE persona_id = ?) "
          + "AND NOT EXISTS (SELECT 1 FROM sesiones WHERE persona_id = ?) AND NOT EXISTS (SELECT 1 FROM equipos WHERE por = ?) "
          + "AND NOT EXISTS (SELECT 1 FROM invitaciones WHERE por = ?) AND NOT EXISTS (SELECT 1 FROM tasas WHERE persona_id = ?)",
          r.nuevo, r.nuevo, r.nuevo, r.nuevo, r.nuevo, r.nuevo);
      }
      for (const r of this.db.todos("SELECT nuevo FROM importado WHERE tabla = 'empresas' AND creado = 1")) {
        this.db.correr("DELETE FROM empresas WHERE id = ? AND NOT EXISTS (SELECT 1 FROM envios WHERE empresa_id = ?)", r.nuevo, r.nuevo);
      }
      this.db.correr("DELETE FROM importado");
      this.db.correr("DELETE FROM ajustes WHERE clave = 'importacion'");
      log(this.db, c.yo, "importar", "Deshizo lo que se había traído de la PC");
    });
    const r2 = this.env.FOTOS;
    if (r2) for (let i = 0; i < llaves.length; i += 1000) await r2.delete(llaves.slice(i, i + 1000)).catch(() => {});
    return json(c.https, 200, { ok: true });
  }
}
