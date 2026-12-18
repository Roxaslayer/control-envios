/* Control de envíos · los datos de la nube en un archivo, y de un archivo a la nube. Lo usa la página (app.js) y lo
   prueban las pruebas de la nube (nube/prueba.js).

   pedir(metodo, ruta, cuerpo): lo pone quien llama. Pide al servidor y devuelve lo que contesta: un objeto si es JSON
     y, si no, los bytes (Uint8Array). Si el servidor dice que no, lanza un Error con el motivo y su `status`.
     cuerpo: un objeto (va como JSON) o los bytes de una foto (va como image/jpeg).
   avance({ paso, hechos, total }): para mostrar cómo va. paso: el nombre de una tabla o «fotos».

   await Traer.subir(datos, huella, pedir, avance): trae a la nube los datos de la versión de la PC (su respaldo) o de
     un respaldo de la nube.
     datos: lo que da Respaldo.leer ({ tablas, fotos }).
     huella: el SHA-256 del archivo (64 letras hex). Si se corta, con el mismo archivo se sigue donde quedó.
     Devuelve { estado, sinFoto }: lo que contestó el servidor al terminar y cuántas fotos no venían en el archivo.

   Traer.revisar(datos): lanza un Error con el motivo si el archivo no sirve para traerlo; si sirve, devuelve cuántos
     envíos y fotos trae.

   await Traer.respaldar(pedir, armarZip, avance): el respaldo de la nube (solo la administración). Pide cada tabla por
     partes y cada foto, también las quitadas, y arma el zip con armarZip (Respaldo.armarZip): «datos.json» y la
     carpeta «fotos». Devuelve { zip, faltan }: los bytes y cuántas fotos ya no estaban en el depósito. */
