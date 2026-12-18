// Prueba de static/qr.js, los códigos QR que dibuja la página en la nube.
//
//   node nube/prueba-qr.mjs
//
// Compara cada dibujo, módulo por módulo, con segno 1.6.6, la librería de
// Python que los dibujaba en la versión para PC. Para encontrarla:
//   PYTHON=<Python 3>                       si no, py -3, python3 o python
//   SEGNO=<carpeta que contiene segno/>     si no, el segno instalado
// Sin Python o sin segno compara con HUELLA: la huella de todos los dibujos,
// guardada cuando coincidían con segno.
//
// Dos cosas de segno que la prueba ajusta:
// - Con texto, segno usa ISO-8859-1 cuando puede; qr.js usa siempre UTF-8.
//   Por eso a segno se le pasan los bytes en UTF-8.
// - segno 1.6.6 agrega un byte 00 antes del relleno (EC 11 EC 11...) cuando
//   el flujo ya termina en un byte completo tras el terminador. La norma
//   (7.4.10) no lo pide y qr.js no lo pone: la prueba cambia esa función de
//   segno por la de la norma y comprueba que ese byte es la única diferencia
//   con segno tal cual.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const CODIGO = readFileSync(new URL("../static/qr.js", import.meta.url), "utf8");
const HUELLA = "e6ed727d886dcdf900adde4c615d2f145d946bdb1deb66d6699a1a9fa59b7bab";
const NIVELES = ["L", "M", "Q", "H"];
const DEMASIADO_LARGO = "El texto es demasiado largo para un código QR.";

// Bytes que caben en modo byte (tabla 7 de la norma), versiones 1 a 40.
const CAPACIDAD = {
  L: [17, 32, 53, 78, 106, 134, 154, 192, 230, 271, 321, 367, 425, 458, 520, 586, 644, 718, 792, 858,
    929, 1003, 1091, 1171, 1273, 1367, 1465, 1528, 1628, 1732, 1840, 1952, 2068, 2188, 2303, 2431, 2563, 2699, 2809, 2953],
  M: [14, 26, 42, 62, 84, 106, 122, 152, 180, 213, 251, 287, 331, 362, 412, 450, 504, 560, 624, 666,
    711, 779, 857, 911, 997, 1059, 1125, 1190, 1264, 1370, 1452, 1538, 1628, 1722, 1809, 1911, 1989, 2099, 2213, 2331],
  Q: [11, 20, 32, 46, 60, 74, 86, 108, 130, 151, 177, 203, 241, 258, 292, 322, 364, 394, 442, 482,
    509, 565, 611, 661, 715, 751, 805, 868, 908, 982, 1030, 1112, 1168, 1228, 1283, 1351, 1423, 1499, 1579, 1663],
  H: [7, 14, 24, 34, 44, 58, 64, 84, 98, 119, 137, 155, 177, 194, 220, 250, 280, 310, 338, 382,
    403, 439, 461, 511, 535, 593, 625, 658, 698, 742, 790, 842, 898, 958, 983, 1051, 1093, 1139, 1219, 1273],
};

// ---------------------------------------------------------------------------
// Lo que corre en Python: segno con el relleno de la norma, y segno tal cual
// ---------------------------------------------------------------------------

