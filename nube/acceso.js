/* Control de envíos · la nube: el PIN, las llaves de sesión y de equipo, y las cookies.

   - El PIN no se guarda. Se guarda el resultado de HMAC-SHA256 con la «pimienta» (un secreto aparte, en la tabla
     secretos, que ningún pedido devuelve ni ningún respaldo lleva) y después 20.000 vueltas de PBKDF2-SHA256 con una
     sal al azar. Un PIN de 4 números se adivina rápido con la base y la pimienta juntas; con la base sola, no.
     Son menos vueltas que en la PC (240.000) porque el plan gratis de Cloudflare da unos 10 ms de cálculo por pedido:
     lo que protege aquí es la pimienta, y que solo un equipo autorizado puede probar un PIN.
   - De la sesión y del equipo solo se guarda la huella (SHA-256) de su llave. La llave la tiene nada más el navegador,
     en una cookie que las páginas no pueden leer (HttpOnly) y que no viaja en pedidos de otros sitios (SameSite=Strict). */
import { pyLen, Rechazo } from "./base.js";

export const VUELTAS = 20000;
const enc = new TextEncoder();
const hex = (b) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");
const deHex = (t) => new Uint8Array(t.match(/../g).map((h) => parseInt(h, 16)));

export async function sha256(texto) { return hex(await crypto.subtle.digest("SHA-256", enc.encode(texto))); }

/* Comparar sin dar pistas por el tiempo que tarda. */
export function igual(a, b) {
  a = String(a); b = String(b);
  if (a.length !== b.length) return false;
  let x = 0;
  for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
}

async function estirar(pin, sal, pimienta, vueltas) {
  const llaveH = await crypto.subtle.importKey("raw", enc.encode(pimienta), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const material = await crypto.subtle.sign("HMAC", llaveH, enc.encode(pin));
  const llave = await crypto.subtle.importKey("raw", material, "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: sal, iterations: vueltas }, llave, 256));
}
/* Lo que se guarda en personas.pin. */
export async function cifrarPin(pin, pimienta) {
  const sal = crypto.getRandomValues(new Uint8Array(16));
  return ["pimienta-pbkdf2", VUELTAS, hex(sal), await estirar(pin, sal, pimienta, VUELTAS)].join("$");
}
/* ¿Es ese el PIN? Si no hay con qué comparar (persona sin PIN) se hace el mismo trabajo: así no se nota por el tiempo. */
export async function comprobarPin(pin, guardado, pimienta) {
  const p = String(guardado || "").split("$");
  const bueno = p.length === 4 && p[0] === "pimienta-pbkdf2" && /^\d{4,7}$/.test(p[1]) && +p[1] <= 1000000
    && /^[0-9a-f]{32}$/.test(p[2]) && /^[0-9a-f]{64}$/.test(p[3]);
  const sale = await estirar(typeof pin === "string" ? pin : "", bueno ? deHex(p[2]) : new Uint8Array(16), pimienta, bueno ? +p[1] : VUELTAS);
  return bueno && igual(sale, p[3]);
}
/* valid_pin de server.py: entre 4 y 32 caracteres. */
export function pinValido(pin) {
  if (typeof pin !== "string" || pyLen(pin) < 4 || pyLen(pin) > 32) throw new Rechazo("El PIN debe tener entre 4 y 32 caracteres");
  return pin;
}

/* ------------------------------------------------------------ cookies */
/* La primera cookie con ese nombre y algo adentro (como cookie_token de server.py). */
export function leerCookie(req, nombre) {
  for (const parte of (req.headers.get("Cookie") || "").split(";")) {
    const t = parte.trim(), i = t.indexOf("=");
    if (i > 0 && t.slice(0, i) === nombre && t.length > i + 1) return t.slice(i + 1, i + 201);
  }
  return null;
}
/* Por https el nombre lleva __Host-: el navegador la acepta solo con Secure, Path=/ y sin dominio, así ningún otro
   sitio la puede poner ni pisar. En esta misma computadora (http://127.0.0.1, para probar) va sin prefijo. */
export const nombreCookie = (base, https) => (https ? "__Host-" : "") + base;
export function galleta(base, valor, segundos, https) {
  return `${nombreCookie(base, https)}=${valor}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${segundos}${https ? "; Secure" : ""}`;
}
