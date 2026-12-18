/* Control de envíos · la nube (Cloudflare): la base de datos, la hora de Venezuela y los números exactos.

   La base es SQLite dentro de un Durable Object: un solo lugar atiende a todos, de uno en uno, así que dos personas
   guardando a la vez nunca se pisan, y cada cambio es «todo o nada» (transactionSync). Las tablas son las mismas de la
   versión de la PC (server.py), más las de los equipos autorizados. Los montos van en centavos (enteros). */

/* El mensaje de un Rechazo se le muestra tal cual a la persona (como BadRequest en server.py). */
export class Rechazo extends Error {
  constructor(mensaje, status) { super(mensaje); this.mensaje = mensaje; this.status = status || 400; }
}

/* ------------------------------------------------------------ el esquema
   Igual que SCHEMA de server.py. Las horas por defecto son las de Venezuela (UTC−4); el programa las pone siempre él. */
const AHORA = "(datetime('now','-4 hours'))";
export const ESQUEMA = [
  `CREATE TABLE IF NOT EXISTS empresas (
     id INTEGER PRIMARY KEY, nombre TEXT NOT NULL UNIQUE COLLATE NOCASE, orden INTEGER NOT NULL DEFAULT 0,
     creado TEXT NOT NULL DEFAULT ${AHORA})`,
  `CREATE TABLE IF NOT EXISTS personas (
     id INTEGER PRIMARY KEY, nombre TEXT NOT NULL UNIQUE COLLATE NOCASE, pin TEXT NOT NULL DEFAULT '',
     rol TEXT NOT NULL DEFAULT 'empleado' CHECK (rol IN ('admin','empleado')),
     activo INTEGER NOT NULL DEFAULT 1 CHECK (activo IN (0,1)), creado TEXT NOT NULL DEFAULT ${AHORA})`,
  `CREATE TABLE IF NOT EXISTS envios (
     id INTEGER PRIMARY KEY, empresa_id INTEGER NOT NULL REFERENCES empresas(id),
     tipo TEXT NOT NULL CHECK (tipo IN ('salida','entrada')), fecha TEXT NOT NULL, guia TEXT NOT NULL DEFAULT '',
     estado TEXT NOT NULL DEFAULT 'pendiente' CHECK (estado IN ('pendiente','enviado','en_oficina','entregado','devuelto')),
     moneda TEXT NOT NULL DEFAULT 'USD' CHECK (moneda IN ('USD','Bs')),
     rem_nombre TEXT NOT NULL DEFAULT '', rem_apellido TEXT NOT NULL DEFAULT '', rem_cedula TEXT NOT NULL DEFAULT '',
     rem_cel TEXT NOT NULL DEFAULT '', destino TEXT NOT NULL DEFAULT '',
     cobro_destino INTEGER NOT NULL DEFAULT 0 CHECK (cobro_destino IN (0,1)), rem_paquete TEXT NOT NULL DEFAULT '',
     monto_total INTEGER NOT NULL DEFAULT 0,
     des_nombre TEXT NOT NULL DEFAULT '', des_apellido TEXT NOT NULL DEFAULT '', des_cedula TEXT NOT NULL DEFAULT '',
     des_cel TEXT NOT NULL DEFAULT '', des_paquete TEXT NOT NULL DEFAULT '', monto_cancelado INTEGER NOT NULL DEFAULT 0,
     notas TEXT NOT NULL DEFAULT '', eliminado INTEGER NOT NULL DEFAULT 0,
     creado TEXT NOT NULL DEFAULT ${AHORA}, actualizado TEXT NOT NULL DEFAULT ${AHORA},
     forma_pago TEXT NOT NULL DEFAULT '', estado_desde TEXT NOT NULL DEFAULT '', avisado TEXT NOT NULL DEFAULT '',
     creado_por INTEGER REFERENCES personas(id), actualizado_por INTEGER REFERENCES personas(id))`,
  `CREATE INDEX IF NOT EXISTS envios_empresa_fecha ON envios (empresa_id, fecha)`,
  `CREATE INDEX IF NOT EXISTS envios_rem_cedula ON envios (rem_cedula)`,
  `CREATE INDEX IF NOT EXISTS envios_des_cedula ON envios (des_cedula)`,
  `CREATE TABLE IF NOT EXISTS ajustes (clave TEXT PRIMARY KEY, valor TEXT NOT NULL)`,
  /* equipo_id: el equipo desde donde se entró. Si a ese equipo se le quita el permiso, la sesión se acaba. */
  `CREATE TABLE IF NOT EXISTS sesiones (
     token_hash TEXT PRIMARY KEY, expira TEXT NOT NULL, persona_id INTEGER REFERENCES personas(id),
     equipo_id INTEGER REFERENCES equipos(id))`,
  `CREATE TABLE IF NOT EXISTS bitacora (
     id INTEGER PRIMARY KEY, momento TEXT NOT NULL DEFAULT ${AHORA}, persona_id INTEGER REFERENCES personas(id),
     persona TEXT NOT NULL DEFAULT '', accion TEXT NOT NULL, envio_id INTEGER REFERENCES envios(id),
     detalle TEXT NOT NULL DEFAULT '')`,
  `CREATE INDEX IF NOT EXISTS bitacora_envio ON bitacora (envio_id)`,
  `CREATE INDEX IF NOT EXISTS bitacora_momento ON bitacora (momento)`,
  /* Lo que entra a la caja. Un cambio de monto deja otra fila (negativa si baja): el cierre de un día no cambia después. */
  `CREATE TABLE IF NOT EXISTS cobros (
     id INTEGER PRIMARY KEY, envio_id INTEGER NOT NULL REFERENCES envios(id),
     empresa_id INTEGER NOT NULL REFERENCES empresas(id), fecha TEXT NOT NULL, momento TEXT NOT NULL DEFAULT ${AHORA},
     monto INTEGER NOT NULL, moneda TEXT NOT NULL CHECK (moneda IN ('USD','Bs')), forma TEXT NOT NULL DEFAULT '',
     persona_id INTEGER REFERENCES personas(id), nota TEXT NOT NULL DEFAULT '')`,
  `CREATE INDEX IF NOT EXISTS cobros_fecha ON cobros (fecha)`,
  `CREATE TABLE IF NOT EXISTS tasas (
     fecha TEXT PRIMARY KEY, valor TEXT NOT NULL, fuente TEXT NOT NULL CHECK (fuente IN ('bcv','manual')),
     persona_id INTEGER REFERENCES personas(id), momento TEXT NOT NULL DEFAULT ${AHORA})`,
  /* archivo: «<envío>/<nombre>.jpg», como en la PC. En la nube la foto está en el depósito R2 con la llave «fotos/<archivo>». */
  `CREATE TABLE IF NOT EXISTS fotos (
     id INTEGER PRIMARY KEY, envio_id INTEGER NOT NULL REFERENCES envios(id),
     clase TEXT NOT NULL CHECK (clase IN ('paquete','guia','otra')), archivo TEXT NOT NULL, bytes INTEGER NOT NULL,
     clave TEXT NOT NULL UNIQUE, persona_id INTEGER REFERENCES personas(id), subida TEXT NOT NULL DEFAULT ${AHORA},
     descartada INTEGER NOT NULL DEFAULT 0 CHECK (descartada IN (0,1)))`,
  `CREATE INDEX IF NOT EXISTS fotos_envio ON fotos (envio_id)`,

  /* ---- solo en la nube ---- */
  /* Los equipos (teléfonos y computadoras) que pueden abrir el sistema. huella: SHA-256 de la llave que guarda el
     navegador en una cookie; la llave en sí no se guarda. */
  `CREATE TABLE IF NOT EXISTS equipos (
     id INTEGER PRIMARY KEY, huella TEXT NOT NULL UNIQUE, nombre TEXT NOT NULL, creado TEXT NOT NULL,
     por INTEGER REFERENCES personas(id), ultimo TEXT NOT NULL DEFAULT '',
     activo INTEGER NOT NULL DEFAULT 1 CHECK (activo IN (0,1)), quitado TEXT NOT NULL DEFAULT '')`,
  /* Los códigos para autorizar un equipo: de un solo uso y por poco tiempo. huella: SHA-256 del código. */
  `CREATE TABLE IF NOT EXISTS invitaciones (
     huella TEXT PRIMARY KEY, nombre TEXT NOT NULL, por INTEGER REFERENCES personas(id), vence INTEGER NOT NULL)`,
  /* Lo que vale un rato: los intentos fallidos. vence en milisegundos. */
  `CREATE TABLE IF NOT EXISTS cache (clave TEXT PRIMARY KEY, valor TEXT NOT NULL, vence INTEGER NOT NULL)`,
  /* La «pimienta» de los PIN: se crea sola la primera vez. Ningún pedido la devuelve y ningún respaldo la lleva. */
  `CREATE TABLE IF NOT EXISTS secretos (clave TEXT PRIMARY KEY, valor TEXT NOT NULL)`,
  /* Al traer los datos de la PC: qué persona o empresa de la PC es cuál de aquí, y qué se creó al traerlos. */
  `CREATE TABLE IF NOT EXISTS importado (
     tabla TEXT NOT NULL, viejo TEXT NOT NULL, nuevo INTEGER, creado INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (tabla, viejo))`,
];
export const EMPRESAS_BASE = ["Zoom", "Tealca", "Next Cargo"];

