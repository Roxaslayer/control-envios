"use strict";

// ---------------------------------------------------------------------------
// Respaldo: leer el respaldo de la PC (versión 1.4) o el de la nube, y armar
// uno nuevo. Sin bibliotecas: corre igual en el navegador y en Node.
//
//   await Respaldo.leer(bytes) -> { formato, tablas, fotos }
//     bytes: ArrayBuffer, Uint8Array o Blob con el zip descargado (o la base
//       envios.db sola).
//     formato: "pc" (zip con envios.db, la base SQLite) o "nube" (zip con
//       datos.json). Si trae los dos, manda datos.json.
//     tablas: { tabla: [ { columna: valor } ] }, cada tabla en el orden de su
//       rowid. Valores: número, texto, null o Uint8Array.
//     fotos: Map de la ruta dentro de fotos/ ("12/paquete-...jpg") a sus bytes.
//       Las que vienen sin comprimir son vistas sobre los bytes recibidos, sin
//       copiar: use la Uint8Array misma, no su .buffer.
//
//   Respaldo.armarZip([{ nombre, datos }]) -> Uint8Array
//     datos: Uint8Array o texto (va en UTF-8). Zip sin comprimir, con los
//     nombres en UTF-8, que abren Windows y cualquier programa de zip.
//
// Todo problema sale como Error con un mensaje para la oficina y un código en
// error.codigo. La base se lee según https://www.sqlite.org/fileformat2.html
// ---------------------------------------------------------------------------