const PYTHON_SEGNO = `
import json, sys, traceback

def principal(pedido):
    if pedido["carpeta"]:
        sys.path.insert(0, pedido["carpeta"])
    try:
        import segno
    except ImportError as e:
        return {"sin_segno": str(e)}
    from segno import consts, encoder
    byte = encoder.normalize_mode("byte")
    relleno_segno = encoder.write_padding_bits

    def relleno_norma(buff, version, largo):
        # ISO/IEC 18004:2015, 7.4.10: ceros solo si falta para completar el byte
        buff.extend([0] * ((8 - largo % 8) % 8))

    puntajes = []

    def evaluar(matrix, width, height):
        p = encoder.mask_scores(matrix, width, height)
        puntajes.append(list(p))
        return sum(p)

    encoder.evaluate_mask = evaluar

    def hacer(datos, nivel, relleno, **forzado):
        encoder.write_padding_bits = relleno
        del puntajes[:]
        q = segno.make(datos, error=nivel, mode="byte", micro=False, boost_error=False, **forzado)
        filas = ["".join("1" if m else "0" for m in fila) for fila in q.matrix_iter(scale=1, border=0)]
        return {"version": q.version, "mascara": q.mask, "filas": filas, "puntajes": list(puntajes)}

    def palabras(datos, nivel, version, relleno):
        error = encoder.normalize_errorlevel(nivel)
        buff = encoder.Buffer()
        for s in encoder.prepare_data(datos, byte, None):
            encoder.write_segment(buff, s, None, encoder.version_range(version), False)
        capacidad = consts.SYMBOL_CAPACITY[version][error]
        encoder.write_terminator(buff, capacidad, None, len(buff))
        hasta = (len(buff) + 7) // 8
        relleno(buff, version, len(buff))
        encoder.write_pad_codewords(buff, version, capacidad, len(buff))
        return list(buff.toints())[:capacidad // 8], hasta

    salida = {"segno": segno.__version__, "donde": segno.__file__, "capacidad": {}, "casos": []}
    for nivel in "LMQH":
        error = encoder.normalize_errorlevel(nivel)
        salida["capacidad"][nivel] = [
            (consts.SYMBOL_CAPACITY[v][error] - 4 - (8 if v < 10 else 16)) // 8 for v in range(1, 41)]
    for caso in pedido["casos"]:
        datos, nivel = caso["texto"].encode("utf-8"), caso["nivel"]
        r = {"auto": hacer(datos, nivel, relleno_norma)}
        v, m = r["auto"]["version"], r["auto"]["mascara"]
        if caso["mascara"] is not None:
            r["forzada"] = hacer(datos, nivel, relleno_norma, mask=caso["mascara"])
        if caso["tal_cual"]:
            r["tal_cual"] = hacer(datos, nivel, relleno_segno, version=v, mask=m)["filas"]
        norma, hasta = palabras(datos, nivel, v, relleno_norma)
        tal_cual, _ = palabras(datos, nivel, v, relleno_segno)
        r["byte_00"] = tal_cual != norma
        r["solo_byte_00"] = tal_cual == norma or tal_cual == norma[:hasta] + [0] + norma[hasta:-1]
        salida["casos"].append(r)
    encoder.write_padding_bits = relleno_segno
    return salida

try:
    resultado = principal(json.loads(sys.stdin.buffer.read().decode("utf-8")))
except Exception:
    resultado = {"error": traceback.format_exc()}
sys.stdout.write(json.dumps(resultado))
`;

const INTERPRETES = [
  ...(process.env.PYTHON ? [[process.env.PYTHON, []]] : []),
  ["py", ["-3"]],
  ["python3", []],
  ["python", []],
];

function preguntarASegno(casos) {
  const entrada = JSON.stringify({ carpeta: process.env.SEGNO || "", casos });
  for (const [orden, previos] of INTERPRETES) {
    let salida;
    try {
      salida = execFileSync(orden, [...previos, "-I", "-c", PYTHON_SEGNO], {
        input: entrada, maxBuffer: 1 << 28, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
      });
    } catch {
      continue; // ese intérprete no está o no es Python 3: el siguiente
    }
    return { python: [orden, ...previos].join(" "), ...JSON.parse(salida.toString("utf8")) };
  }
  return { sin_python: true };
}

// ---------------------------------------------------------------------------
// Ayudas
// ---------------------------------------------------------------------------

let fallas = 0;
function revisar(ok, que) {
  if (!ok) {
    fallas++;
    console.log(`  FALLA: ${que}`);
  }
  return ok;
}

// Como en la página (queda en globalThis) y como módulo de Node.
function cargar(contexto) {
  vm.createContext(contexto);
  vm.runInContext(CODIGO, contexto, { filename: "static/qr.js" });
  return contexto;
}

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => (
  { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
));
const comoTexto = (filas) => filas.map((fila) => fila.join(""));
const iguales = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const bytes = (texto) => Buffer.byteLength(texto, "utf8");