/* ------------------------------------------------------------ la base
   `almacen` es el de un Durable Object (ctx.storage) o, en las pruebas, uno igual hecho con el SQLite de Node. */
export class Base {
  constructor(almacen) { this.almacen = almacen; }
  todos(q, ...p) { return this.almacen.sql.exec(q, ...p).toArray(); }
  uno(q, ...p) { const r = this.todos(q, ...p); return r.length ? r[0] : null; }
  valor(q, ...p) { const r = this.uno(q, ...p); return r ? r[Object.keys(r)[0]] : null; }
  correr(q, ...p) { this.todos(q, ...p); }
  crear(q, ...p) { return this.uno(q + " RETURNING id", ...p).id; }
  /* Todo o nada: si la función lanza un error, no queda nada de lo que hizo. La función no puede esperar (await). */
  tx(fn) { return this.almacen.transactionSync(fn); }

  ajuste(clave, defecto) { const r = this.uno("SELECT valor FROM ajustes WHERE clave = ?", clave); return r ? r.valor : defecto; }
  ponerAjuste(clave, valor) {
    this.correr("INSERT INTO ajustes (clave, valor) VALUES (?, ?) ON CONFLICT(clave) DO UPDATE SET valor = excluded.valor", clave, valor);
  }

  cache(clave) { const r = this.uno("SELECT valor FROM cache WHERE clave = ? AND vence > ?", clave, reloj.ahora()); return r ? JSON.parse(r.valor) : null; }
  ponerCache(clave, valor, segundos) {
    this.correr("INSERT INTO cache (clave, valor, vence) VALUES (?, ?, ?) ON CONFLICT(clave) DO UPDATE SET valor = excluded.valor, vence = excluded.vence",
      clave, JSON.stringify(valor), reloj.ahora() + segundos * 1000);
  }
  quitarCache(clave) { this.correr("DELETE FROM cache WHERE clave = ?", clave); }