(() => {
  const SISTEMA = "Control de envíos".normalize("NFC");
  const MAX_ENTRADAS = 50000;
  const MAX_BYTES = 2000 * 1024 * 1024;

  const MENSAJES = {
    "no-es": "Ese archivo no es un respaldo de Control de envíos.",
    danado: "El respaldo está dañado o incompleto. Descárgalo otra vez desde el programa e inténtalo de nuevo.",
    grande: "El respaldo es demasiado grande para abrirlo aquí.",
    clave: "El respaldo tiene contraseña. Usa el respaldo tal como lo descargaste del programa.",
    formato: "El respaldo se guardó de una forma que este programa no sabe leer. Usa el respaldo tal como lo descargaste del programa.",
    numero: "El respaldo tiene un número demasiado grande y no se puede leer.",
    navegador: "Este navegador no puede abrir respaldos comprimidos. Prueba con Chrome, Edge o Firefox al día.",
    nombre: "Un archivo del respaldo tiene un nombre que no se puede usar.",
    datos: "Faltan los datos para armar el respaldo.",
  };

  function falla(codigo, causa) {
    const error = new Error(MENSAJES[codigo]);
    error.codigo = codigo;
    if (causa !== undefined) error.cause = causa;
    return error;
  }

  const propia = (e) => Boolean(e && e.codigo && MENSAJES[e.codigo] === e.message);

  const aUtf8 = new TextEncoder();
  // Textos de la base: UTF-8 exacto. ignoreBOM deja un U+FEFF inicial tal como se guardó.
  const deUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const deJson = new TextDecoder("utf-8", { fatal: true });
  const deNombre = new TextDecoder("utf-8");

  // -------------------------------------------------------------------------
  // Bytes
  // -------------------------------------------------------------------------

  const u16 = (b, i) => (b[i] << 8) | b[i + 1];
  const u32 = (b, i) => b[i] * 0x1000000 + ((b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]);
  const u16le = (b, i) => b[i] | (b[i + 1] << 8);
  const u32le = (b, i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16)) + b[i + 3] * 0x1000000;

  function bytesDe(x) {
    if (typeof x === "string") return aUtf8.encode(x);
    if (ArrayBuffer.isView(x)) return new Uint8Array(x.buffer, x.byteOffset, x.byteLength);
    if (Object.prototype.toString.call(x) === "[object ArrayBuffer]") return new Uint8Array(x);
    return null;
  }

  async function bytesDeEntrada(x) {
    if (x && typeof x === "object" && typeof x.arrayBuffer === "function" && !ArrayBuffer.isView(x)) {
      return new Uint8Array(await x.arrayBuffer());
    }
    const b = typeof x === "string" ? null : bytesDe(x);
    if (!b) throw falla("no-es");
    return b;
  }

  let tablaCrc = null;

  function crc32(datos) {
    if (!tablaCrc) {
      tablaCrc = new Int32Array(256);
      for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        tablaCrc[n] = c;
      }
    }
    let c = -1;
    for (let i = 0; i < datos.length; i++) c = tablaCrc[(c ^ datos[i]) & 0xff] ^ (c >>> 8);
    return (c ^ -1) >>> 0;
  }

  // -------------------------------------------------------------------------
  // Leer un respaldo
  // -------------------------------------------------------------------------

  async function leer(entrada) {
    try {
      const b = await bytesDeEntrada(entrada);
      if (esSqlite(b)) return { formato: "pc", tablas: leerBase(b), fotos: new Map() };
      const zip = abrirZip(b);
      const json = zip.get("datos.json");
      const base = json ? null : zip.get("envios.db");
      if (!json && !base) throw falla("no-es");
      // Primero los datos: si están dañados no vale la pena sacar las fotos.
      const tablas = json ? leerNube(await extraer(b, json)) : leerBase(await extraer(b, base));
      const fotos = new Map();
      for (const [nombre, e] of zip) {
        if (!nombre.startsWith("fotos/") || nombre.endsWith("/")) continue;
        const ruta = nombre.slice(6);
        if (!rutaValida(ruta)) throw falla("nombre");
        fotos.set(ruta, await extraer(b, e));
      }
      return { formato: json ? "nube" : "pc", tablas, fotos };
    } catch (e) {
      if (propia(e)) throw e;
      // Algo que ninguna revisión vio venir: igual sale el aviso para la oficina.
      const error = falla("danado", e);
      error.inesperado = true;
      throw error;
    }
  }

  function leerNube(datos) {
    let json;
    try {
      json = JSON.parse(deJson.decode(datos));
    } catch (e) {
      throw falla("no-es", e);
    }
    const esObjeto = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
    if (!esObjeto(json) || String(json.sistema).normalize("NFC") !== SISTEMA || !esObjeto(json.tablas)) {
      throw falla("no-es");
    }
    for (const filas of Object.values(json.tablas)) {
      if (!Array.isArray(filas) || !filas.every(esObjeto)) throw falla("no-es");
    }
    return json.tablas;
  }

  // Una ruta dentro del zip sin trucos: sin "..", barras invertidas ni caracteres de control.
  function rutaValida(ruta) {
    if (typeof ruta !== "string" || !ruta || /[\\\u0000-\u001f\u007f]/.test(ruta)) return false;
    return ruta.split("/").every((parte) => parte !== "" && parte !== "." && parte !== "..");
  }

  // -------------------------------------------------------------------------
  // Zip: leer
  // -------------------------------------------------------------------------

  // El índice del zip (directorio central): nombre -> dónde está y cómo se guardó.
  function abrirZip(b) {
    const fin = buscarFinZip(b);
    const total = u16le(b, fin + 10);
    const tamIndice = u32le(b, fin + 12);
    const inicioIndice = u32le(b, fin + 16);
    const zip64 = total === 0xffff || tamIndice === 0xffffffff || inicioIndice === 0xffffffff ||
      (fin >= 20 && u32le(b, fin - 20) === 0x07064b50);
    if (zip64) throw falla("formato");
    if (u16le(b, fin + 4) !== 0 || u16le(b, fin + 6) !== 0 || u16le(b, fin + 8) !== total) {
      throw falla("formato");  // zip partido en varios discos
    }
    if (total > MAX_ENTRADAS) throw falla("grande");
    // Si algo va pegado antes del zip, todas las posiciones se corren lo mismo.
    const corrido = fin - tamIndice - inicioIndice;
    if (corrido < 0) throw falla("danado");
    const entradas = new Map();
    let p = inicioIndice + corrido;
    let bytes = 0;
    for (let n = 0; n < total; n++) {
      const e = entradaIndice(b, p, fin, corrido);
      bytes += e.tam;
      if (bytes > MAX_BYTES) throw falla("grande");
      entradas.set(e.nombre, e);
      p = e.siguiente;
    }
    return entradas;
  }

  function buscarFinZip(b) {
    const desde = Math.max(0, b.length - 22 - 0xffff);
    for (let i = b.length - 22; i >= desde; i--) {
      if (b[i] === 0x50 && b[i + 1] === 0x4b && b[i + 2] === 0x05 && b[i + 3] === 0x06 &&
          i + 22 + u16le(b, i + 20) <= b.length) {
        return i;
      }
    }
    // Empieza como zip pero no termina: una descarga cortada.
    throw falla(b.length >= 4 && u32le(b, 0) === 0x04034b50 ? "danado" : "no-es");
  }

  function entradaIndice(b, p, fin, corrido) {
    if (p + 46 > fin || u32le(b, p) !== 0x02014b50) throw falla("danado");
    const largoNombre = u16le(b, p + 28);
    const siguiente = p + 46 + largoNombre + u16le(b, p + 30) + u16le(b, p + 32);
    if (siguiente > fin) throw falla("danado");
    const e = {
      nombre: deNombre.decode(b.subarray(p + 46, p + 46 + largoNombre)),
      banderas: u16le(b, p + 8),
      metodo: u16le(b, p + 10),
      crc: u32le(b, p + 16),
      tamComprimido: u32le(b, p + 20),
      tam: u32le(b, p + 24),
      local: u32le(b, p + 42),
      siguiente,
    };
    if (e.tamComprimido === 0xffffffff || e.tam === 0xffffffff || e.local === 0xffffffff) {
      throw falla("formato");  // zip64
    }
    e.local += corrido;
    return e;
  }

  async function extraer(b, e) {
    if (e.banderas & 0x41 || e.metodo === 99) throw falla("clave");
    const h = e.local;
    if (h + 30 > b.length || u32le(b, h) !== 0x04034b50) throw falla("danado");
    const inicio = h + 30 + u16le(b, h + 26) + u16le(b, h + 28);
    const fin = inicio + e.tamComprimido;
    if (fin > b.length) throw falla("danado");
    let datos;
    if (e.metodo === 0) {
      if (e.tamComprimido !== e.tam) throw falla("danado");
      datos = b.subarray(inicio, fin);
    } else if (e.metodo === 8) {
      datos = await inflar(b.subarray(inicio, fin), e.tam);
    } else {
      throw falla("formato");
    }
    if (crc32(datos) !== e.crc) throw falla("danado");
    return datos;
  }

  async function inflar(comprimido, tam) {
    let flujo;
    let salida;
    try {
      salida = new Uint8Array(tam);
    } catch (e) {
      throw falla("grande", e);  // no hubo memoria para lo que dice que mide
    }
    try {
      flujo = new DecompressionStream("deflate-raw");
    } catch (e) {
      throw falla("navegador", e);
    }
    const escritor = flujo.writable.getWriter();
    escritor.write(comprimido).catch(() => {});
    escritor.close().catch(() => {});
    const lector = flujo.readable.getReader();
    let n = 0;
    try {
      for (;;) {
        const { value, done } = await lector.read();
        if (done) break;
        if (n + value.length > tam) throw falla("danado");  // trae más de lo que dice
        salida.set(value, n);
        n += value.length;
      }
    } catch (e) {
      lector.cancel().catch(() => {});
      throw propia(e) ? e : falla("danado", e);
    }
    if (n !== tam) throw falla("danado");
    return salida;
  }

  // -------------------------------------------------------------------------
  // SQLite: el archivo envios.db de la PC
  // -------------------------------------------------------------------------

  const MAGIA = "SQLite format 3\u0000";

  function esSqlite(b) {
    if (b.length < 16) return false;
    for (let i = 0; i < 16; i++) if (b[i] !== MAGIA.charCodeAt(i)) return false;
    return true;
  }

  function leerBase(b) {
    const base = abrirBase(b);
    const tablas = leerEsquema(base);
    if (!tablas.some((t) => t.nombre.toLowerCase() === "envios")) throw falla("no-es");
    const salida = {};
    for (const t of tablas) poner(salida, t.nombre, leerTabla(base, t));
    return salida;
  }

  // La cabecera de 100 bytes: tamaño de página, bytes reservados, codificación y páginas.
  function abrirBase(b) {
    if (b.length < 512 || !esSqlite(b)) throw falla("danado");
    const tam = u16(b, 16) === 1 ? 65536 : u16(b, 16);
    if (tam < 512 || (tam & (tam - 1)) !== 0) throw falla("danado");
    if (b[19] !== 1 && b[19] !== 2) throw falla("formato");
    if (b[21] !== 64 || b[22] !== 32 || b[23] !== 32) throw falla("danado");
    const util = tam - b[20];
    if (util < 480) throw falla("danado");
    const codificacion = u32(b, 56);
    if (codificacion === 2 || codificacion === 3) throw falla("formato");  // UTF-16
    if (codificacion > 3) throw falla("danado");
    let paginas = Math.floor(b.length / tam);
    const declaradas = u32(b, 28);
    if (declaradas > 0 && u32(b, 24) === u32(b, 92)) {
      if (declaradas > paginas) throw falla("danado");  // el archivo quedó cortado
      paginas = declaradas;
    }
    return {
      b,
      tam,
      util,
      paginas,
      visitadas: new Uint8Array(paginas + 1),
      maxLocal: util - 35,
      minLocal: Math.floor(((util - 12) * 32) / 255) - 23,
    };
  }

  // Cada página se visita una sola vez: una página repetida es un archivo dañado (y evita ciclos).
  function marcar(base, pagina) {
    if (!(pagina >= 1 && pagina <= base.paginas) || base.visitadas[pagina]) throw falla("danado");
    base.visitadas[pagina] = 1;
  }

  // Recorre el árbol de una tabla en orden de rowid y llama a fila(b, inicio, largo, rowid)
  // con los bytes de cada fila.
  function recorrer(base, raiz, fila) {
    const { b, tam, util } = base;
    const pendientes = [raiz];
    let anterior = null;
    while (pendientes.length) {
      const pagina = pendientes.pop();
      marcar(base, pagina);
      const inicio = (pagina - 1) * tam;
      const cab = inicio + (pagina === 1 ? 100 : 0);
      const tipo = b[cab];
      if (tipo !== 0x05 && tipo !== 0x0d) throw falla("danado");
      const interior = tipo === 0x05;
      const celdas = u16(b, cab + 3);
      const punteros = cab + (interior ? 12 : 8);
      const finPunteros = punteros + 2 * celdas;
      const finUtil = inicio + util;
      if (finPunteros > finUtil) throw falla("danado");
      if (interior) {
        // Las hijas se apilan al revés para salir de izquierda a derecha.
        pendientes.push(u32(b, cab + 8));
        for (let k = celdas - 1; k >= 0; k--) {
          const c = inicio + u16(b, punteros + 2 * k);
          if (c < finPunteros || c + 4 > finUtil) throw falla("danado");
          pendientes.push(u32(b, c));
        }
        continue;
      }
      for (let k = 0; k < celdas; k++) {
        const c = inicio + u16(b, punteros + 2 * k);
        if (c < finPunteros || c >= finUtil) throw falla("danado");
        anterior = celda(base, c, finUtil, anterior, fila);
      }
    }
  }

  // Una celda de hoja: largo de la fila, rowid y la fila, con su desborde si no cupo en la página.
  function celda(base, c, finUtil, anterior, fila) {
    let i = varint(base.b, c, finUtil);
    const largo = leido;
    i = varint(base.b, i, finUtil);
    const rowid = leido;
    if (typeof largo !== "number" || largo < 1 || largo > base.paginas * base.util) throw falla("danado");
    if (anterior !== null && !(rowid > anterior)) throw falla("danado");
    if (largo <= base.maxLocal) {
      if (i + largo > finUtil) throw falla("danado");
      fila(base.b, i, largo, rowid);
    } else {
      const k = base.minLocal + ((largo - base.minLocal) % (base.util - 4));
      const local = k <= base.maxLocal ? k : base.minLocal;
      if (i + local + 4 > finUtil) throw falla("danado");
      fila(desborde(base, i, local, largo), 0, largo, rowid);
    }
    return rowid;
  }

  // Junta una fila larga: lo que quedó en la hoja más la cadena de páginas de desborde.
  // Primero se sigue la cadena entera, así un largo falso no llega a pedir memoria.
  function desborde(base, i, local, largo) {
    const { b, tam, util } = base;
    const cadena = [];
    let siguiente = u32(b, i + local);
    for (let falta = largo - local; falta > 0; falta -= util - 4) {
      marcar(base, siguiente);
      cadena.push(siguiente);
      siguiente = u32(b, (siguiente - 1) * tam);
    }
    const carga = new Uint8Array(largo);
    carga.set(b.subarray(i, i + local));
    let n = local;
    for (const pagina of cadena) {
      const desde = (pagina - 1) * tam + 4;
      const cuanto = Math.min(util - 4, largo - n);
      carga.set(b.subarray(desde, desde + cuanto), n);
      n += cuanto;
    }
    return carga;
  }

  // Último varint leído: Number si cabe exacto, BigInt si no.
  let leido = 0;
  const MAX_EXACTO = BigInt(Number.MAX_SAFE_INTEGER);
  const MIN64 = -(2n ** 63n);
  const MAX64 = 2n ** 63n - 1n;
  const exacto = (g) => (g >= -MAX_EXACTO && g <= MAX_EXACTO ? Number(g) : g);

  // Un varint de SQLite (1 a 9 bytes) desde b[i], sin pasar de fin. Devuelve dónde termina.
  function varint(b, i, fin) {
    let v = 0;
    for (let n = 0; n < 7; n++) {
      if (i >= fin) throw falla("danado");
      const x = b[i++];
      v = v * 128 + (x & 0x7f);
      if (x < 0x80) {
        leido = v;
        return i;
      }
    }
    if (i >= fin) throw falla("danado");
    const x = b[i++];
    let g = (BigInt(v) << 7n) | BigInt(x & 0x7f);
    if (x >= 0x80) {
      if (i >= fin) throw falla("danado");
      g = (g << 8n) | BigInt(b[i++]);
    }
    leido = exacto(BigInt.asIntN(64, g));
    return i;
  }

  const LARGOS = [0, 1, 2, 3, 4, 6, 8, 8, 0, 0];

  // Una fila guardada: una cabecera con el tipo de cada valor y luego los valores.
  // Los deja en valores y devuelve cuántos trae (las filas de antes de un ALTER TABLE traen menos).
  function registro(b, inicio, largo, valores, maximo) {
    const fin = inicio + largo;
    let i = varint(b, inicio, fin);
    const tamCabecera = leido;
    if (typeof tamCabecera !== "number" || tamCabecera < i - inicio || tamCabecera > largo) {
      throw falla("danado");
    }
    const finCabecera = inicio + tamCabecera;
    let d = finCabecera;
    let n = 0;
    while (i < finCabecera) {
      i = varint(b, i, finCabecera);
      const tipo = leido;
      if (n >= maximo || typeof tipo !== "number" || tipo < 0 || tipo === 10 || tipo === 11) {
        throw falla("danado");
      }
      const tam = tipo >= 12 ? Math.floor((tipo - 12) / 2) : LARGOS[tipo];
      if (d + tam > fin) throw falla("danado");
      valores[n++] = valor(b, d, tipo, tam);
      d += tam;
    }
    return n;
  }

  function valor(b, i, tipo, tam) {
    switch (tipo) {
      case 0: return null;
      case 1: return (b[i] << 24) >> 24;
      case 2: return ((b[i] << 24) >> 16) | b[i + 1];
      case 3: return ((b[i] << 24) >> 8) | (b[i + 1] << 8) | b[i + 2];
      case 4: return (b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3];
      case 5: return (((b[i] << 24) >> 16) | b[i + 1]) * 0x100000000 + u32(b, i + 2);
      case 6: return entero8(b, i);
      case 7: return real(b, i);
      case 8: return 0;
      case 9: return 1;
      default: return tipo % 2 === 0 ? b.slice(i, i + tam) : texto(b, i, tam);
    }
  }

  // Entero de 64 bits con signo: Number si cabe exacto, BigInt si no.
  function entero8(b, i) {
    const alto = (b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3];
    const bajo = u32(b, i + 4);
    if ((alto > -0x200000 && alto < 0x200000) || (alto === -0x200000 && bajo !== 0)) {
      return alto * 0x100000000 + bajo;
    }
    return (BigInt(alto) << 32n) | BigInt(bajo);
  }

  const ocho = new DataView(new ArrayBuffer(8));

  function real(b, i) {
    for (let k = 0; k < 8; k++) ocho.setUint8(k, b[i + k]);
    return ocho.getFloat64(0);
  }

  function texto(b, i, tam) {
    try {
      return deUtf8.decode(b.subarray(i, i + tam));
    } catch (e) {
      throw falla("danado", e);
    }
  }

  function leerTabla(base, tabla) {
    const { columnas, ipk } = tabla;
    const valores = new Array(columnas.length);
    const filas = [];
    recorrer(base, tabla.raiz, (b, inicio, largo, rowid) => {
      const n = registro(b, inicio, largo, valores, columnas.length);
      const fila = {};
      for (let c = 0; c < columnas.length; c++) {
        const col = columnas[c];
        let v;
        if (c === ipk) v = rowid;
        else if (c < n) v = valores[c];
        else v = col.defecto instanceof Uint8Array ? col.defecto.slice() : col.defecto;
        if (typeof v === "bigint") {
          // En una columna REAL, SQLite guarda como entero el número sin decimales.
          if (col.afinidad !== "real") throw falla("numero");
          v = Number(v);
        }
        poner(fila, col.nombre, v);
      }
      filas.push(fila);
    });
    return filas;
  }

  // obj[clave] = v, también cuando la clave es "__proto__".
  function poner(obj, clave, v) {
    if (clave === "__proto__") {
      Object.defineProperty(obj, clave, { value: v, enumerable: true, writable: true, configurable: true });
    } else {
      obj[clave] = v;
    }
  }

  // sqlite_schema, en la página 1: tipo, nombre, tabla, página raíz y el CREATE.
  function leerEsquema(base) {
    const tablas = [];
    const v = new Array(5);
    recorrer(base, 1, (b, inicio, largo) => {
      if (registro(b, inicio, largo, v, 5) !== 5) throw falla("danado");
      const [tipo, nombre, , raiz, sql] = v;
      if (tipo !== "table") return;
      if (typeof nombre !== "string" || typeof raiz !== "number" || typeof sql !== "string") {
        throw falla("danado");
      }
      if (nombre.slice(0, 7).toLowerCase() === "sqlite_") return;  // tablas internas de SQLite
      if (raiz === 0) {
        if (/^\s*CREATE\s+VIRTUAL\s/i.test(sql)) return;  // tabla virtual: no guarda filas propias
        throw falla("danado");
      }
      tablas.push({ nombre, raiz, ...definicion(sql) });
    });
    return tablas;
  }

  // -------------------------------------------------------------------------
  // Esquema: las columnas de cada tabla, leídas de su CREATE TABLE
  // -------------------------------------------------------------------------

  // Palabras con las que empieza lo que sigue al tipo de una columna.
  const RESTRICCIONES = new Set(["CONSTRAINT", "PRIMARY", "NOT", "NULL", "UNIQUE", "CHECK",
    "DEFAULT", "COLLATE", "REFERENCES", "GENERATED", "AS"]);
  // Palabras con las que empieza una restricción de la tabla, después de las columnas.
  const DE_TABLA = new Set(["CONSTRAINT", "PRIMARY", "UNIQUE", "CHECK", "FOREIGN"]);

  const palabra = (x) => (x && x.t === "n" && !x.citado ? x.v.toUpperCase() : "");

  function definicion(sql) {
    const f = fichas(sql);
    const abre = f.findIndex((x) => x.t === "(");
    if (abre < 0) throw falla("danado");
    const { partes, cierra } = separar(f, abre);
    const columnas = [];
    let pkTabla = null;
    for (const parte of partes) {
      if (!parte.length) throw falla("danado");
      if (DE_TABLA.has(palabra(parte[0]))) pkTabla = clavePrimaria(parte) ?? pkTabla;
      else columnas.push(columna(parte));
    }
    if (!columnas.length) throw falla("danado");
    // WITHOUT ROWID guarda la tabla de otra forma; la 1.4 no las usa.
    if (f.slice(cierra + 1).some((x) => palabra(x) === "WITHOUT")) throw falla("formato");
    return { columnas, ipk: aliasRowid(columnas, pkTabla) };
  }

  function columna(p) {
    if (p[0].t !== "n" && p[0].t !== "s") throw falla("danado");
    let i = 1;
    const tipo = [];
    while (i < p.length && (p[i].t === "s" || (p[i].t === "n" && !RESTRICCIONES.has(palabra(p[i]))))) {
      tipo.push(p[i++].v);
    }
    if (tipo.length && i < p.length && p[i].t === "(") {  // VARCHAR(20), DECIMAL(10, 2)
      const j = cierre(p, i);
      tipo.push(p.slice(i, j + 1).map((x) => x.v).join(""));
      i = j + 1;
    }
    const col = { nombre: p[0].v, tipo: tipo.join(" "), pk: false, pkDesc: false, literal: null };
    for (; i < p.length; i++) {
      const w = palabra(p[i]);
      if (p[i].t === "(") {
        i = cierre(p, i);
      } else if (w === "PRIMARY") {
        col.pk = true;
        col.pkDesc = palabra(p[i + 2]) === "DESC";
      } else if (w === "DEFAULT" && palabra(p[i - 1]) !== "SET") {  // no ON DELETE SET DEFAULT
        const r = literal(p, i + 1, false);
        col.literal = r.literal;
        i = r.sigue - 1;
      } else if (w === "AS" || w === "GENERATED") {
        throw falla("formato");  // columna calculada: no va guardada en la fila
      }
    }
    col.afinidad = afinidad(col.tipo);
    col.defecto = defecto(col.literal, col.afinidad);
    return col;
  }

  // La columna INTEGER PRIMARY KEY es el rowid mismo: en la fila va vacía.
  // (Con PRIMARY KEY DESC en la columna no lo es; en la tabla, sí.)
  function aliasRowid(columnas, pkTabla) {
    const esEntero = (c) => c.tipo.toUpperCase() === "INTEGER";
    if (pkTabla !== null) {
      const k = columnas.findIndex((c) => c.nombre.toLowerCase() === pkTabla.toLowerCase());
      return k >= 0 && esEntero(columnas[k]) ? k : -1;
    }
    return columnas.findIndex((c) => c.pk && !c.pkDesc && esEntero(c));
  }

  // PRIMARY KEY (columna) de la tabla: el nombre si es una sola columna; undefined si no es PRIMARY KEY.
  function clavePrimaria(p) {
    const i = palabra(p[0]) === "CONSTRAINT" ? 2 : 0;
    if (palabra(p[i]) !== "PRIMARY") return undefined;
    const abre = p.findIndex((x, k) => k > i && x.t === "(");
    if (abre < 0) throw falla("danado");
    const { partes } = separar(p, abre);
    const x = partes.length === 1 ? partes[0][0] : null;
    return x && (x.t === "n" || x.t === "s") ? x.v : null;
  }

  // Las reglas de afinidad de SQLite, según el tipo escrito.
  function afinidad(tipo) {
    const t = tipo.toUpperCase();
    if (t.includes("INT")) return "entero";
    if (t.includes("CHAR") || t.includes("CLOB") || t.includes("TEXT")) return "texto";
    if (t.includes("BLOB") || t === "") return "ninguna";
    if (t.includes("REAL") || t.includes("FLOA") || t.includes("DOUB")) return "real";
    return "numerica";
  }

  // El valor de DEFAULT que empieza en p[i]: { literal, sigue }. Una expresión da literal null.
  function literal(p, i, dentro) {
    const x = p[i];
    if (!x) throw falla("danado");
    if (x.t === "(") {
      const j = cierre(p, i);
      const r = j > i + 1 ? literal(p.slice(i + 1, j), 0, true) : { literal: null, sigue: 0 };
      return { literal: r.sigue === j - i - 1 ? r.literal : null, sigue: j + 1 };
    }
    if (x.t === "o" && (x.v === "-" || x.v === "+") && p[i + 1] && p[i + 1].t === "#") {
      return { literal: { t: "#", v: p[i + 1].v, menos: x.v === "-" }, sigue: i + 2 };
    }
    if (x.t === "#") return { literal: { t: "#", v: x.v, menos: false }, sigue: i + 1 };
    if (x.t === "s" || x.t === "x") return { literal: { t: x.t, v: x.v }, sigue: i + 1 };
    const w = palabra(x);
    if (w === "TRUE" || w === "FALSE") return { literal: { t: "b", v: w === "TRUE" ? 1 : 0 }, sigue: i + 1 };
    // DEFAULT palabra: SQLite la toma como texto. Entre paréntesis sería una expresión.
    if (x.t === "n" && w !== "NULL" && !w.startsWith("CURRENT_") && !dentro) {
      return { literal: { t: "s", v: x.v }, sigue: i + 1 };
    }
    return { literal: null, sigue: i + 1 };
  }

  // Lo que SQLite da por una columna que la fila no trae: su DEFAULT, con la afinidad de la columna.
  function defecto(lit, af) {
    if (!lit) return null;
    if (lit.t === "x") return lit.v;
    if (lit.t === "b") return af === "texto" ? String(lit.v) : lit.v;
    if (lit.t === "s") return af === "texto" || af === "ninguna" ? lit.v : numerico(lit.v);
    const escrito = lit.v.replace(/_/g, "");
    const entero = enteroLiteral(escrito, lit.menos);
    if (entero !== null) return af === "texto" ? entero.toString() : exacto(entero);
    const conSigno = (lit.menos ? "-" : "") + escrito;
    return af === "texto" ? conSigno : Number(conSigno);
  }

  // Un entero escrito en decimal o hexadecimal, como BigInt; null si no es entero o no cabe en 64 bits.
  function enteroLiteral(escrito, menos) {
    let g;
    if (/^0x[0-9a-f]{1,16}$/i.test(escrito)) g = BigInt.asIntN(64, BigInt(escrito));
    else if (/^[0-9]+$/.test(escrito)) g = BigInt(escrito);
    else return null;
    if (menos) g = -g;
    return g >= MIN64 && g <= MAX64 ? g : null;
  }

  // Texto en una columna numérica: si es un número escrito, SQLite lo guarda como número.
  function numerico(s) {
    const t = s.trim();
    if (/^[+-]?[0-9]+$/.test(t)) {
      const g = BigInt(t.replace(/^\+/, ""));
      return g >= MIN64 && g <= MAX64 ? exacto(g) : Number(t);
    }
    // Sin repeticiones que se pisen: con miles de dígitos no se queda pensando.
    return /^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:e[+-]?[0-9]+)?$/i.test(t) ? Number(t) : s;
  }

  // Lo que hay entre el paréntesis f[abre] y el que lo cierra, separado por las comas de ese nivel.
  function separar(f, abre) {
    const partes = [];
    let actual = [];
    let nivel = 0;
    for (let i = abre + 1; i < f.length; i++) {
      const x = f[i];
      if (x.t === ")" && nivel === 0) {
        partes.push(actual);
        return { partes, cierra: i };
      }
      if (x.t === "," && nivel === 0) {
        partes.push(actual);
        actual = [];
        continue;
      }
      if (x.t === "(") nivel++;
      if (x.t === ")") nivel--;
      actual.push(x);
    }
    throw falla("danado");
  }

  // Dónde se cierra el paréntesis que abre en p[i].
  function cierre(p, i) {
    let nivel = 0;
    for (let k = i; k < p.length; k++) {
      if (p[k].t === "(") nivel++;
      else if (p[k].t === ")" && --nivel === 0) return k;
    }
    throw falla("danado");
  }

  const NUMERO = /0x[0-9a-f_]+|[0-9_]*(?:\.[0-9_]*)?(?:e[+-]?[0-9_]+)?/iy;
  const NOMBRE = /[A-Za-z0-9_$\u0080-\uffff]+/y;

  // Corta el SQL en fichas: nombres ("n"), textos ("s"), números ("#"), blobs ("x"),
  // paréntesis, comas y otros signos ("o"). Salta los comentarios.
  function fichas(sql) {
    const f = [];
    let i = 0;
    while (i < sql.length) {
      const c = sql[i];
      const sig = sql[i + 1] || "";
      if (/\s/.test(c)) {
        i++;
      } else if (c === "-" && sig === "-") {
        i = hasta(sql, "\n", i + 2);
      } else if (c === "/" && sig === "*") {
        i = hasta(sql, "*/", i + 2);
      } else if (c === "'") {
        i = entreComillas(sql, i, "s", f);
      } else if (c === '"' || c === "`") {
        i = entreComillas(sql, i, "n", f);
      } else if (c === "[") {
        const j = sql.indexOf("]", i);
        if (j < 0) throw falla("danado");
        f.push({ t: "n", v: sql.slice(i + 1, j), citado: true });
        i = j + 1;
      } else if ((c === "x" || c === "X") && sig === "'") {
        i = entreComillas(sql, i + 1, "x", f);
      } else if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(sig))) {
        NUMERO.lastIndex = i;
        NUMERO.test(sql);
        f.push({ t: "#", v: sql.slice(i, NUMERO.lastIndex) });
        i = NUMERO.lastIndex;
      } else if (/[A-Za-z_\u0080-\uffff]/.test(c)) {
        NOMBRE.lastIndex = i;
        NOMBRE.test(sql);
        f.push({ t: "n", v: sql.slice(i, NOMBRE.lastIndex), citado: false });
        i = NOMBRE.lastIndex;
      } else {
        f.push({ t: c === "(" || c === ")" || c === "," ? c : "o", v: c });
        i++;
      }
    }
    return f;
  }

  function hasta(sql, marca, desde) {
    const j = sql.indexOf(marca, desde);
    return j < 0 ? sql.length : j + marca.length;
  }

  // Lo que va entre comillas desde sql[i]; la comilla repetida ('' o "") vale por una.
  function entreComillas(sql, i, t, f) {
    const q = sql[i];
    let v = "";
    let desde = i + 1;
    for (;;) {
      const j = sql.indexOf(q, desde);
      if (j < 0) throw falla("danado");
      v += sql.slice(desde, j);
      if (sql[j + 1] !== q) {
        f.push(t === "x" ? { t, v: deHex(v) } : { t, v, citado: true });
        return j + 1;
      }
      v += q;
      desde = j + 2;
    }
  }

  function deHex(h) {
    if (h.length % 2 || /[^0-9a-f]/i.test(h)) throw falla("danado");
    const r = new Uint8Array(h.length / 2);
    for (let k = 0; k < r.length; k++) r[k] = parseInt(h.slice(2 * k, 2 * k + 2), 16);
    return r;
  }

  // -------------------------------------------------------------------------
  // Zip: armar
  // -------------------------------------------------------------------------

  function armarZip(archivos) {
    try {
      return armar(archivos);
    } catch (e) {
      if (propia(e)) throw e;
      throw falla("grande", e);  // sobre todo: no hubo memoria para el zip
    }
  }

  function armar(archivos) {
    if (!Array.isArray(archivos)) throw falla("datos");
    const ahora = fechaDos(new Date());
    const vistos = new Set();
    const partes = archivos.map((a) => {
      if (!a || !rutaValida(a.nombre) || vistos.has(a.nombre)) throw falla("nombre");
      vistos.add(a.nombre);
      const nombre = aUtf8.encode(a.nombre);
      const datos = bytesDe(a.datos);
      if (!datos) throw falla("datos");
      if (nombre.length > 0xffff) throw falla("nombre");
      return { nombre, datos, crc: crc32(datos), local: 0 };
    });
    let tamLocales = 0;
    let tamIndice = 0;
    for (const p of partes) {
      p.local = tamLocales;
      tamLocales += 30 + p.nombre.length + p.datos.length;
      tamIndice += 46 + p.nombre.length;
    }
    // Sin zip64: hasta 65.534 archivos y 4 GB.
    if (partes.length > 0xfffe || tamLocales + tamIndice + 22 > 0xffffffff) throw falla("grande");
    const zip = new Uint8Array(tamLocales + tamIndice + 22);
    const v = new DataView(zip.buffer);
    let i = 0;
    for (const p of partes) {
      v.setUint32(i, 0x04034b50, true);
      cabecera(v, i + 4, p, ahora);
      v.setUint16(i + 26, p.nombre.length, true);
      zip.set(p.nombre, i + 30);
      zip.set(p.datos, i + 30 + p.nombre.length);
      i += 30 + p.nombre.length + p.datos.length;
    }
    for (const p of partes) {
      v.setUint32(i, 0x02014b50, true);
      v.setUint16(i + 4, 20, true);  // hecho en MS-DOS (como Windows), zip 2.0
      cabecera(v, i + 6, p, ahora);
      v.setUint16(i + 28, p.nombre.length, true);
      v.setUint32(i + 42, p.local, true);
      zip.set(p.nombre, i + 46);
      i += 46 + p.nombre.length;
    }
    v.setUint32(i, 0x06054b50, true);
    v.setUint16(i + 8, partes.length, true);
    v.setUint16(i + 10, partes.length, true);
    v.setUint32(i + 12, tamIndice, true);
    v.setUint32(i + 16, tamLocales, true);
    return zip;
  }

  // Lo que comparten las dos cabeceras de cada archivo: de "versión necesaria" a los tamaños.
  function cabecera(v, i, p, ahora) {
    v.setUint16(i, 20, true);  // versión necesaria: 2.0
    v.setUint16(i + 2, 0x0800, true);  // nombre en UTF-8
    v.setUint16(i + 4, 0, true);  // guardado tal cual, sin comprimir
    v.setUint16(i + 6, ahora.hora, true);
    v.setUint16(i + 8, ahora.fecha, true);
    v.setUint32(i + 10, p.crc, true);
    v.setUint32(i + 14, p.datos.length, true);
    v.setUint32(i + 18, p.datos.length, true);
  }

  // Fecha y hora como las guarda el zip: las de MS-DOS, en hora local y de 2 en 2 segundos.
  function fechaDos(d) {
    const anio = Math.min(Math.max(d.getFullYear(), 1980), 2107);
    return {
      fecha: ((anio - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
      hora: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    };
  }

  const Respaldo = Object.freeze({ leer, armarZip });
  globalThis.Respaldo = Respaldo;
  if (typeof module !== "undefined" && module && module.exports) module.exports = Respaldo;
})();
