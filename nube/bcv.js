/* Control de envíos · la nube: la tasa del dólar del BCV.

   Lee la misma página que la versión de la PC (https://www.bcv.org.ve/) con las mismas dos búsquedas: el dólar con sus
   decimales y la «Fecha Valor» en que rige. Si la página cambia o no contesta, la oficina escribe la tasa a mano. */
import { Rechazo, redondear, decimalTxt, fechaValida } from "./base.js";
import { VERSION } from "./reglas.js";

export const BCV_URL = "https://www.bcv.org.ve/";
const MAX_PAGINA = 3000000;

/* De la página del BCV: {valor: "886.2271", fecha: "AAAA-MM-DD"} o null (leer_tasa_bcv de server.py). */
export function leerTasaBcv(html) {
  const texto = String(html || "").slice(0, MAX_PAGINA);
  const m = /id="dolar"[\s\S]{0,2000}?<strong[^>]{0,200}>\s{0,40}([\d.,]{1,30})\s{0,40}<\/strong>/i.exec(texto);
  const f = /Fecha Valor:[\s\S]{0,200}?content="(\d{4}-\d{2}-\d{2})/i.exec(texto);
  if (!m || !f) return null;
  const s = m[1].replace(/\./g, "").replace(/,/g, ".");
  const d = /^(\d*)\.?(\d*)$/.exec(s);
  if (!d || (d[1] === "" && d[2] === "")) return null;   // Decimal("") o Decimal(".") no son números
  try { fechaValida(f[1]); } catch (e) { return null; }
  // Decimal(...).quantize(Decimal("0.0001")): sin decir cómo, Python redondea los .5 al par
  const valor = redondear(BigInt((d[1] || "0") + d[2]), d[2].length, 4, "par");
  if (valor < 1n || valor > 1000000000000n) return null;
  return { valor: decimalTxt(valor, 4), fecha: f[1] };
}

/* Pide la página del BCV. Devuelve la tasa o lanza un Rechazo (502) con el texto que ve la oficina. */
export async function consultarBcv(espera) {
  const sinConexion = () => new Rechazo("No hay conexión con el BCV en este momento. Escribe la tasa a mano.", 502);
  let r;
  try {
    r = await fetch(BCV_URL, {
      headers: { "User-Agent": `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ControlEnvios/${VERSION}` },
      redirect: "follow", signal: AbortSignal.timeout((espera || 25) * 1000),
    });
  } catch (e) {
    throw sinConexion();
  }
  if (!r.ok || !r.body) throw sinConexion();
  /* Se leen como mucho 3 MB, como --max-filesize en la PC. */
  const partes = [], lector = r.body.getReader();
  let n = 0;
  try {
    for (;;) {
      const { done, value } = await lector.read();
      if (done) break;
      n += value.length;
      if (n > MAX_PAGINA) { lector.cancel(); throw sinConexion(); }
      partes.push(value);
    }
  } catch (e) {
    throw e instanceof Rechazo ? e : sinConexion();
  }
  const tasa = leerTasaBcv(new TextDecoder("utf-8").decode(concatenar(partes, n)));
  if (!tasa) throw new Rechazo("No se encontró la tasa en la página del BCV. Escribe la tasa a mano.", 502);
  return tasa;
}

export function concatenar(partes, n) {
  const sale = new Uint8Array(n);
  let i = 0;
  for (const p of partes) { sale.set(p, i); i += p.length; }
  return sale;
}