  /* Deja la base lista. Se puede correr todas las veces: crea lo que falte y no toca lo que ya está. */
  preparar() {
    this.tx(() => {
      for (const q of ESQUEMA) this.correr(q);
      if (!this.uno("SELECT 1 AS x FROM empresas LIMIT 1")) {
        EMPRESAS_BASE.forEach((n, i) => this.correr("INSERT INTO empresas (nombre, orden, creado) VALUES (?, ?, ?)", n, i, ahoraDb()));
      }
      if (!this.uno("SELECT 1 AS x FROM secretos WHERE clave = 'pimienta'")) this.correr("INSERT INTO secretos (clave, valor) VALUES ('pimienta', ?)", azarHex(32));
      this.correr("DELETE FROM sesiones WHERE expira < ?", ahoraIso());
      this.correr("DELETE FROM invitaciones WHERE vence < ?", reloj.ahora());
      this.correr("DELETE FROM cache WHERE vence < ?", reloj.ahora());
    });
  }
  pimienta() { return this.valor("SELECT valor FROM secretos WHERE clave = 'pimienta'"); }
}

/* ------------------------------------------------------------ la hora de Venezuela (UTC−4 todo el año)
   La versión de la PC usa la hora de la PC; aquí, la de Venezuela, sea donde sea que esté el servidor. */
