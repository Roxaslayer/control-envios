"use strict";

// ---------------------------------------------------------------------------
// Códigos QR que dibuja la página, sin librerías
// ---------------------------------------------------------------------------
// En la versión para PC el QR lo dibujaba el servidor con segno (Python). En
// la nube lo dibuja la página: el enlace para autorizar un teléfono
// (https://.../#equipo=ABCD-2345) y la dirección del sistema.
//
// Sigue la norma ISO/IEC 18004:2015 en lo que hace falta aquí: modo byte con
// el texto en UTF-8 (sin cabecera ECI), niveles de corrección L, M, Q y H y
// versiones 1 a 40.
//
//   QR.matriz(texto, { nivel, version, mascara }) da { version, mascara, filas }:
//     filas es una lista por fila, con 1 en los módulos oscuros y sin margen.
//     Sin version usa la menor en la que cabe; sin mascara, la de menor puntaje.
//   QR.svg(texto, { nivel, borde, oscuro, claro, etiqueta }) da el dibujo.
//
// Nada de eval ni new Function: la política de contenido no los deja correr.
// nube/prueba-qr.mjs lo compara módulo por módulo con segno.

(function (raiz) {
  const DEMASIADO_LARGO = "El texto es demasiado largo para un código QR.";
  const NIVELES = ["L", "M", "Q", "H"];

  // Tabla 9 de la norma, versiones 1 a 40: palabras de corrección por bloque...
  const CORRECCION = {
    L: [7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28,
      28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
    M: [10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26,
      26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28],
    Q: [13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30,
      28, 30, 30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
    H: [17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28,
      30, 24, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  };
  // ...y cuántos bloques lleva.
  const BLOQUES = {
    L: [1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8,
      8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
    M: [1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16,
      17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49],
    Q: [1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20,
      23, 23, 25, 27, 29, 34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68],
    H: [1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25,
      25, 34, 30, 32, 35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81],
  };
  // Bits del nivel en la información de formato.
  const BITS_NIVEL = { L: 1, M: 0, Q: 3, H: 2 };
  // Máscaras de datos (tabla 10): f es la fila y c la columna.
  const MASCARAS = [
    (f, c) => (f + c) % 2 === 0,
    (f) => f % 2 === 0,
    (f, c) => c % 3 === 0,
    (f, c) => (f + c) % 3 === 0,
    (f, c) => (Math.floor(f / 2) + Math.floor(c / 3)) % 2 === 0,
    (f, c) => ((f * c) % 2) + ((f * c) % 3) === 0,
    (f, c) => (((f * c) % 2) + ((f * c) % 3)) % 2 === 0,
    (f, c) => (((f + c) % 2) + ((f * c) % 3)) % 2 === 0,
  ];

  // -------------------------------------------------------------------------
  // Opciones y capacidad
  // -------------------------------------------------------------------------

  function leerNivel(nivel) {
    const n = String(nivel).toUpperCase();
    if (!NIVELES.includes(n)) throw new Error("El nivel de corrección debe ser L, M, Q o H.");
    return n;
  }

  function leerMascara(mascara) {
    if (mascara == null) return null;
    if (!(Number.isInteger(mascara) && mascara >= 0 && mascara <= 7)) {
      throw new Error("La máscara debe ser un número entero del 0 al 7.");
    }
    return mascara;
  }

  // UTF-8 a mano, para no depender de TextEncoder. Una mitad suelta de un par
  // sustituto (medio emoji) va como U+FFFD, igual que con TextEncoder.
  function utf8(texto) {
    const bytes = [];
    for (const letra of texto) {
      let p = letra.codePointAt(0);
      if (p >= 0xd800 && p <= 0xdfff) p = 0xfffd;
      if (p < 0x80) bytes.push(p);
      else if (p < 0x800) bytes.push(0xc0 | (p >> 6), 0x80 | (p & 0x3f));
      else if (p < 0x10000) bytes.push(0xe0 | (p >> 12), 0x80 | ((p >> 6) & 0x3f), 0x80 | (p & 0x3f));
      else bytes.push(0xf0 | (p >> 18), 0x80 | ((p >> 12) & 0x3f), 0x80 | ((p >> 6) & 0x3f), 0x80 | (p & 0x3f));
    }
    return bytes;
  }

  // Módulos para datos y corrección: el cuadro entero menos los patrones de
  // posición con su separador, la sincronía, el formato y el módulo oscuro;
  // luego la alineación (sin lo que comparte con la sincronía) y la versión.
  function modulosLibres(version) {
    let libres = (16 * version + 128) * version + 64;
    if (version >= 2) {
      const n = Math.floor(version / 7) + 2;
      libres -= (25 * n - 10) * n - 55;
      if (version >= 7) libres -= 36;
    }
    return libres;
  }

  function palabrasTotales(version) {
    return Math.floor(modulosLibres(version) / 8);
  }

  // Palabras de datos que caben en la versión con ese nivel.
  function capacidad(version, nivel) {
    return palabrasTotales(version) - CORRECCION[nivel][version - 1] * BLOQUES[nivel][version - 1];
  }

  // Modo (4 bits), cuántos bytes son (8 bits hasta la versión 9, 16 después) y los bytes.
  function cabe(bytes, version, nivel) {
    return 4 + (version < 10 ? 8 : 16) + bytes.length * 8 <= capacidad(version, nivel) * 8;
  }

  function elegirVersion(bytes, nivel, pedida) {
    if (pedida != null && !(Number.isInteger(pedida) && pedida >= 1 && pedida <= 40)) {
      throw new Error("La versión debe ser un número entero del 1 al 40.");
    }
    if (!cabe(bytes, 40, nivel)) throw new Error(DEMASIADO_LARGO);
    if (pedida == null) {
      let version = 1;
      while (!cabe(bytes, version, nivel)) version++;
      return version;
    }
    if (!cabe(bytes, pedida, nivel)) {
      throw new Error(`El texto no cabe en un código QR de versión ${pedida} con el nivel ${nivel}.`);
    }
    return pedida;
  }

  // -------------------------------------------------------------------------
  // Palabras de datos y de corrección
  // -------------------------------------------------------------------------

  // Flujo de bits (7.4): modo byte (0100), cuántos bytes, los bytes, el
  // terminador (hasta 4 ceros), ceros solo si falta para completar el byte y,
  // si sobra lugar, las palabras de relleno 11101100 y 00010001 alternadas.
  // Ojo: segno 1.6.6 agrega un byte 00 de más cuando ya termina en byte
  // completo; la norma no lo pide.
  function codificar(bytes, version, nivel) {
    const cuantas = capacidad(version, nivel);
    const bits = [];
    const escribir = (valor, largo) => {
      for (let i = largo - 1; i >= 0; i--) bits.push((valor >>> i) & 1);
    };
    escribir(0b0100, 4);
    escribir(bytes.length, version < 10 ? 8 : 16);
    bytes.forEach((b) => escribir(b, 8));
    escribir(0, Math.min(4, cuantas * 8 - bits.length));
    escribir(0, (8 - (bits.length % 8)) % 8);
    const palabras = [];
    for (let i = 0; i < bits.length; i += 8) {
      palabras.push(bits.slice(i, i + 8).reduce((p, b) => (p << 1) | b, 0));
    }
    for (let k = 0; palabras.length < cuantas; k++) palabras.push(k % 2 ? 0x11 : 0xec);
    return palabras;
  }

  // Campo de Galois GF(256) con el polinomio x^8 + x^4 + x^3 + x^2 + 1.
  const EXP = new Uint8Array(510);
  const LOG = new Uint8Array(256);
  for (let i = 0, x = 1; i < 255; i++) {
    EXP[i] = EXP[i + 255] = x;
    LOG[x] = i;
    x = (x << 1) ^ (x & 0x80 ? 0x11d : 0);
  }

  function multiplicar(a, b) {
    return a && b ? EXP[LOG[a] + LOG[b]] : 0;
  }

  // Generador de Reed-Solomon de grado n: (x - a^0)(x - a^1)...(x - a^(n-1)),
  // de mayor a menor grado y sin el primer coeficiente, que siempre es 1.
  function generador(grado) {
    let g = [1];
    for (let i = 0; i < grado; i++) {
      const siguiente = new Array(g.length + 1).fill(0);
      g.forEach((coef, j) => {
        siguiente[j] ^= coef;
        siguiente[j + 1] ^= multiplicar(coef, EXP[i]);
      });
      g = siguiente;
    }
    return g.slice(1);
  }

  // Corrección de un bloque: el resto de dividir sus datos por el generador.
  function correccion(datos, gen) {
    const resto = new Array(gen.length).fill(0);
    datos.forEach((palabra) => {
      const factor = palabra ^ resto.shift();
      resto.push(0);
      gen.forEach((coef, i) => { resto[i] ^= multiplicar(coef, factor); });
    });
    return resto;
  }

  // Reparte los datos en bloques (primero los cortos), calcula la corrección
  // de cada uno y los intercala palabra por palabra (7.6).
  function intercalar(datos, version, nivel) {
    const cuantos = BLOQUES[nivel][version - 1];
    const porBloque = CORRECCION[nivel][version - 1];
    const total = palabrasTotales(version);
    const cortos = cuantos - (total % cuantos);
    const largoCorto = Math.floor(total / cuantos) - porBloque;
    const gen = generador(porBloque);
    const bloques = [];
    for (let b = 0, inicio = 0; b < cuantos; b++) {
      const parte = datos.slice(inicio, inicio + largoCorto + (b < cortos ? 0 : 1));
      inicio += parte.length;
      bloques.push({ datos: parte, correccion: correccion(parte, gen) });
    }
    const mensaje = [];
    for (let i = 0; i <= largoCorto; i++) {
      bloques.forEach((b) => { if (i < b.datos.length) mensaje.push(b.datos[i]); });
    }
    for (let i = 0; i < porBloque; i++) bloques.forEach((b) => mensaje.push(b.correccion[i]));
    return mensaje;
  }

  // -------------------------------------------------------------------------
  // Dibujo
  // -------------------------------------------------------------------------

  // Centros de los patrones de alineación (anexo E): el primero en 6, el
  // último a 7 módulos del borde y los demás repartidos a pasos pares.
  function centrosAlineacion(version) {
    if (version === 1) return [];
    const n = Math.floor(version / 7) + 2;
    const ultimo = version * 4 + 10;
    const paso = Math.floor((version * 8 + n * 3 + 5) / (n * 4 - 4)) * 2;
    const centros = [6];
    for (let i = n - 2; i >= 0; i--) centros.push(ultimo - i * paso);
    return centros;
  }

  // Sincronía: la fila 6 y la columna 6, alternando desde un oscuro.
  function sincronia(poner, tam) {
    for (let i = 0; i < tam; i++) {
      poner(6, i, i % 2 === 0);
      poner(i, 6, i % 2 === 0);
    }
  }

  // Posición: tres cuadros de 7x7 con un separador claro alrededor.
  function posicion(poner, tam) {
    for (const [cf, cc] of [[3, 3], [3, tam - 4], [tam - 4, 3]]) {
      for (let df = -4; df <= 4; df++) {
        for (let dc = -4; dc <= 4; dc++) {
          const f = cf + df;
          const c = cc + dc;
          const d = Math.max(Math.abs(df), Math.abs(dc));
          if (f >= 0 && f < tam && c >= 0 && c < tam) poner(f, c, d !== 2 && d !== 4);
        }
      }
    }
  }

  // Alineación: cuadros de 5x5, menos los tres que caerían sobre los de posición.
  function alineacion(poner, version) {
    const centros = centrosAlineacion(version);
    const ultimo = centros.length - 1;
    centros.forEach((cf, i) => centros.forEach((cc, j) => {
      if ((i === 0 && (j === 0 || j === ultimo)) || (i === ultimo && j === 0)) return;
      for (let df = -2; df <= 2; df++) {
        for (let dc = -2; dc <= 2; dc++) poner(cf + df, cc + dc, Math.max(Math.abs(df), Math.abs(dc)) !== 1);
      }
    }));
  }

  // Formato (dos copias), módulo oscuro y, de la versión 7 en adelante, los dos
  // bloques de versión: reservados y claros hasta el final, porque cada
  // máscara se mide sin ellos (así lo hace segno).
  function reservar(poner, tam, version) {
    for (let i = 0; i <= 8; i++) {
      if (i === 6) continue;
      poner(8, i, false);
      poner(i, 8, false);
    }
    for (let i = 0; i < 8; i++) {
      poner(8, tam - 1 - i, false);
      poner(tam - 1 - i, 8, false);
    }
    if (version < 7) return;
    for (let i = 0; i < 6; i++) {
      for (let k = 0; k < 3; k++) {
        poner(i, tam - 11 + k, false);
        poner(tam - 11 + k, i, false);
      }
    }
  }

  // Lo que no es de datos queda marcado en "fijo".
  function dibujarFijos(version) {
    const tam = version * 4 + 17;
    const modulos = Array.from({ length: tam }, () => new Uint8Array(tam));
    const fijo = Array.from({ length: tam }, () => new Uint8Array(tam));
    const poner = (f, c, oscuro) => {
      modulos[f][c] = oscuro ? 1 : 0;
      fijo[f][c] = 1;
    };
    sincronia(poner, tam);
    posicion(poner, tam);
    alineacion(poner, version);
    reservar(poner, tam, version);
    return { tam, modulos, fijo };
  }

  // Coloca el mensaje en zigzag (7.7.3): de dos en dos columnas, de derecha a
  // izquierda, subiendo y bajando, sin la columna 6. Los módulos que sobran al
  // final (de 0 a 7) quedan claros y la máscara los toca como a los demás.
  function colocar(base, palabras) {
    const { tam, modulos, fijo } = base;
    const total = palabras.length * 8;
    let i = 0;
    for (let derecha = tam - 1; derecha >= 1; derecha -= 2) {
      if (derecha === 6) derecha = 5;
      const subiendo = ((derecha + 1) & 2) === 0;
      for (let paso = 0; paso < tam; paso++) {
        const f = subiendo ? tam - 1 - paso : paso;
        for (let c = derecha; c >= derecha - 1; c--) {
          if (fijo[f][c]) continue;
          if (i < total) modulos[f][c] = (palabras[i >> 3] >> (7 - (i & 7))) & 1;
          i++;
        }
      }
    }
  }

  function enmascarar(base, mascara) {
    const regla = MASCARAS[mascara];
    return base.modulos.map((fila, f) => fila.map((v, c) => (base.fijo[f][c] || !regla(f, c) ? v : v ^ 1)));
  }

  // -------------------------------------------------------------------------
  // Puntaje de una máscara (7.8.3). Gana el menor; si empatan, la máscara de
  // número menor. Las cuatro reglas se leen como las lee segno.
  // -------------------------------------------------------------------------

  // N1: cada racha de 5 o más módulos iguales suma 3, y 1 más por módulo extra.
  function rachas(linea) {
    let puntos = 0;
    let largo = 1;
    for (let i = 1; i <= linea.length; i++) {
      if (i < linea.length && linea[i] === linea[i - 1]) {
        largo++;
      } else {
        if (largo >= 5) puntos += largo - 2;
        largo = 1;
      }
    }
    return puntos;
  }

  // N2: cada cuadro de 2x2 del mismo color suma 3 (los cuadros se solapan).
  function cuadros(filas) {
    let puntos = 0;
    for (let f = 1; f < filas.length; f++) {
      for (let c = 1; c < filas.length; c++) {
        const v = filas[f][c];
        if (v === filas[f][c - 1] && v === filas[f - 1][c] && v === filas[f - 1][c - 1]) puntos += 3;
      }
    }
    return puntos;
  }

  const PATRON = [1, 0, 1, 1, 1, 0, 1];

  function buscarPatron(linea, desde) {
    for (let i = desde; i + PATRON.length <= linea.length; i++) {
      let k = 0;
      while (k < PATRON.length && linea[i + k] === PATRON[k]) k++;
      if (k === PATRON.length) return i;
    }
    return -1;
  }

  // ¿Son claros los módulos de [desde, hasta)? Fuera del símbolo cuenta como claro.
  function claros(linea, desde, hasta) {
    for (let i = Math.max(desde, 0); i < Math.min(hasta, linea.length); i++) {
      if (linea[i]) return false;
    }
    return true;
  }

  // N3: oscuro, claro, tres oscuros, claro, oscuro (1:1:3:1:1) con 4 claros
  // antes o después suma 40. Si cuenta, se sigue buscando tras el patrón; si
  // no, desde su quinto módulo, por si empieza otro ahí.
  function parecidos(linea) {
    let puntos = 0;
    let i = buscarPatron(linea, 0);
    while (i !== -1) {
      let desde = i + PATRON.length;
      if (claros(linea, i - 4, i) || claros(linea, i + 7, i + 11)) puntos += 40;
      else desde = i + 4;
      i = buscarPatron(linea, desde);
    }
    return puntos;
  }

  // N4: 10 por cada 5 % entero que los oscuros se alejen del 50 %.
  function proporcion(filas) {
    let oscuros = 0;
    filas.forEach((fila) => fila.forEach((v) => { oscuros += v; }));
    const total = filas.length * filas.length;
    return 10 * Math.floor(Math.abs(oscuros * 20 - total * 10) / total);
  }

  function puntaje(filas) {
    const columna = new Uint8Array(filas.length);
    let puntos = cuadros(filas) + proporcion(filas);
    for (let i = 0; i < filas.length; i++) {
      for (let j = 0; j < filas.length; j++) columna[j] = filas[j][i];
      puntos += rachas(filas[i]) + rachas(columna) + parecidos(filas[i]) + parecidos(columna);
    }
    return puntos;
  }

  function mejorMascara(base) {
    let mejor = 0;
    let menor = Infinity;
    for (let m = 0; m < MASCARAS.length; m++) {
      const p = puntaje(enmascarar(base, m));
      if (p < menor) {
        menor = p;
        mejor = m;
      }
    }
    return mejor;
  }

  // -------------------------------------------------------------------------
  // Formato y versión
  // -------------------------------------------------------------------------

  // 15 bits (7.9): nivel y máscara, corrección BCH(15,5) y la máscara 101010000010010.
  function ponerFormato(filas, nivel, mascara) {
    const tam = filas.length;
    const datos = (BITS_NIVEL[nivel] << 3) | mascara;
    let resto = datos;
    for (let i = 0; i < 10; i++) resto = (resto << 1) ^ ((resto >>> 9) * 0x537);
    const bits = ((datos << 10) | resto) ^ 0x5412;
    const bit = (i) => (bits >>> i) & 1;
    for (let i = 0; i < 6; i++) filas[i][8] = bit(i);
    filas[7][8] = bit(6);
    filas[8][8] = bit(7);
    filas[8][7] = bit(8);
    for (let i = 9; i < 15; i++) filas[8][14 - i] = bit(i);
    for (let i = 0; i < 8; i++) filas[8][tam - 1 - i] = bit(i);
    for (let i = 8; i < 15; i++) filas[tam - 15 + i][8] = bit(i);
    filas[tam - 8][8] = 1;
  }

  // 18 bits (7.10), de la versión 7 en adelante: la versión y su corrección
  // BCH(18,6), en dos bloques de 6x3.
  function ponerVersion(filas, version) {
    if (version < 7) return;
    const tam = filas.length;
    let resto = version;
    for (let i = 0; i < 12; i++) resto = (resto << 1) ^ ((resto >>> 11) * 0x1f25);
    const bits = (version << 12) | resto;
    for (let i = 0; i < 18; i++) {
      const b = (bits >>> i) & 1;
      const a = tam - 11 + (i % 3);
      const c = Math.floor(i / 3);
      filas[c][a] = b;
      filas[a][c] = b;
    }
  }

  // -------------------------------------------------------------------------
  // Lo que usa la página
  // -------------------------------------------------------------------------

  function matriz(texto, { nivel = "M", version, mascara } = {}) {
    const n = leerNivel(nivel);
    const forzada = leerMascara(mascara);
    const bytes = utf8(String(texto ?? ""));
    const v = elegirVersion(bytes, n, version);
    const base = dibujarFijos(v);
    colocar(base, intercalar(codificar(bytes, v, n), v, n));
    const m = forzada ?? mejorMascara(base);
    const filas = enmascarar(base, m);
    ponerFormato(filas, n, m);
    ponerVersion(filas, v);
    return { version: v, mascara: m, filas: filas.map((fila) => Array.from(fila)) };
  }

  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));

  // Los oscuros de cada fila, de corrido, como rectángulos de un módulo de alto.
  function trazo(filas, borde) {
    let d = "";
    filas.forEach((fila, y) => {
      for (let x = 0; x < fila.length; x++) {
        if (!fila[x]) continue;
        const desde = x;
        while (x + 1 < fila.length && fila[x + 1]) x++;
        const largo = x - desde + 1;
        d += `M${desde + borde} ${y + borde}h${largo}v1h-${largo}z`;
      }
    });
    return d;
  }

  // Sin ancho ni alto: lo mide el CSS. Sin estilos en línea (la política de
  // contenido no los deja); solo atributos.
  function svg(texto, { nivel = "M", borde = 2, oscuro = "#0d2426", claro = "#f7f9f8", etiqueta = "Código QR" } = {}) {
    if (!(Number.isInteger(borde) && borde >= 0)) throw new Error("El borde debe ser un número entero de 0 o más.");
    const { filas } = matriz(texto, { nivel });
    const lado = filas.length + borde * 2;
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${lado} ${lado}" shape-rendering="crispEdges"`
      + ` role="img" aria-label="${esc(etiqueta)}">`
      + `<rect width="${lado}" height="${lado}" fill="${esc(claro)}"/>`
      + `<path fill="${esc(oscuro)}" d="${trazo(filas, borde)}"/></svg>`;
  }

  const QR = Object.freeze({ svg, matriz });
  raiz.QR = QR;
  if (typeof module !== "undefined" && module.exports) module.exports = QR;
})(globalThis);
