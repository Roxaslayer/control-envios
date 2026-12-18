/* Control de envíos · arma en nube/publico la página que entrega Cloudflare: los mismos archivos de static/ (la página
   de la versión de la PC, sin cambiarle nada) más las cabeceras de seguridad (_headers).
   Se corre antes de publicar y antes de probar (lo hace «node nube/prueba.js»):   node nube/armar.js */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const AQUI = path.dirname(fileURLToPath(import.meta.url));
const STATIC = path.join(AQUI, "..", "static"), PUB = path.join(AQUI, "publico");

if (!fs.existsSync(path.join(STATIC, "index.html"))) throw new Error("No está static/index.html");
fs.rmSync(PUB, { recursive: true, force: true });
fs.cpSync(STATIC, PUB, { recursive: true, filter: (f) => !/(^|[\\/])(\.DS_Store|__pycache__|Thumbs\.db|\.[^\\/]*)$/.test(path.relative(STATIC, f) || "x") });

/* Las mismas cabeceras que pone server.py en la PC. Cloudflare las lee de este archivo. Con esta política el navegador
   solo ejecuta los scripts del sistema: un texto malicioso escrito en un envío no puede ejecutarse.
   «no-cache»: el navegador pregunta siempre si hay algo nuevo, así una versión nueva les llega a todos enseguida. */
const CSP = "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; "
  + "connect-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; "
  + "form-action 'self'; object-src 'none'";
fs.writeFileSync(path.join(PUB, "_headers"), [
  "/*",
  "  Content-Security-Policy: " + CSP,
  "  X-Frame-Options: DENY",
  "  X-Content-Type-Options: nosniff",
  "  Referrer-Policy: no-referrer",
  "  Cross-Origin-Opener-Policy: same-origin",
  "  Permissions-Policy: geolocation=(), microphone=(), camera=(), payment=()",
  "  Strict-Transport-Security: max-age=31536000",
  "  Cache-Control: no-cache",
  "",
].join("\n"));

let n = 0;
(function contar(d) {
  for (const f of fs.readdirSync(d, { withFileTypes: true })) f.isDirectory() ? contar(path.join(d, f.name)) : n++;
})(PUB);
console.log("Página armada en nube/publico: " + n + " archivos.");