function lanza(fn, mensaje) {
  try {
    fn();
  } catch (e) {
    return mensaje instanceof RegExp ? mensaje.test(e.message) : e.message === mensaje;
  }
  return false;
}

// Números seguidos como rangos: 1, 3 a 9, 12.
function rangos(numeros) {
  const lista = [...new Set(numeros)].sort((a, b) => a - b);
  const partes = [];
  for (let i = 0; i < lista.length; i++) {
    let j = i;
    while (j + 1 < lista.length && lista[j + 1] === lista[j] + 1) j++;
    partes.push(j > i ? `${lista[i]} a ${lista[j]}` : `${lista[i]}`);
    i = j;
  }
  return partes.join(", ");
}

// Texto ASCII de relleno, siempre igual para la misma semilla.
function azar(largo, semilla) {
  let x = semilla;
  let texto = "";
  for (let i = 0; i < largo; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    texto += String.fromCharCode(32 + ((x >>> 16) % 95));
  }
  return texto;
}

const FRASE = "Envío 2345 a Porlamar: dos cajas, una pequeña con papelería y otra con repuestos. ";
const frase = (letras) => {
  const todas = Array.from(FRASE);
  return Array.from({ length: letras }, (_, i) => todas[i % todas.length]).join("");
};
const enlace = (largo) => ("https://envios.example.com/#equipo=" + "ABCD-2345-".repeat(30)).slice(0, largo);

// ---------------------------------------------------------------------------
// Casos
// ---------------------------------------------------------------------------

const TEXTOS = [
  ["una letra", "a"],
  ["enlace corto", "https://envios.example.com/#equipo=ABCD-2345"],
  ["enlace mediano", "https://control-envios.example.com/oficina/atamo/telefonos/nuevo#equipo=ABCD-2345"],
  ["enlace largo", "https://control-envios.example.com/oficina/atamo/telefonos/nuevo?origen=cuenta&nombre=Mostrador%20principal#equipo=ABCD-2345"],
  ["acentos", "Agencia Atamo, Isla de Margarita: ñandú"],
  ["emoji", "Paquete en camino 📦"],
  ["300 letras", frase(300)],
  ["1000 letras", frase(1000)],
  ["lo justo de la versión 9 con M", enlace(180), { M: 9 }],
  ["un byte más: versión 10 con M", enlace(181), { M: 10 }],
];

const casos = [];
for (const [nombre, texto, esperado = {}] of TEXTOS) {
  for (const nivel of NIVELES) {
    casos.push({ grupo: "principal", nombre, texto, nivel, version: esperado[nivel], mascara: null, tal_cual: true });
  }
}
NIVELES.forEach((nivel, n) => {
  for (let v = 1; v <= 40; v++) {
    casos.push({
      grupo: "barrido", nombre: `versión ${v} llena`, nivel, version: v,
      texto: azar(CAPACIDAD[nivel][v - 1], v * 7 + n), mascara: (v + n) % 8, tal_cual: false,
    });
  }
});

// ---------------------------------------------------------------------------
// 1. Carga y fuente
// ---------------------------------------------------------------------------