export const reloj = { ahora: () => Date.now() };   // las pruebas lo mueven
const VENEZUELA = 4 * 3600e3;
const ve = () => new Date(reloj.ahora() - VENEZUELA).toISOString();
export const hoy = () => ve().slice(0, 10);
export const ahoraDb = () => ve().slice(0, 19).replace("T", " ");   // como datetime('now','localtime') de SQLite
export const ahoraIso = () => ve().slice(0, 19);                     // como datetime.now().isoformat(timespec="seconds")
export const masDias = (fecha, n) => new Date(Date.parse(fecha + "T00:00:00Z") + n * 86400e3).toISOString().slice(0, 10);
export const sello = () => ve().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");   // 20261217-141530, para nombres de archivo
/* Un instante cualquiera (milisegundos), con la hora de Venezuela: «2027-01-16T14:15:30». */
export const veIso = (ms) => new Date(ms - VENEZUELA).toISOString().slice(0, 19);

/* ------------------------------------------------------------ lo que Python hace a su manera
   Las reglas tienen que dar lo mismo que server.py. Estas piezas imitan a Python donde JavaScript es distinto. */

/* Los espacios que quita str.strip() y por los que corta str.split() de Python (str.isspace). */
const ESPACIO = "\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const BORDES = new RegExp(`^[${ESPACIO}]+|[${ESPACIO}]+$`, "g");
const TRAMOS = new RegExp(`[${ESPACIO}]+`);
export const pyStrip = (s) => s.replace(BORDES, "");
export const pySplit = (s) => pyStrip(s).split(TRAMOS).filter(Boolean);
/* len() y s[:n] de Python cuentan letras (puntos de código), no mitades UTF-16 como JavaScript. */
export const pyLen = (s) => { let n = 0; for (const _ of s) n++; return n; };
export const pyCorta = (s, n) => (s.length <= n ? s : Array.from(s).slice(0, n).join(""));
/* ¿Python lo tomaría como verdadero? (para «x or valor_por_defecto») */
export function pyVerdad(v) {
  if (v === null || v === undefined || v === false || v === 0 || v === "") return false;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "object") return Object.keys(v).length > 0;
  return true;
}
/* int(v) de Python para lo que puede venir en un JSON. Devuelve null donde Python daría TypeError o ValueError. */
export function pyInt(v) {
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number") return Number.isFinite(v) ? Math.trunc(v) : null;
  if (typeof v !== "string") return null;
  const t = pyStrip(v);
  if (!/^[+-]?\d+(_\d+)*$/.test(t)) return null;
  const n = Number(t.replace(/_/g, ""));
  return Number.isSafeInteger(n) ? n : null;
}
/* str(v) de Python para un número que vino en un JSON (entero o con decimales). Lo que Python escribiría con
   exponente (1e-05, 1e+16) sale con exponente: así las mismas reglas lo rechazan igual. */
