/* Control de envíos · la nube: las reglas de los envíos, el cobro, la tasa y la bitácora.

   Son las de server.py, una por una, con los mismos textos: la versión de la PC y la de la nube tienen que contestar
   lo mismo (lo comprueba «node nube/prueba.js --pc»). */
import { Rechazo, pyStrip, pySplit, pyLen, pyCorta, pyVerdad, pyInt, aCentavos, centavosTxt, fechaValida, hoy, ahoraDb, masDias, claveNombre } from "./base.js";

export const VERSION = "1.5";
export const TIPOS = ["salida", "entrada"];
export const ESTADOS = ["pendiente", "enviado", "en_oficina", "entregado", "devuelto"];
export const ESTADO_TXT = { pendiente: "Pendiente", enviado: "Enviado", en_oficina: "Por retirar", entregado: "Entregado", devuelto: "Devuelto" };
export const MONEDAS = ["USD", "Bs"];
export const FORMAS_PAGO = {
  "": "Sin indicar", efectivo: "Efectivo", pago_movil: "Pago móvil", transferencia: "Transferencia",
  punto: "Punto de venta", zelle: "Zelle", otro: "Otro",
};
export const ROLES = ["admin", "empleado"];
/* En el mismo orden que TEXT_FIELDS de server.py: el texto de la bitácora sale en ese orden. */
export const TEXT_FIELDS = [
  ["guia", 40], ["rem_nombre", 60], ["rem_apellido", 60], ["rem_cedula", 20], ["rem_cel", 20], ["destino", 80],
  ["rem_paquete", 300], ["des_nombre", 60], ["des_apellido", 60], ["des_cedula", 20], ["des_cel", 20],
  ["des_paquete", 300], ["notas", 500],
];
export const CAMPO_TXT = {
  empresa_id: "Empresa", tipo: "Tipo", fecha: "Fecha", guia: "Guía", estado: "Estado",
  moneda: "Moneda", forma_pago: "Forma de pago",
  rem_nombre: "Nombre del remitente", rem_apellido: "Apellido del remitente",
  rem_cedula: "Cédula del remitente", rem_cel: "Celular del remitente", destino: "Destino",
  cobro_destino: "Cobro a destino", rem_paquete: "Paquete (remitente)",
  monto_total: "Monto total", des_nombre: "Nombre del destinatario",
  des_apellido: "Apellido del destinatario", des_cedula: "Cédula del destinatario",
  des_cel: "Celular del destinatario", des_paquete: "Paquete (destinatario)",
  monto_cancelado: "Monto cancelado", notas: "Notas",
};
export const DIAS_RETIRAR = 7;
export const MAX_FOTOS_POR_ENVIO = 40;

const SEARCH_COLS = ["guia", "rem_nombre", "rem_apellido", "rem_cedula", "rem_cel", "des_nombre", "des_apellido", "des_cedula", "des_cel", "destino"];
const SEARCH_EXPR = "(" + SEARCH_COLS.map((c) => "e." + c).join("||' '||") + ")";
export const ENVIO_SELECT = "SELECT e.*, pc.nombre AS creado_por_nombre, pa.nombre AS actualizado_por_nombre, "
  + "(SELECT COUNT(*) FROM fotos f WHERE f.envio_id = e.id AND f.descartada = 0) AS fotos "
  + "FROM envios e LEFT JOIN personas pc ON pc.id = e.creado_por "
  + "LEFT JOIN personas pa ON pa.id = e.actualizado_por";

export const fullname = (n, a) => pyStrip([n, a].filter(Boolean).join(" "));

/* La persona que ya tiene ese nombre (comparado sin mayúsculas ni tildes escritas de otra forma), o null. */
export function personaConNombre(db, nombre, salvo) {
  const clave = claveNombre(nombre);
  for (const r of db.todos("SELECT * FROM personas")) if (r.id !== salvo && claveNombre(r.nombre) === clave) return r;
  return null;
}

/* Una línea en la bitácora. persona es la fila de quien lo hizo (o null: el sistema). */
export function log(db, persona, accion, detalle, envioId) {
  db.correr("INSERT INTO bitacora (momento, persona_id, persona, accion, envio_id, detalle) VALUES (?, ?, ?, ?, ?, ?)",
    ahoraDb(), persona ? persona.id : null, persona ? persona.nombre : "", accion, envioId === undefined ? null : envioId,
    pyCorta(String(detalle === undefined ? "" : detalle), 600));
}

export function diasRetirar(db) {
  const n = pyInt(db.ajuste("dias_retirar", String(DIAS_RETIRAR)));
  return Math.min(Math.max(n === null ? DIAS_RETIRAR : n, 1), 90);
}