console.log(`static/qr.js: ${Buffer.byteLength(CODIGO)} bytes`);
const QR = cargar({}).QR;
const QRNode = cargar({ module: { exports: {} } }).module.exports;
revisar(QR && typeof QR.matriz === "function" && typeof QR.svg === "function", "sin globalThis.QR");
revisar(QRNode && typeof QRNode.matriz === "function" && typeof QRNode.svg === "function", "sin module.exports");
revisar(Object.isFrozen(QR), "QR se puede cambiar desde afuera");
revisar(!/\beval\s*\(|\bFunction\s*\(/.test(CODIGO), "usa eval o Function (la política de contenido no lo deja)");
revisar(![0x2013, 0x2014].some((c) => CODIGO.includes(String.fromCharCode(c))), "tiene rayas largas");

// ---------------------------------------------------------------------------
// 2. Lo que se revisa sin segno
// ---------------------------------------------------------------------------

const huella = createHash("sha256");
for (const c of casos) {
  c.js = QR.matriz(c.texto, { nivel: c.nivel });
  if (c.mascara !== null) c.jsForzada = QR.matriz(c.texto, { nivel: c.nivel, mascara: c.mascara });
  for (const r of [c.js, c.jsForzada]) {
    if (r) huella.update(`${c.nivel} ${r.version} ${r.mascara} ${comoTexto(r.filas).join("/")}\n`);
  }
  const { version, filas } = c.js;
  const forma = Array.isArray(filas) && filas.length === version * 4 + 17
    && filas.every((fila) => Array.isArray(fila) && fila.length === filas.length && fila.every((v) => v === 0 || v === 1));
  revisar(forma, `${c.nivel} ${c.nombre}: la matriz no es de ${version * 4 + 17}x${version * 4 + 17} con 0 y 1`);
  if (c.version !== undefined) {
    revisar(c.js.version === c.version, `${c.nivel} ${c.nombre}: versión ${c.js.version}, se esperaba ${c.version}`);
  }
  if (c.grupo === "barrido") {
    revisar(c.jsForzada.version === c.version && c.jsForzada.mascara === c.mascara,
      `${c.nivel} ${c.nombre}: con la máscara ${c.mascara} da versión ${c.jsForzada.version} y máscara ${c.jsForzada.mascara}`);
    const mas = c.texto + "x";
    revisar(c.version === 40
      ? lanza(() => QR.matriz(mas, { nivel: c.nivel, mascara: 0 }), DEMASIADO_LARGO)
      : QR.matriz(mas, { nivel: c.nivel, mascara: 0 }).version === c.version + 1,
    `${c.nivel} ${c.nombre}: con un byte más no pasa a la versión siguiente`);
  }
}
const huellaActual = huella.digest("hex");

const ERRORES = [
  ["2954 bytes con L", () => QR.matriz("x".repeat(2954), { nivel: "L" }), DEMASIADO_LARGO],
  ["1274 bytes con H", () => QR.matriz("x".repeat(1274), { nivel: "H" }), DEMASIADO_LARGO],
  ["SVG de 2332 bytes con M", () => QR.svg("x".repeat(2332)), DEMASIADO_LARGO],
  ["15 bytes en la versión 1 con M", () => QR.matriz("x".repeat(15), { version: 1 }), /no cabe/],
  ["versión 0", () => QR.matriz("a", { version: 0 }), /versión/],
  ["versión 41", () => QR.matriz("a", { version: 41 }), /versión/],
  ["versión 2.5", () => QR.matriz("a", { version: 2.5 }), /versión/],
  ["máscara 8", () => QR.matriz("a", { mascara: 8 }), /máscara/],
  ["máscara -1", () => QR.matriz("a", { mascara: -1 }), /máscara/],
  ["nivel X", () => QR.matriz("a", { nivel: "X" }), /nivel/],
  ["borde -1", () => QR.svg("a", { borde: -1 }), /borde/],
  ["borde 1.5", () => QR.svg("a", { borde: 1.5 }), /borde/],
];
for (const [que, fn, mensaje] of ERRORES) revisar(lanza(fn, mensaje), `${que}: no avisa como debe`);
const OPCIONES = [
  ["2953 bytes con L caben en la versión 40", QR.matriz("x".repeat(2953), { nivel: "L" }).version === 40],
  ["1273 bytes con H caben en la versión 40", QR.matriz("x".repeat(1273), { nivel: "H" }).version === 40],
  ["14 bytes caben en la versión 1 con M", QR.matriz("x".repeat(14), { version: 1 }).version === 1],
  ["el nivel en minúscula vale igual", iguales(comoTexto(QR.matriz("hola", { nivel: "q" }).filas), comoTexto(QR.matriz("hola", { nivel: "Q" }).filas))],
  ["sin nivel usa M", iguales(comoTexto(QR.matriz("hola").filas), comoTexto(QR.matriz("hola", { nivel: "M" }).filas))],
  ["medio emoji va como U+FFFD", iguales(comoTexto(QR.matriz(String.fromCharCode(0xd83d)).filas), comoTexto(QR.matriz(String.fromCharCode(0xfffd)).filas))],
  ["sin texto es como texto vacío", iguales(comoTexto(QR.matriz(undefined).filas), comoTexto(QR.matriz("").filas))],
  ["module.exports da lo mismo", iguales(comoTexto(QRNode.matriz("hola").filas), comoTexto(QR.matriz("hola").filas))],
];
for (const [que, ok] of OPCIONES) revisar(ok, que);

// ---------------------------------------------------------------------------
// 3. SVG
// ---------------------------------------------------------------------------

// XML bien formado, a lo simple: etiquetas que abren y cierran en orden,
// atributos entre comillas sin < ni & suelto, y un solo elemento raíz.
function leerXml(xml) {
  const token = /<(\/?)([A-Za-z][\w:.-]*)((?:\s+[\w:.-]+="[^"<]*")*)\s*(\/?)>|([^<]+)/y;
  const pila = [];
  const elementos = [];
  let fin = 0;
  let m;
  while ((m = token.exec(xml))) {
    fin = token.lastIndex;
    const [, cierre, nombre, atributos, sola, texto] = m;
    if (texto !== undefined) {
      if (!pila.length) return "texto fuera del elemento raíz";
      continue;
    }
    if (cierre) {
      if (pila.pop() !== nombre) return `</${nombre}> no cierra lo que estaba abierto`;
      continue;
    }
    if (!pila.length && elementos.length) return "más de un elemento raíz";
    const attrs = {};
    for (const [, clave, valor] of atributos.matchAll(/\s+([\w:.-]+)="([^"<]*)"/g)) {
      if (clave in attrs) return `atributo ${clave} repetido`;
      if (/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(valor)) return `& suelto en ${clave}`;
      attrs[clave] = valor;
    }
    elementos.push({ nombre, attrs, hondo: pila.length });
    if (!sola) pila.push(nombre);
  }
  if (fin !== xml.length) return `algo que no es XML en la posición ${fin}`;
  if (pila.length) return `quedó abierto <${pila.at(-1)}>`;
  return elementos;
}

let dibujos = 0;
function revisarSvg(nombre, texto, opciones = {}) {
  dibujos++;
  const dibujo = QR.svg(texto, opciones);
  const elementos = leerXml(dibujo);
  if (!revisar(Array.isArray(elementos), `SVG ${nombre}: no es XML bien formado (${elementos})`)) return;
  const { filas } = QR.matriz(texto, { nivel: opciones.nivel ?? "M" });
  const borde = opciones.borde ?? 2;
  const lado = filas.length + borde * 2;
  const [raiz, rect, path] = elementos;
  const a = raiz.attrs;
  revisar(raiz.nombre === "svg" && a.xmlns === "http://www.w3.org/2000/svg", `SVG ${nombre}: la raíz no es <svg> con su xmlns`);
  revisar(a.viewBox === `0 0 ${lado} ${lado}`, `SVG ${nombre}: viewBox ${a.viewBox}, se esperaba 0 0 ${lado} ${lado}`);
  revisar(a["shape-rendering"] === "crispEdges" && a.role === "img", `SVG ${nombre}: sin shape-rendering o role`);
  revisar(a["aria-label"] === esc(opciones.etiqueta ?? "Código QR"), `SVG ${nombre}: aria-label ${a["aria-label"]}`);
  revisar(!("width" in a) && !("height" in a) && !elementos.some((e) => e.nombre === "style" || "style" in e.attrs),
    `SVG ${nombre}: lleva ancho, alto o estilos`);
  revisar(elementos.length === 3 && rect.nombre === "rect" && path.nombre === "path" && rect.hondo === 1 && path.hondo === 1,
    `SVG ${nombre}: se esperaban un <rect> y un <path> dentro del <svg>`);
  if (elementos.length !== 3) return;
  revisar(rect.attrs.width === `${lado}` && rect.attrs.height === `${lado}` && rect.attrs.fill === esc(opciones.claro ?? "#f7f9f8"),
    `SVG ${nombre}: el fondo no cubre el dibujo o no es del color claro`);
  revisar(path.attrs.fill === esc(opciones.oscuro ?? "#0d2426"), `SVG ${nombre}: el trazo no es del color oscuro`);
  // El trazo de vuelta a módulos: tienen que ser justo los oscuros de la matriz.
  const marcados = new Set();
  let leido = 0;
  let suma = 0;
  for (const t of path.attrs.d.matchAll(/M(\d+) (\d+)h(\d+)v1h-(\d+)z/g)) {
    if (t.index !== leido || t[3] !== t[4]) break;
    leido += t[0].length;
    suma += Number(t[3]);
    for (let k = 0; k < Number(t[3]); k++) marcados.add(`${Number(t[2]) - borde},${Number(t[1]) - borde + k}`);
  }
  revisar(leido === path.attrs.d.length, `SVG ${nombre}: el trazo tiene algo que no es un tramo de fila`);
  let oscuros = 0;
  let mismos = true;
  filas.forEach((fila, f) => fila.forEach((v, c) => {
    oscuros += v;
    if (Boolean(v) !== marcados.has(`${f},${c}`)) mismos = false;
  }));
  revisar(mismos && suma === oscuros && marcados.size === oscuros,
    `SVG ${nombre}: dibuja ${marcados.size} oscuros y la matriz tiene ${oscuros}`);
}

for (const [nombre, texto] of TEXTOS) revisarSvg(nombre, texto);
revisarSvg("con H y sin borde", TEXTOS[1][1], { nivel: "H", borde: 0 });
revisarSvg("con borde 4 y otros colores", TEXTOS[1][1], { borde: 4, oscuro: "#123456", claro: "rgb(250, 250, 245)" });
revisarSvg("etiqueta con < > & \" '", "a", { etiqueta: `Equipo "Mostrador" <1> & Cía's` });
revisarSvg("versión 40", "x".repeat(2331));

// ---------------------------------------------------------------------------
// 4. Comparación con segno
// ---------------------------------------------------------------------------

const segno = preguntarASegno(casos.map((c) => ({ texto: c.texto, nivel: c.nivel, mascara: c.mascara, tal_cual: c.tal_cual })));
const conSegno = Boolean(segno.casos);
if (segno.error) revisar(false, `Python falló:\n${segno.error}`);

const cuenta = { principal: {}, barrido: {} };
const sumar = (grupo, que, ok) => {
  const c = (cuenta[grupo][que] ??= [0, 0]);
  c[0] += ok ? 1 : 0;
  c[1] += 1;
};
const versiones = { principal: [], barrido: [] };
const mascarasDistintas = [];
let soloByte00 = 0;
let conByte00 = 0;

if (conSegno) {
  NIVELES.forEach((n) => revisar(iguales(segno.capacidad[n], CAPACIDAD[n]), `la capacidad de segno con ${n} no es la de la tabla 7`));
  casos.forEach((c, i) => {
    const ref = segno.casos[i];
    const que = `${c.nivel} ${c.nombre}`;
    versiones[c.grupo].push(ref.auto.version);
    // Lo que pidió el encargo: con la versión y la máscara de segno, idéntico.
    const forzada = QR.matriz(c.texto, { nivel: c.nivel, version: ref.auto.version, mascara: ref.auto.mascara });
    const igual = iguales(comoTexto(forzada.filas), ref.auto.filas);
    sumar(c.grupo, "forzada", revisar(igual, `${que}: con versión ${ref.auto.version} y máscara ${ref.auto.mascara} no es idéntico a segno`));
    sumar(c.grupo, "version", revisar(c.js.version === ref.auto.version, `${que}: versión ${c.js.version}, segno ${ref.auto.version}`));
    const misma = c.js.mascara === ref.auto.mascara;
    sumar(c.grupo, "mascara", misma);
    if (!misma) {
      mascarasDistintas.push(`${que}: segno ${ref.auto.mascara}, qr.js ${c.js.mascara}; puntajes de segno (N1, N2, N3, N4) por máscara: `
        + ref.auto.puntajes.map((p, m) => `${m}: ${p.join("+")}=${p.reduce((x, y) => x + y)}`).join(", "));
    }
    if (ref.forzada) {
      const ok = c.jsForzada.version === ref.forzada.version && iguales(comoTexto(c.jsForzada.filas), ref.forzada.filas);
      sumar(c.grupo, "otra", revisar(ok, `${que}: con la máscara ${c.mascara} no es idéntico a segno`));
    }
    revisar(ref.solo_byte_00, `${que}: segno tal cual difiere en algo más que el byte 00`);
    if (ref.byte_00) conByte00++;
    if (ref.tal_cual) {
      const igualTalCual = iguales(comoTexto(forzada.filas), ref.tal_cual);
      revisar(igualTalCual === !ref.byte_00, `${que}: segno tal cual ${igualTalCual ? "coincide" : "difiere"} y no se explica por el byte 00`);
      if (ref.byte_00 && !igualTalCual) soloByte00++;
    }
  });
  mascarasDistintas.forEach((m) => revisar(false, `máscara distinta. ${m}`));
}

// ---------------------------------------------------------------------------
// Resumen
// ---------------------------------------------------------------------------

const de = (grupo, que) => (cuenta[grupo][que] ? `${cuenta[grupo][que][0]}/${cuenta[grupo][que][1]}` : "sin revisar");
const principales = casos.filter((c) => c.grupo === "principal");
console.log(`Textos principales: ${TEXTOS.length} x 4 niveles = ${principales.length} códigos`);
console.log(`  ${TEXTOS.map(([nombre, texto]) => `${nombre} (${bytes(texto)} B)`).join(", ")}`);
console.log(`Barrido: versiones 1 a 40 llenas hasta el último byte, x 4 niveles = ${casos.length - principales.length} códigos`);
console.log(`SVG: ${dibujos} dibujos revisados; errores y opciones: ${ERRORES.length + OPCIONES.length} casos`);
if (conSegno) {
  console.log(`segno ${segno.segno} (${segno.donde}) con ${segno.python}`);
  console.log(`  Principales, versiones ${rangos(versiones.principal)}:`);
  console.log(`    idéntico con la versión y la máscara de segno ${de("principal", "forzada")}; misma versión elegida ${de("principal", "version")}; misma máscara elegida ${de("principal", "mascara")}`);
  console.log(`  Barrido, versiones ${rangos(versiones.barrido)}:`);
  console.log(`    idéntico con la versión y la máscara de segno ${de("barrido", "forzada")}; con otra máscara fija ${de("barrido", "otra")}; misma versión ${de("barrido", "version")}; misma máscara ${de("barrido", "mascara")}`);
  console.log(`  segno tal cual pone su byte 00 en ${conByte00} de ${casos.length} códigos y es la única diferencia; ${soloByte00} de ${principales.length} principales se ven distintos por eso`);
  if (huellaActual === HUELLA) console.log("  Huella: igual a la guardada");
  else console.log(`  Huella nueva (si cambió la lista de casos, cópiela en HUELLA): ${huellaActual}`);
} else {
  console.log(segno.sin_python ? "Sin Python 3: se compara con la huella guardada" : `Sin segno (${segno.sin_segno}): se compara con la huella guardada`);
  console.log("  Para comparar con segno: SEGNO=<carpeta que contiene segno> node nube/prueba-qr.mjs");
  revisar(huellaActual === HUELLA, `la huella de los dibujos cambió y no hay segno para ver por qué (${huellaActual})`);
}
console.log(fallas ? `${fallas} falla(s).` : "Todo bien.");
process.exitCode = fallas ? 1 : 0;