export function pyNum(n) {
  if (!Number.isFinite(n)) return n > 0 ? "inf" : n < 0 ? "-inf" : "nan";
  const a = Math.abs(n);
  if (n !== 0 && (a < 1e-4 || a >= 1e16)) return n.toExponential();
  return String(n);
}
/* str(v or "") de Python, para los textos. */
export function pyTexto(v) {
  if (!pyVerdad(v)) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number") return pyNum(v);
  if (v === true) return "True";
  return JSON.stringify(v);   // listas y objetos: Python escribiría otra cosa, pero igual no pasan las reglas
}

/* ------------------------------------------------------------ montos y tasa (to_cents y to_tasa de server.py) */
export function aCentavos(valor) {
  if (valor === null || valor === undefined || valor === "") return 0;
  let s;
  if (typeof valor === "boolean") throw new Rechazo("Monto inválido");
  if (typeof valor === "number") s = pyNum(valor);
  else if (typeof valor === "string") {
    s = pyStrip(valor).replace(/ /g, "").replace(/\$/g, "");
    if (s.toLowerCase().startsWith("bs")) s = s.slice(2);
    // Acepta 1.234,56 / 1,234.56 / 1234,56 / 1234.56
    if (s.includes(",") && s.includes(".")) {
      s = s.lastIndexOf(",") > s.lastIndexOf(".") ? s.replace(/\./g, "").replace(/,/g, ".") : s.replace(/,/g, "");
    } else if (s.includes(",")) s = s.replace(/,/g, ".");
  } else throw new Rechazo("Monto inválido");
  const m = /^([0-9]{1,13})(?:\.([0-9]{1,2}))?$/.exec(s);
  if (pyLen(s) > 16 || !m) throw new Rechazo("Monto inválido");
  const entero = BigInt(m[1]), centavos = entero * 100n + BigInt((m[2] || "").padEnd(2, "0"));
  if (centavos > 1000000000000n) throw new Rechazo("Monto demasiado grande");
  return Number(centavos);
}

/* Bolívares por dólar, hasta 4 decimales: «886.2271». Acepta 886,2271 o 886.2271. */
export function aTasa(valor) {
  let s = pyStrip(pyTexto(valor)).replace(/ /g, "");
  const comas = (s.match(/,/g) || []).length;
  if (comas === 1 && s.includes(".") && s.lastIndexOf(",") > s.lastIndexOf(".")) s = s.replace(/\./g, "").replace(",", ".");
  else s = s.replace(/,/g, ".");
  const m = /^([0-9]{1,9})(?:\.([0-9]{1,8}))?$/.exec(s);
  if (pyLen(s) > 20 || !m) throw new Rechazo("Escribe la tasa así: 886,2271");
  const d = redondear(BigInt(m[1] + (m[2] || "")), (m[2] || "").length, 4, "arriba");
  if (d <= 0n) throw new Rechazo("La tasa tiene que ser mayor que cero");
  return decimalTxt(d, 4);
}

/* Un entero con `de` decimales, llevado a `a` decimales. «arriba»: los .5 se alejan del cero (ROUND_HALF_UP);
   «par»: los .5 van al par (ROUND_HALF_EVEN). */
export function redondear(mant, de, a, modo) {
  if (de <= a) return mant * 10n ** BigInt(a - de);
  const div = 10n ** BigInt(de - a), neg = mant < 0n, abs = neg ? -mant : mant;
  let q = abs / div;
  const doble = (abs % div) * 2n;
  if (doble > div || (doble === div && (modo === "arriba" || q % 2n === 1n))) q += 1n;
  return neg ? -q : q;
}
/* 8862271n con 4 decimales → «886.2271» (como str() de un Decimal). */
export function decimalTxt(n, dec) {
  const neg = n < 0n, t = (neg ? -n : n).toString().padStart(dec + 1, "0");
  return (neg ? "-" : "") + t.slice(0, t.length - dec) + (dec ? "." + t.slice(t.length - dec) : "");
}
/* «886.2271» → 8862271n (diezmilésimas). */
export const tasaDiezmil = (t) => { const [e, d = ""] = String(t).split("."); return BigInt(e) * 10000n + BigInt(d.padEnd(4, "0").slice(0, 4)); };
/* Centavos → «25,50» (f"{c / 100:.2f}" con coma). */
export function centavosTxt(c) {
  const neg = c < 0, t = String(Math.abs(c)).padStart(3, "0");
  return (neg ? "-" : "") + t.slice(0, -2) + "," + t.slice(-2);
}