/* Lo que entra a la caja de ESTA oficina por un envío. Sale y paga aquí: el total. Sale con cobro a destino: lo cobra
   la otra oficina. Llega con cobro a destino: lo que se cobró aquí al entregarlo. Llega ya pagado: nada. */
export function cobradoAqui(tipo, cobroDestino, total, cancelado) {
  if (tipo === "salida") return cobroDestino ? 0 : total;
  return cobroDestino ? cancelado : 0;
}

/* Deja en cobros la diferencia entre lo cobrado aquí antes y después de un cambio. antes/despues: [centavos, moneda]. */
export function anotarCobro(db, persona, envioId, empresaId, fecha, antes, despues, forma) {
  const filas = [];
  if (antes[1] === despues[1]) {
    if (despues[0] !== antes[0]) filas.push([despues[0] - antes[0], despues[1]]);
  } else {
    if (antes[0]) filas.push([-antes[0], antes[1]]);
    if (despues[0]) filas.push([despues[0], despues[1]]);
  }
  for (const [monto, moneda] of filas) {
    db.correr("INSERT INTO cobros (envio_id, empresa_id, fecha, momento, monto, moneda, forma, persona_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      envioId, empresaId, fecha, ahoraDb(), monto, moneda, forma, persona ? persona.id : null);
  }
}

/* «del 17/12/2026: Bs 939,9151», como se lee en la oficina. */
export function tasaLegible(fecha, valor) {
  const d = pyLen(fecha) === 10 ? `${fecha.slice(8, 10)}/${fecha.slice(5, 7)}/${fecha.slice(0, 4)}` : fecha;
  return `del ${d}: Bs ${String(valor).replace(/\./g, ",")}`;
}
/* Guarda la tasa de un día. Una escrita a mano no la pisa la del BCV del mismo día. */
export function guardarTasa(db, fecha, valor, fuente, persona) {
  const actual = db.uno("SELECT valor, fuente FROM tasas WHERE fecha = ?", fecha);
  if (actual && actual.fuente === "manual" && fuente === "bcv") return false;
  // La misma tasa del BCV otra vez: no se anota de nuevo
  if (actual && fuente === "bcv" && actual.fuente === "bcv" && actual.valor === valor) return false;
  db.correr("INSERT INTO tasas (fecha, valor, fuente, persona_id, momento) VALUES (?, ?, ?, ?, ?) "
    + "ON CONFLICT(fecha) DO UPDATE SET valor = excluded.valor, fuente = excluded.fuente, "
    + "persona_id = excluded.persona_id, momento = excluded.momento",
  fecha, valor, fuente, persona ? persona.id : null, ahoraDb());
  return true;
}
/* La tasa que rige un día: la de fecha valor más reciente que no pase de ese día. */
export const tasaDe = (db, dia) => db.uno("SELECT * FROM tasas WHERE fecha <= ? ORDER BY fecha DESC LIMIT 1", dia);

/* ------------------------------------------------------------ un envío que manda la página (clean_envio) */
export function limpiarEnvio(db, data) {
  if (data === null || typeof data !== "object" || Array.isArray(data)) throw new Rechazo("Datos inválidos");
  const out = {};
  const empresaId = pyInt(data.empresa_id);
  if (empresaId === null || !db.uno("SELECT 1 AS x FROM empresas WHERE id = ?", empresaId)) throw new Rechazo("Empresa inválida");
  out.empresa_id = empresaId;

  const tipo = data.tipo;
  if (!TIPOS.includes(tipo)) throw new Rechazo("Indica si el envío sale o llega");
  out.tipo = tipo;
  const estado = pyVerdad(data.estado) ? data.estado : (tipo === "salida" ? "pendiente" : "en_oficina");
  if (!ESTADOS.includes(estado)) throw new Rechazo("Estado inválido");
  out.estado = estado;
  const moneda = pyVerdad(data.moneda) ? data.moneda : "USD";
  if (!MONEDAS.includes(moneda)) throw new Rechazo("Moneda inválida");
  out.moneda = moneda;
  const forma = pyVerdad(data.forma_pago) ? data.forma_pago : "";
  if (typeof forma !== "string" || !Object.prototype.hasOwnProperty.call(FORMAS_PAGO, forma)) throw new Rechazo("Forma de pago inválida");
  out.forma_pago = forma;
  out.fecha = fechaValida(pyVerdad(data.fecha) ? data.fecha : hoy());

  for (const [campo, max] of TEXT_FIELDS) {
    let v = data[campo] === undefined ? "" : data[campo];
    if (v === null) v = "";
    if (typeof v !== "string") throw new Rechazo(`Valor inválido en ${campo}`);
    v = pyStrip(v);
    if (pyLen(v) > max) throw new Rechazo(`Texto demasiado largo en ${campo}`);
    out[campo] = v;
  }
  const cd = data.cobro_destino;
  out.cobro_destino = cd === true || cd === 1 || cd === "1" || cd === "true" || cd === "si" || cd === "sí" ? 1 : 0;
  out.monto_total = aCentavos(data.monto_total);
  out.monto_cancelado = aCentavos(data.monto_cancelado);
  if (!(out.rem_nombre || out.des_nombre)) throw new Rechazo("Escribe al menos el nombre del remitente o del destinatario");
  return out;
}

/* La fila de un envío como la recibe la página (envio_dict). */
export function envioDict(row) {
  const d = Object.assign({}, row);
  d.cobro_destino = Boolean(d.cobro_destino);
  const saldo = d.cobro_destino ? d.monto_total - d.monto_cancelado : 0;
  d.saldo = Math.max(saldo, 0);
  delete d.eliminado;
  return d;
}

function valorTxt(db, campo, v) {
  if (campo === "estado") return ESTADO_TXT[v] === undefined ? v : ESTADO_TXT[v];
  if (campo === "tipo") return v === "salida" ? "Sale" : "Llega";
  if (campo === "forma_pago") return FORMAS_PAGO[v] === undefined ? v : FORMAS_PAGO[v];
  if (campo === "cobro_destino") return v ? "Sí" : "No";
  if (campo === "monto_total" || campo === "monto_cancelado") return centavosTxt(v || 0);
  if (campo === "empresa_id") { const r = db.uno("SELECT nombre FROM empresas WHERE id = ?", v); return r ? r.nombre : String(v); }
  return v ? `«${v}»` : "vacío";
}
/* «Estado: Pendiente → Enviado; Guía: vacío → «123»» para la bitácora. */
export function cambiosTxt(db, viejo, nuevo) {
  const partes = [];
  for (const [k, v] of Object.entries(nuevo)) {
    let antes = viejo[k];
    if (k === "cobro_destino") antes = antes ? 1 : 0;
    if (antes !== v) partes.push(`${CAMPO_TXT[k] || k}: ${valorTxt(db, k, antes)} → ${valorTxt(db, k, v)}`);
  }
  return partes.join("; ");
}

/* ------------------------------------------------------------ los filtros de la lista (build_filter) */
/* El primer valor no vacío (parse_qs de Python no guarda los vacíos). */
export function qsUno(qs, clave) {
  for (const v of qs.getAll(clave)) if (v !== "") return v;
  return "";
}
const DIGITOS = /^[0-9]{1,12}$/;
export function filtro(db, qs) {
  const where = ["e.eliminado = 0"], args = [];
  const empresa = qsUno(qs, "empresa");
  if (empresa) {
    if (!DIGITOS.test(empresa)) throw new Rechazo("Empresa inválida");
    where.push("e.empresa_id = ?"); args.push(Number(empresa));
  }
  const tipo = qsUno(qs, "tipo");
  if (tipo) {
    if (!TIPOS.includes(tipo)) throw new Rechazo("Tipo inválido");
    where.push("e.tipo = ?"); args.push(tipo);
  }
  const estado = qsUno(qs, "estado");
  if (estado) {
    if (!ESTADOS.includes(estado)) throw new Rechazo("Estado inválido");
    where.push("e.estado = ?"); args.push(estado);
  }
  if (qsUno(qs, "por_cobrar") === "1") where.push("e.cobro_destino = 1 AND e.monto_total > e.monto_cancelado");
  if (qsUno(qs, "viejos") === "1") {
    where.push("e.estado = 'en_oficina' AND e.estado_desde <= ?"); args.push(masDias(hoy(), -diasRetirar(db)));
  }
  const desde = qsUno(qs, "desde");
  if (desde) { where.push("e.fecha >= ?"); args.push(fechaValida(desde, "desde")); }
  const hasta = qsUno(qs, "hasta");
  if (hasta) { where.push("e.fecha <= ?"); args.push(fechaValida(hasta, "hasta")); }
  const q = pyCorta(pyStrip(qsUno(qs, "q")), 80);
  for (const palabra of pySplit(q).slice(0, 6)) {
    const esc = palabra.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
    where.push(`${SEARCH_EXPR} LIKE ? ESCAPE '\\'`); args.push(`%${esc}%`);
  }
  return { where: where.join(" AND "), args };
}

/* Solo JPEG: el teléfono achica y convierte cada foto antes de enviarla. */
export const esImagen = (b) => b.length > 100 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