(function () {
  "use strict";

  /* Partes chicas: cada pedido a la nube tiene que terminar en muy poco tiempo de cálculo. */
  const MAX_FILAS = 100;
  const MAX_BYTES = 300 * 1024;
  const TABLAS = ["envios", "cobros", "tasas", "bitacora"];

  const lista = (t, n) => (t && Array.isArray(t[n]) ? t[n] : []);

  function revisar(datos) {
    const t = datos && datos.tablas;
    if (!t || !Array.isArray(t.envios) || !Array.isArray(t.empresas)) {
      throw new Error("Ese archivo no es un respaldo de Control de envíos.");
    }
    if (!Array.isArray(t.cobros)) {
      throw new Error("Ese respaldo es de una versión anterior a la 1.4. Pasa primero la PC a la versión 1.4 y saca el respaldo otra vez.");
    }
    const fotos = lista(t, "fotos").filter((f) => f && datos.fotos && datos.fotos.has(f.archivo));
    return { envios: t.envios.length, fotos: fotos.length };
  }

  /* Las filas en grupos de hasta MAX_FILAS filas y MAX_BYTES de texto. */
  function grupos(filas) {
    const enc = new TextEncoder(), sale = [];
    let g = [], n = 0;
    for (const f of filas) {
      const t = enc.encode(JSON.stringify(f)).length + 1;
      if (g.length && (g.length >= MAX_FILAS || n + t > MAX_BYTES)) {
        sale.push(g);
        g = [];
        n = 0;
      }
      g.push(f);
      n += t;
    }
    if (g.length) sale.push(g);
    return sale;
  }

  async function subir(datos, huella, pedir, avance) {
    revisar(datos);
    const t = datos.tablas, aviso = typeof avance === "function" ? avance : () => {};
    const ajustes = {};
    for (const r of lista(t, "ajustes")) if (r && typeof r.clave === "string") ajustes[r.clave] = r.valor;
    let maxBitacora = 0;
    for (const r of lista(t, "bitacora")) if (r && Number.isSafeInteger(r.id) && r.id > maxBitacora) maxBitacora = r.id;
    const todas = lista(t, "fotos").filter((f) => f && typeof f.archivo === "string");
    const fotos = todas.filter((f) => datos.fotos && datos.fotos.has(f.archivo));

    // Primero las empresas y las personas (sin el PIN: cada persona recibe uno nuevo en la nube)
    await pedir("POST", "/api/importar/inicio", {
      huella,
      empresas: lista(t, "empresas").map((e) => ({ id: e.id, nombre: e.nombre, orden: e.orden })),
      personas: lista(t, "personas").map((p) => ({ id: p.id, nombre: p.nombre, rol: p.rol, activo: p.activo, creado: p.creado })),
      ajustes: { oficina: ajustes.oficina, dias_retirar: ajustes.dias_retirar },
      max_bitacora: maxBitacora,
      envios: t.envios.length,
      fotos: fotos.length,
    });
    for (const tabla of TABLAS) {
      const filas = lista(t, tabla);
      let hechos = 0;
      aviso({ paso: tabla, hechos, total: filas.length });
      for (const g of grupos(filas)) {
        await pedir("POST", "/api/importar/filas", { huella, tabla, filas: g });
        hechos += g.length;
        aviso({ paso: tabla, hechos, total: filas.length });
      }
    }
    // Las fotos de una en una. Las que ya llegaron en un intento anterior no se mandan otra vez.
    const estado = await pedir("GET", "/api/importar");
    const listas = new Set((estado && estado.fotos_listas) || []);
    let hechas = 0;
    aviso({ paso: "fotos", hechos: 0, total: fotos.length });
    for (const f of fotos) {
      if (!listas.has(f.id)) {
        const q = new URLSearchParams({
          huella, id: String(f.id), envio_id: String(f.envio_id), clase: String(f.clase), archivo: f.archivo,
          clave: String(f.clave), persona_id: f.persona_id === null || f.persona_id === undefined ? "" : String(f.persona_id),
          subida: f.subida ? String(f.subida) : "", descartada: f.descartada ? "1" : "0",
        });
        await pedir("POST", "/api/importar/foto?" + q.toString(), datos.fotos.get(f.archivo), "image/jpeg");
      }
      hechas += 1;
      aviso({ paso: "fotos", hechos: hechas, total: fotos.length });
    }
    const fin = await pedir("POST", "/api/importar/fin", { huella });
    return { estado: fin && fin.estado, sinFoto: todas.length - fotos.length };
  }

  async function respaldar(pedir, armarZip, avance) {
    const aviso = typeof avance === "function" ? avance : () => {};
    const m = await pedir("GET", "/api/respaldo");
    const tablas = {};
    for (const [nombre, total] of Object.entries(m.tablas)) {
      const filas = [];
      let desde = 0;
      aviso({ paso: nombre, hechos: 0, total });
      for (;;) {
        const r = await pedir("GET", "/api/respaldo?tabla=" + encodeURIComponent(nombre) + "&desde=" + desde);
        for (const f of r.filas) filas.push(f);
        aviso({ paso: nombre, hechos: filas.length, total });
        if (r.siguiente === null || r.siguiente === undefined) break;
        desde = r.siguiente;
      }
      tablas[nombre] = filas;
    }
    const archivos = [{
      nombre: "datos.json",
      datos: JSON.stringify({ sistema: "Control de envíos", version: m.version, momento: m.momento, oficina: m.oficina, tablas }),
    }];
    const fotos = tablas.fotos || [];
    let faltan = 0, hechas = 0;
    aviso({ paso: "fotos", hechos: 0, total: fotos.length });
    for (const f of fotos) {
      try {
        archivos.push({ nombre: "fotos/" + f.archivo, datos: await pedir("GET", "/api/fotos/" + f.id + "?respaldo=1") });
      } catch (e) {
        // Una foto que ya no está en el depósito no frena el respaldo; cualquier otro problema, sí
        if (!e || e.status !== 404) throw e;
        faltan += 1;
      }
      hechas += 1;
      aviso({ paso: "fotos", hechos: hechas, total: fotos.length });
    }
    return { zip: armarZip(archivos), faltan };
  }

  /* El SHA-256 de los bytes del archivo, en hex. */
  async function huellaDe(bytes) {
    const d = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
  }

  const Traer = Object.freeze({ subir, revisar, respaldar, huellaDe });
  globalThis.Traer = Traer;
  if (typeof module === "object" && module && module.exports) module.exports = Traer;
})();