/* ------------------------------------------------------------ fechas que manda la página (clean_date de server.py)
   Exactamente 10 caracteres y una fecha que exista. Como date.fromisoformat de Python 3.11 o más nuevo, también
   acepta la forma por semanas («2026-W51-4»). */
export function fechaValida(valor, campo) {
  campo = campo || "fecha";
  const mal = () => new Rechazo(`Fecha inválida (${campo})`);
  if (typeof valor !== "string" || valor.length !== 10) throw mal();
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(valor);
  if (m) {
    const a = +m[1], f = new Date(Date.UTC(2000, +m[2] - 1, +m[3]));
    f.setUTCFullYear(a);
    if (a < 1 || f.getUTCFullYear() !== a || f.getUTCMonth() !== +m[2] - 1 || f.getUTCDate() !== +m[3]) throw mal();
    return valor;
  }
  m = /^(\d{4})-W(\d{2})-(\d)$/.exec(valor);
  if (m) {
    const a = +m[1], sem = +m[2], dia = +m[3];
    if (a < 1 || sem < 1 || dia < 1 || dia > 7) throw mal();
    const ene4 = new Date(Date.UTC(2000, 0, 4)); ene4.setUTCFullYear(a);
    const lunes1 = ene4.getTime() - ((ene4.getUTCDay() + 6) % 7) * 86400e3;
    const finAno = new Date(Date.UTC(2000, 11, 28)); finAno.setUTCFullYear(a);   // el 28 de diciembre siempre cae en la última semana
    const semanas = Math.floor((finAno.getTime() - lunes1) / (7 * 86400e3)) + 1;
    if (sem > semanas) throw mal();
    const f = new Date(lunes1 + ((sem - 1) * 7 + dia - 1) * 86400e3), y = f.getUTCFullYear();
    if (y < 1 || y > 9999) throw mal();
    return String(y).padStart(4, "0") + "-" + String(f.getUTCMonth() + 1).padStart(2, "0") + "-" + String(f.getUTCDate()).padStart(2, "0");
  }
  throw mal();
}

/* ------------------------------------------------------------ nombres de personas (valid_nombre y clave_nombre) */
/* Para comparar nombres sin importar mayúsculas ni cómo se escribió la tilde. casefold() de Python no existe en
   JavaScript: pasar a mayúsculas y luego a minúsculas da lo mismo para todas las letras de un nombre (ß → ss, ς → σ). */
export const claveNombre = (n) => n.normalize("NFKC").toUpperCase().toLowerCase().normalize("NFKC");
const INVISIBLE = /\p{C}/u;
export function nombreValido(nombre) {
  const t = pySplit(typeof nombre === "string" ? nombre : pyTexto(nombre)).join(" ").normalize("NFC");
  if (pyLen(t) < 2 || pyLen(t) > 40) throw new Rechazo("Escribe un nombre de 2 a 40 letras");
  const clave = claveNombre(t);
  if (INVISIBLE.test(t) || claveNombre(clave) !== clave) throw new Rechazo("El nombre tiene caracteres que no se pueden usar");
  return t;
}

/* ------------------------------------------------------------ al azar */
export const azarHex = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, "0")).join("");
export function azarB64url(n) {
  const b = crypto.getRandomValues(new Uint8Array(n));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
/* n dígitos, todos con la misma probabilidad. */
export function azarDigitos(n) {
  let s = "";
  while (s.length < n) {
    for (const b of crypto.getRandomValues(new Uint8Array(n))) if (b < 250 && s.length < n) s += String(b % 10);
  }
  return s;
}
