"use strict";

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => Array.from(el.querySelectorAll(sel));

const ESTADOS = {
  pendiente: "Pendiente",
  enviado: "Enviado",
  en_oficina: "Por retirar",
  entregado: "Entregado",
  devuelto: "Devuelto",
};
const FORMAS = {
  "": "Sin indicar",
  efectivo: "Efectivo",
  pago_movil: "Pago móvil",
  transferencia: "Transferencia",
  punto: "Punto de venta",
  zelle: "Zelle",
  otro: "Otro",
};
const CLASE_FOTO = { paquete: "Paquete", guia: "Guía", otra: "Otra" };
const TEXT_FIELDS = [
  "guia", "rem_nombre", "rem_apellido", "rem_cedula", "rem_cel", "destino", "rem_paquete",
  "des_nombre", "des_apellido", "des_cedula", "des_cel", "des_paquete", "notas",
];
const ZOOM_RASTREO = "https://zoom.red/tracking-de-envios-personas/";
const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
const finePointer = window.matchMedia("(pointer: fine)");

const state = {
  empresas: [],
  empresaId: null,
  filtros: { q: "", tipo: "", estado: "", por_cobrar: false },
  envios: [],
  editing: null,
  tipo: "salida",
  estadoTocado: false,
  dirty: false,
  oficina: "",
  yo: null,
  tasa: null,
  fotos: [],
  pendientes: [],
  seq: 0,
  // Dónde está el sistema: "pc" (instalado en la PC de la oficina) o "nube" (Cloudflare). Lo dice /api/estado.
  modo: "",
};

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => (
  { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
));

const nf = new Intl.NumberFormat("es-VE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const nf4 = new Intl.NumberFormat("es-VE", { minimumFractionDigits: 2, maximumFractionDigits: 4 });
const money = (cents, moneda) => `${moneda === "Bs" ? "Bs" : "$"} ${nf.format((cents || 0) / 100)}`;
const centsToInput = (cents) => (cents ? (cents / 100).toFixed(2).replace(".", ",") : "");
const tasaTxt = (t) => (t ? nf4.format(Number(t.valor)) : "");

function parseMoney(value) {
  let s = String(value ?? "").trim().replace(/\s|\$/g, "");
  if (/^bs/i.test(s)) s = s.slice(2);
  if (s === "") return 0;
  if (s.includes(",") && s.includes(".")) {
    s = s.lastIndexOf(",") > s.lastIndexOf(".") ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, "");
  } else if (s.includes(",")) {
    s = s.replace(",", ".");
  }
  if (s.length > 16 || !/^[0-9]{1,13}(\.[0-9]{1,2})?$/.test(s)) return NaN;
  return Math.round(parseFloat(s) * 100);
}

function todayIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
const fmtDate = (iso) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : "");
const fmtStamp = (s) => (s ? `${fmtDate(s.slice(0, 10))} ${s.slice(11, 16)}` : "");
const fmtCorto = (s) => (s ? `${s.slice(8, 10)}/${s.slice(5, 7)} ${s.slice(11, 16)}` : "");
const fullName = (n, a) => [n, a].filter(Boolean).join(" ");
const esAdmin = () => Boolean(state.yo && state.yo.rol === "admin");

const ICON_OUT = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5 11 11 5M6 5h5v5"/></svg>';
const ICON_IN = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M11 5 5 11M10 11H5V6"/></svg>';

// Antes de la primera respuesta no se sabe si el sistema está en la PC o en la nube
const SIN_CONEXION = {
  "": "No hay conexión con el sistema",
  pc: "No hay conexión con la PC de la oficina",
  nube: "No hay conexión a internet",
};

// Pide al servidor y devuelve la respuesta si salió bien. Si no, lanza un Error con el motivo y su status.
// cuerpo: un objeto (va como JSON) o bytes (Uint8Array o Blob, con su tipo).
async function llamar(method, path, body, tipo) {
  const opts = {
    method,
    credentials: "same-origin",
    headers: { "X-Requested-With": "control-envios" },
  };
  if (body instanceof Uint8Array || body instanceof Blob) {
    opts.headers["Content-Type"] = tipo || "application/octet-stream";
    opts.body = body;
  } else if (body !== undefined) {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, opts);
  } catch {
    throw new Error(SIN_CONEXION[state.modo]);
  }
  if (res.ok) return res;
  const data = (res.headers.get("Content-Type") || "").includes("json") ? await res.json().catch(() => null) : null;
  if (res.status === 401 && !["/api/entrar", "/api/configurar", "/api/equipo"].includes(path)) boot();
  const err = new Error((data && data.error) || (res.status === 401 ? "Sesión vencida" : "Algo salió mal"));
  err.status = res.status;
  throw err;
}

async function api(method, path, body) {
  const res = await llamar(method, path, body);
  return (res.headers.get("Content-Type") || "").includes("json") ? res.json() : null;
}

// Lo mismo, pero devuelve los bytes cuando no es JSON. Es el «pedir» de traer.js.
async function pedir(metodo, ruta, cuerpo, tipo) {
  const res = await llamar(metodo, ruta, cuerpo, tipo);
  if ((res.headers.get("Content-Type") || "").includes("json")) return res.json();
  return new Uint8Array(await res.arrayBuffer());
}

function descargar(blob, nombre) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = nombre;
  a.hidden = true;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

// El aviso va en la capa superior (popover) para verse también encima de los diálogos.
let toastTimer;
let toastHideTimer;
function toast(msg) {
  const el = $("#toast");
  const canPop = typeof el.showPopover === "function";
  el.textContent = msg;
  clearTimeout(toastTimer);
  clearTimeout(toastHideTimer);
  if (canPop) {
    if (el.matches(":popover-open")) el.hidePopover();
    el.showPopover();
  }
  requestAnimationFrame(() => el.classList.add("show"));
  toastTimer = setTimeout(() => {
    el.classList.remove("show");
    if (canPop) toastHideTimer = setTimeout(() => el.matches(":popover-open") && el.hidePopover(), 200);
  }, 2600);
}

function openDialog(dlg) {
  dlg.classList.remove("closing");
  if (!dlg.open) dlg.showModal();
}

function closeDialog(dlg) {
  if (!dlg.open || dlg.classList.contains("closing")) return;
  dlg.classList.add("closing");
  setTimeout(() => {
    dlg.classList.remove("closing");
    dlg.close();
    if (dlg === sheet) limpiarPendientes();
  }, reduceMotion.matches ? 0 : 140);
}

// Copiar al portapapeles también por http en el wifi, donde el navegador no da navigator.clipboard,
// y cuando el navegador lo da pero no deja usarlo: entonces se copia a la antigua.
async function copiar(texto) {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(texto);
      return true;
    } catch { /* se prueba a la antigua */ }
  }
  const ta = document.createElement("textarea");
  ta.value = texto;
  ta.setAttribute("readonly", "");
  ta.className = "sr";
  // Con una ventana abierta, lo de afuera no se puede seleccionar: va dentro de ella.
  ($("dialog[open]") || document.body).appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand("copy"); } catch { ok = false; }
  ta.remove();
  return ok;
}

// ---------------------------------------------------------------------------
// Entrar
// ---------------------------------------------------------------------------

let gateMode = "login";
let gatePersona = null;
let gateEstado = null;

async function boot() {
  let st;
  try {
    st = await api("GET", "/api/estado");
  } catch (e) {
    document.body.textContent = e.message;
    return;
  }
  state.modo = st.nube ? "nube" : "pc";
  document.body.dataset.modo = state.modo;
  $("#version").textContent = `v${st.version}`;
  state.oficina = st.oficina || "";
  // El código QR de «Teléfonos y computadoras» abre la página con #equipo=12345678
  const qr = /^#equipo=([0-9]{8})$/.exec(location.hash);
  if (qr) history.replaceState(null, "", location.pathname + location.search);
  if (!st.sesion) {
    showGate(st, qr ? qr[1] : "");
    return;
  }
  enterApp(st.yo);
}

// Si la página ya estaba abierta, escanear el QR solo cambia el final de la dirección: también vale
window.addEventListener("hashchange", () => {
  if (/^#equipo=[0-9]{8}$/.test(location.hash)) boot();
});

// Qué pide la entrada. En la PC: crear el PIN (setup), esperar a que lo creen en la PC (remota) o entrar (login).
// En la nube, además: autorizar este equipo con un código (equipo), y la clave de registro para la primera vez o
// para recuperar el acceso (registro). Si falta poner esa clave en Cloudflare, el aviso (sin-registro).
function entradaDe(st) {
  if (!st.nube) return st.configurado ? "login" : (st.esta_pc ? "setup" : "remota");
  if (!st.configurado) return st.registro ? "registro" : "sin-registro";
  return st.equipo ? "login" : "equipo";
}

function showGate(st, codigo = "") {
  for (const d of $$("dialog")) if (d.open) d.close();
  limpiarPendientes();
  state.yo = null;
  gateEstado = st;
  state.oficina = st.oficina || "";
  $("#app").hidden = true;
  $("#gate").hidden = false;
  $("#gate-form").classList.remove("cambio");
  ponerEntrada(entradaDe(st));
  // Con el código del QR, el equipo se autoriza sin escribir nada
  if (codigo && gateMode === "equipo") {
    $("#equipo-codigo").value = `${codigo.slice(0, 4)} ${codigo.slice(4)}`;
    $("#gate-form").requestSubmit();
  }
}

function ponerEntrada(modo) {
  const st = gateEstado;
  const recuperar = modo === "registro" && st.configurado;
  gateMode = modo;
  $("#gate-setup").hidden = !["setup", "registro"].includes(modo);
  $("#gate-remota").hidden = !["remota", "sin-registro"].includes(modo);
  $("#gate-login").hidden = modo !== "login";
  $("#gate-equipo").hidden = modo !== "equipo";
  $("#setup-registro-campo").hidden = modo !== "registro";
  $("#setup-oficina-campo").hidden = recuperar;
  $("#setup-lead").textContent = modo === "setup"
    ? "Primera vez en esta PC. Crea tu PIN: entras como administración y después agregas a cada persona de la oficina con su propio PIN."
    : recuperar
      ? "Para recuperar el acceso de la administración, escribe la clave de registro, tu nombre como está en el sistema y un PIN nuevo."
      : "Primera vez. Escribe la clave de registro y crea tu PIN: entras como administración y después agregas a cada persona de la oficina con su propio PIN.";
  $("#remota-lead").textContent = modo === "remota"
    ? "Todavía no hay PIN de la administración. Créalo en la computadora de la oficina, donde está instalado el sistema. Después entras desde aquí."
    : "Falta poner la clave de registro en Cloudflare. La guía de la nube dice cómo. Después toca «Revisar de nuevo».";
  $("#gate-office").textContent = st.configurado ? state.oficina : "";
  $("#gate-submit").textContent = {
    setup: "Crear PIN y entrar",
    remota: "Revisar de nuevo",
    "sin-registro": "Revisar de nuevo",
    login: "Entrar",
    equipo: "Autorizar este equipo",
    registro: recuperar ? "Cambiar el PIN y entrar" : "Crear PIN y entrar",
  }[modo];
  const alt = $("#gate-alt");
  alt.textContent = modo === "equipo" ? "Primera vez o recuperar el acceso"
    : (modo === "login" && st.nube) ? "Recuperar el acceso de la administración"
    : recuperar ? "Volver" : "";
  alt.hidden = !alt.textContent;
  $("#gate-error").textContent = "";
  $("#login-pin").value = "";
  if (modo === "login") {
    const personas = st.personas || [];
    let guardada = null;
    try { guardada = Number(localStorage.getItem("envios-persona")); } catch { guardada = null; }
    gatePersona = personas.some((p) => p.id === guardada) ? guardada : (personas.length === 1 ? personas[0].id : null);
    $("#people").innerHTML = personas.map((p) => `
      <button type="button" role="radio" data-id="${p.id}" aria-checked="${p.id === gatePersona}">${esc(p.nombre)}</button>`).join("");
  }
  const first = modo === "setup" ? $("#setup-nombre")
    : modo === "registro" ? $("#setup-registro")
    : modo === "equipo" ? $("#equipo-codigo")
    : modo === "login" ? (gatePersona ? $("#login-pin") : $("#people button"))
    : $("#gate-submit");
  setTimeout(() => first && first.focus(), 50);
}

$("#gate-alt").addEventListener("click", () => {
  $("#gate-form").classList.add("cambio");
  ponerEntrada(gateMode === "registro" ? entradaDe(gateEstado) : "registro");
});

function elegirPersona(id) {
  gatePersona = id;
  for (const b of $$("#people button")) b.setAttribute("aria-checked", String(Number(b.dataset.id) === id));
  $("#gate-error").textContent = "";
  $("#login-pin").focus();
}

$("#people").addEventListener("click", (ev) => {
  const b = ev.target.closest("button[data-id]");
  if (b) elegirPersona(Number(b.dataset.id));
});
$("#people").addEventListener("keydown", (ev) => {
  if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(ev.key)) return;
  const bs = $$("#people button");
  const i = bs.indexOf(document.activeElement);
  if (i < 0) return;
  ev.preventDefault();
  const n = (i + (ev.key === "ArrowLeft" || ev.key === "ArrowUp" ? -1 : 1) + bs.length) % bs.length;
  bs[n].focus();
  gatePersona = Number(bs[n].dataset.id);
  for (const b of bs) b.setAttribute("aria-checked", String(b === bs[n]));
});

$("#gate-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const err = $("#gate-error");
  const btn = $("#gate-submit");
  err.textContent = "";
  if (gateMode === "remota" || gateMode === "sin-registro") {
    boot();
    return;
  }
  try {
    btn.disabled = true;
    let r;
    if (gateMode === "equipo") {
      const codigo = $("#equipo-codigo").value.replace(/\D/g, "");
      if (codigo.length !== 8) throw new Error("Escribe el código de 8 números que te dio la administración");
      const q = await api("POST", "/api/equipo", { codigo });
      $("#equipo-codigo").value = "";
      toast(`Listo: este equipo ya puede abrir el sistema${q.nombre ? ` («${q.nombre}»)` : ""}`);
      boot();
      return;
    }
    if (gateMode === "setup" || gateMode === "registro") {
      if (gateMode === "registro" && !$("#setup-registro").value.trim()) throw new Error("Escribe la clave de registro");
      const pin = $("#setup-pin").value;
      if (pin.length < 4) throw new Error("El PIN debe tener al menos 4 caracteres");
      if (pin !== $("#setup-pin2").value) throw new Error("Los dos PIN no coinciden");
      const oficina = $("#setup-oficina-campo").hidden ? "" : $("#setup-oficina").value.trim();
      const nombre = $("#setup-nombre").value.trim() || "Administración";
      const datos = { nombre, pin, oficina };
      if (gateMode === "registro") datos.codigo = $("#setup-registro").value;
      r = await api("POST", "/api/configurar", datos);
      state.oficina = oficina;
      $("#setup-registro").value = "";
      if (gateMode === "registro") {
        // En la nube, el nombre de la oficina y el equipo los dice /api/estado
        $("#setup-pin").value = "";
        $("#setup-pin2").value = "";
        try { localStorage.setItem("envios-persona", String(r.yo.id)); } catch { /* sin almacenamiento */ }
        boot();
        return;
      }
    } else {
      if (!gatePersona) throw new Error("Elige tu nombre");
      const pin = $("#login-pin").value;
      if (!pin) throw new Error("Escribe tu PIN");
      r = await api("POST", "/api/entrar", { persona_id: gatePersona, pin });
    }
    $("#setup-pin").value = "";
    $("#setup-pin2").value = "";
    $("#login-pin").value = "";
    try { localStorage.setItem("envios-persona", String(r.yo.id)); } catch { /* sin almacenamiento */ }
    enterApp(r.yo);
  } catch (e) {
    err.textContent = e.message;
    $(gateMode === "equipo" ? "#equipo-codigo" : "#login-pin").select();
    // En la nube, si a este equipo le quitaron el permiso, en vez del PIN vuelve a pedir el código
    if (e.status === 401 && state.modo === "nube" && gateMode === "login") {
      try {
        const st = await api("GET", "/api/estado");
        if (!st.equipo) {
          showGate(st);
          $("#gate-error").textContent = e.message;
        }
      } catch { /* se queda el aviso */ }
    }
  } finally {
    btn.disabled = false;
  }
});

async function enterApp(yo) {
  state.yo = yo;
  $("#update-bar").hidden = true;
  document.body.dataset.rol = yo.rol;
  $("#gate").hidden = true;
  $("#app").hidden = false;
  $("#office-name").textContent = state.oficina;
  $("#me-name").textContent = yo.nombre;
  await loadEmpresas();
  const saved = Number(localStorage.getItem("envios-empresa"));
  state.empresaId = state.empresas.some((e) => e.id === saved) ? saved : (state.empresas[0] || {}).id || null;
  renderTabs();
  loadAll(true);
  loadTasa();
  if (esAdmin()) {
    // En la nube no hay nada que instalar; sí puede haber datos de la PC a medio traer
    if (state.modo === "nube") revisarImportacion();
    else checkUpdate(false);
  }
  // El menú del ícono junto al reloj abre la app en /#telefono
  if (location.hash === "#telefono") {
    history.replaceState(null, "", "/");
    abrirTelefonos();
  }
}

// ---------------------------------------------------------------------------
// Pestañas de empresas
// ---------------------------------------------------------------------------

async function loadEmpresas() {
  state.empresas = await api("GET", "/api/empresas");
}

const empresaActual = () => state.empresas.find((e) => e.id === state.empresaId);
const esZoom = (emp) => Boolean(emp && /zoom/i.test(emp.nombre));

function renderTabs() {
  const nav = $("#tabs");
  nav.innerHTML = state.empresas.map((e) => `
    <button class="tab" role="tab" type="button" data-id="${e.id}"
      aria-selected="${e.id === state.empresaId}" tabindex="${e.id === state.empresaId ? 0 : -1}">
      <span>${esc(e.nombre)}</span><span class="count">${e.envios}</span>
    </button>`).join("") +
    (esAdmin() ? `<button class="tab tab-add" type="button" id="tab-add">Agregar empresa</button>` : "");
}

$("#tabs").addEventListener("click", (ev) => {
  if (ev.target.closest("#tab-add")) {
    openEmpresas(true);
    return;
  }
  const tab = ev.target.closest(".tab[data-id]");
  if (!tab) return;
  selectEmpresa(Number(tab.dataset.id));
});

$("#tabs").addEventListener("keydown", (ev) => {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(ev.key)) return;
  const tabs = $$(".tab[data-id]", ev.currentTarget);
  const i = tabs.findIndex((t) => t === document.activeElement);
  if (i < 0) return;
  ev.preventDefault();
  let n = i;
  if (ev.key === "ArrowLeft") n = (i - 1 + tabs.length) % tabs.length;
  if (ev.key === "ArrowRight") n = (i + 1) % tabs.length;
  if (ev.key === "Home") n = 0;
  if (ev.key === "End") n = tabs.length - 1;
  selectEmpresa(Number(tabs[n].dataset.id));
  $(`.tab[data-id="${tabs[n].dataset.id}"]`).focus();
});

function selectEmpresa(id) {
  if (id === state.empresaId) return;
  state.empresaId = id;
  localStorage.setItem("envios-empresa", String(id));
  renderTabs();
  loadAll(true);
}

// ---------------------------------------------------------------------------
// Resumen y lista
// ---------------------------------------------------------------------------

function listParams() {
  const p = new URLSearchParams({ empresa: state.empresaId });
  const f = state.filtros;
  if (f.q) p.set("q", f.q);
  if (f.tipo) p.set("tipo", f.tipo);
  if (f.estado === "viejos") p.set("viejos", "1");
  else if (f.estado) p.set("estado", f.estado);
  if (f.por_cobrar) p.set("por_cobrar", "1");
  return p;
}

// En la nube la lista llega en partes, porque cada pedido tiene que ser corto. Como en la PC, hasta 1000 envíos.
async function traerEnvios() {
  if (state.modo !== "nube") return api("GET", `/api/envios?${listParams()}`);
  const todos = [];
  let antes = "";
  while (todos.length < 1000) {
    const p = listParams();
    const limite = Math.min(300, 1000 - todos.length);
    p.set("limite", String(limite));
    if (antes) p.set("antes", antes);
    const parte = await api("GET", `/api/envios?${p}`);
    todos.push(...parte);
    if (parte.length < limite) break;
    const u = parte[parte.length - 1];
    antes = `${u.fecha}_${u.id}`;
  }
  return todos;
}

async function loadAll(fresh = false) {
  if (!state.empresaId) {
    $("#stats").innerHTML = "";
    $("#list").innerHTML = `<div class="empty"><p class="empty-title">No hay empresas</p>
      <p>${esAdmin() ? "Agrega una empresa para empezar a registrar envíos." : "Pide a la administración que agregue una empresa."}</p></div>`;
    return;
  }
  const seq = ++state.seq;
  try {
    const [resumen, envios] = await Promise.all([
      api("GET", `/api/resumen?empresa=${state.empresaId}`),
      traerEnvios(),
    ]);
    if (seq !== state.seq) return; // llegó una respuesta más nueva
    state.envios = envios;
    if (resumen.tasa) setTasa(resumen.tasa);
    renderStats(resumen);
    renderList(fresh);
  } catch (e) {
    if (seq === state.seq) toast(e.message);
  }
}

function renderStats(r) {
  const mes = new Intl.DateTimeFormat("es-VE", { month: "long" }).format(new Date());
  const pc = r.por_cobrar || {};
  const monedas = Object.keys(pc);
  const nCobrar = monedas.reduce((a, m) => a + pc[m].envios, 0);
  const cobrarFigs = monedas.length
    ? monedas.map((m) => `<span class="stat-fig">${money(pc[m].saldo, m)}</span>`).join("")
    : `<span class="stat-fig">${money(0, "USD")}</span>`;
  const caja = r.caja_hoy || {};
  const cajaFigs = Object.keys(caja).length
    ? Object.entries(caja).map(([m, c]) => `<span class="stat-fig">${money(c, m)}</span>`).join("")
    : `<span class="stat-fig">${money(0, "USD")}</span>`;
  const retirarSub = r.viejos
    ? `<button class="stat-sub stat-btn stat-alert" type="button" data-filter="viejos">${r.viejos} ${r.viejos === 1 ? "lleva" : "llevan"} más de ${r.dias_retirar} días</button>`
    : `<button class="stat-sub stat-btn" type="button" data-filter="retirar">Ver paquetes en la oficina</button>`;
  $("#stats").innerHTML = `
    <div class="stat">
      <span class="stat-label">Envíos en ${esc(mes)}</span>
      <span class="stat-fig">${r.mes.total}</span>
      <span class="stat-sub">${r.mes.salidas} ${r.mes.salidas === 1 ? "sale" : "salen"}, ${r.mes.entradas} ${r.mes.entradas === 1 ? "llega" : "llegan"}</span>
    </div>
    <div class="stat">
      <span class="stat-label">Cobrado hoy en la oficina</span>
      <span class="stat-figs">${cajaFigs}</span>
      <button class="stat-sub stat-btn" type="button" data-filter="cierre">Ver el cierre del día</button>
    </div>
    <div class="stat">
      <span class="stat-label">Por retirar</span>
      <span class="stat-fig">${r.por_retirar}</span>
      ${retirarSub}
    </div>
    <div class="stat stat-key">
      <span class="stat-label">Por cobrar a destino</span>
      <span class="stat-figs">${cobrarFigs}</span>
      ${nCobrar
        ? `<button class="stat-sub stat-btn" type="button" data-filter="cobrar">${nCobrar} ${nCobrar === 1 ? "envío" : "envíos"} con saldo pendiente</button>`
        : `<span class="stat-sub">Nada pendiente</span>`}
    </div>`;
}

$("#stats").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-filter]");
  if (!b) return;
  const f = b.dataset.filter;
  if (f === "retirar") setFiltros({ estado: "en_oficina", por_cobrar: false });
  if (f === "viejos") setFiltros({ estado: "viejos", por_cobrar: false });
  if (f === "cobrar") setFiltros({ estado: "", por_cobrar: true });
  if (f === "cierre") openCierre();
});

function hasFilters() {
  const f = state.filtros;
  return Boolean(f.q || f.tipo || f.estado || f.por_cobrar);
}

function renderList(fresh) {
  const list = $("#list");
  const emp = empresaActual();
  if (!state.envios.length) {
    list.innerHTML = hasFilters()
      ? `<div class="empty"><p class="empty-title">Ningún envío coincide</p>
           <p>Prueba con otra búsqueda o quita los filtros.</p>
           <button class="btn" type="button" data-action="clear">Quitar filtros</button></div>`
      : `<div class="empty"><p class="empty-title">Todavía no hay envíos de ${esc(emp ? emp.nombre : "")}</p>
           <p>Cada paquete que salga o llegue a la oficina queda aquí, con los datos del remitente y del destinatario.</p>
           <button class="btn btn-primary" type="button" data-action="new">Registrar el primero</button></div>`;
    return;
  }
  const rows = state.envios.map((e) => {
    const rem = fullName(e.rem_nombre, e.rem_apellido);
    const des = fullName(e.des_nombre, e.des_apellido);
    let saldo;
    if (!e.cobro_destino) saldo = `<span class="zero">Pagado</span>`;
    else if (e.saldo > 0) saldo = `<span class="money saldo-cell">${money(e.saldo, e.moneda)}</span>`;
    else saldo = `<span class="zero">Cobrado</span>`;
    const fotos = e.fotos ? `<small class="fotos-n">${e.fotos} ${e.fotos === 1 ? "foto" : "fotos"}</small>` : "";
    return `<tr tabindex="0" data-id="${e.id}">
      <td class="c-fecha"><span class="date">${fmtDate(e.fecha)}</span></td>
      <td class="c-dir"><span class="dir">${e.tipo === "salida" ? ICON_OUT + "Sale" : ICON_IN + "Llega"}</span></td>
      <td class="c-guia"><span class="guia">${esc(e.guia)}</span>${fotos}</td>
      <td class="c-rem"><span class="who"><b>${esc(rem) || '<span class="zero">Sin nombre</span>'}</b><small>${esc(e.rem_cedula)}</small></span></td>
      <td class="c-des"><span class="who"><b>${esc(des) || '<span class="zero">Sin nombre</span>'}</b><small>${esc(e.des_cedula)}</small></span></td>
      <td class="c-destino">${esc(e.destino)}</td>
      <td class="c-estado"><span class="estado e-${e.estado}">${ESTADOS[e.estado]}</span>${e.avisado ? '<small class="avisado">Avisado</small>' : ""}</td>
      <td class="c-total r"><span class="money">${money(e.monto_total, e.moneda)}</span>${e.cobro_destino ? '<span class="cd">Cobro a destino</span>' : ""}</td>
      <td class="c-saldo r">${saldo}</td>
    </tr>`;
  }).join("");
  list.innerHTML = `<table class="table">
    <thead><tr>
      <th>Fecha</th><th>Tipo</th><th>Guía</th><th>Remitente</th><th>Destinatario</th>
      <th>Destino</th><th>Estado</th><th class="r">Total</th><th class="r">Saldo</th>
    </tr></thead>
    <tbody>${rows}</tbody></table>
    ${state.envios.length >= 1000 ? '<p class="more">Se muestran los 1000 más recientes. Usa la búsqueda para encontrar envíos anteriores.</p>' : ""}`;
  if (fresh && !reduceMotion.matches) {
    list.classList.remove("fresh");
    void list.offsetWidth;
    list.classList.add("fresh");
    setTimeout(() => list.classList.remove("fresh"), 600);
  }
}

$("#list").addEventListener("click", (ev) => {
  const action = ev.target.closest("[data-action]");
  if (action) {
    if (action.dataset.action === "new") openSheet(null);
    if (action.dataset.action === "clear") setFiltros({ q: "", tipo: "", estado: "", por_cobrar: false });
    return;
  }
  const tr = ev.target.closest("tr[data-id]");
  if (tr) openSheet(state.envios.find((e) => e.id === Number(tr.dataset.id)));
});
$("#list").addEventListener("keydown", (ev) => {
  if (ev.key !== "Enter" && ev.key !== " ") return;
  const tr = ev.target.closest("tr[data-id]");
  if (!tr) return;
  ev.preventDefault();
  openSheet(state.envios.find((e) => e.id === Number(tr.dataset.id)));
});

// ---------------------------------------------------------------------------
// Filtros
// ---------------------------------------------------------------------------

function setFiltros(patch) {
  Object.assign(state.filtros, patch);
  const f = state.filtros;
  $("#q").value = f.q;
  $("#f-estado").value = f.estado;
  $("#f-cobrar").checked = f.por_cobrar;
  for (const b of $$("#f-tipo button")) b.setAttribute("aria-checked", String(b.dataset.v === f.tipo));
  loadAll();
}

let searchTimer;
$("#q").addEventListener("input", (ev) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.filtros.q = ev.target.value.trim();
    loadAll();
  }, 200);
});
$("#f-tipo").addEventListener("click", (ev) => {
  const b = ev.target.closest("button");
  if (b) setFiltros({ tipo: b.dataset.v });
});
$("#f-estado").addEventListener("change", (ev) => setFiltros({ estado: ev.target.value }));
$("#f-cobrar").addEventListener("change", (ev) => setFiltros({ por_cobrar: ev.target.checked }));

$("#btn-export").addEventListener("click", async (ev) => {
  if (state.modo !== "nube") {
    window.location.href = `/api/exportar?${listParams()}`;
    return;
  }
  // En la nube el archivo llega en partes de 500 envíos: la cabecera X-Siguiente dice desde dónde sigue
  const btn = ev.currentTarget;
  btn.disabled = true;
  try {
    const partes = [];
    let nombre = "envios.csv";
    let despues = "";
    do {
      const p = listParams();
      p.set("limite", "500");
      if (despues) p.set("despues", despues);
      const res = await llamar("GET", `/api/exportar?${p}`);
      if (!partes.length) {
        const m = /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") || "");
        if (m) nombre = m[1];
      }
      partes.push(new Uint8Array(await res.arrayBuffer()));
      despues = res.headers.get("X-Siguiente") || "";
    } while (despues);
    descargar(new Blob(partes, { type: "text/csv;charset=utf-8" }), nombre);
  } catch (e) {
    toast(e.message);
  } finally {
    btn.disabled = false;
  }
});

// ---------------------------------------------------------------------------
// Imprimir o guardar como PDF (el navegador ofrece "Guardar como PDF")
// ---------------------------------------------------------------------------

const printArea = $("#print-area");

function nowStamp() {
  const d = new Date();
  return `${fmtDate(todayIso())} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function printHead(title, sub, aside = "") {
  return `<header class="p-head">
    <span class="wordmark p-mark"><span>Next</span><span>Cargo</span></span>
    <div class="p-title"><h1>${esc(title)}</h1><p>${sub}</p></div>
    ${aside}
  </header>`;
}

function printNow(html, kind, docTitle) {
  printArea.className = `print-area print-${kind}`;
  printArea.innerHTML = html;
  // El nombre del PDF sale del título de la página
  const prevTitle = document.title;
  document.title = docTitle;
  window.addEventListener("afterprint", () => {
    document.title = prevTitle;
    printArea.innerHTML = "";
  }, { once: true });
  window.print();
}

function filtrosTexto() {
  const f = state.filtros;
  const parts = [];
  if (f.tipo) parts.push(f.tipo === "salida" ? "Solo los que salen" : "Solo los que llegan");
  if (f.estado === "viejos") parts.push("Por retirar hace días");
  else if (f.estado) parts.push(`Estado: ${ESTADOS[f.estado]}`);
  if (f.por_cobrar) parts.push("Solo por cobrar");
  if (f.q) parts.push(`Búsqueda: "${f.q}"`);
  return parts.length ? parts.join(" · ") : "Todos los envíos";
}

$("#btn-print").addEventListener("click", () => {
  const emp = empresaActual();
  if (!emp) return;
  if (!state.envios.length) {
    toast("No hay envíos para imprimir con estos filtros");
    return;
  }
  const totales = {};
  const rows = state.envios.map((e) => {
    const t = (totales[e.moneda] = totales[e.moneda] || { n: 0, total: 0, saldo: 0 });
    t.n += 1;
    t.total += e.monto_total || 0;
    if (e.cobro_destino) t.saldo += e.saldo || 0;
    let saldo = "Pagado";
    if (e.cobro_destino) saldo = e.saldo > 0 ? money(e.saldo, e.moneda) : "Cobrado";
    return `<tr>
      <td class="p-nw">${fmtDate(e.fecha)}</td>
      <td>${e.tipo === "salida" ? "Sale" : "Llega"}</td>
      <td class="mono">${esc(e.guia)}</td>
      <td>${esc(fullName(e.rem_nombre, e.rem_apellido))}<small>${esc(e.rem_cedula)}</small></td>
      <td>${esc(fullName(e.des_nombre, e.des_apellido))}<small>${esc(e.des_cedula)}</small></td>
      <td>${esc(e.destino)}</td>
      <td>${ESTADOS[e.estado]}</td>
      <td class="p-r p-nw">${money(e.monto_total, e.moneda)}</td>
      <td class="p-r p-nw">${saldo}</td>
    </tr>`;
  }).join("");
  const foot = Object.entries(totales).map(([m, t]) => `<tr>
      <td colspan="7">Total en ${m === "Bs" ? "bolívares" : "dólares"}, ${t.n} ${t.n === 1 ? "envío" : "envíos"}</td>
      <td class="p-r p-nw">${money(t.total, m)}</td>
      <td class="p-r p-nw">${money(t.saldo, m)}</td>
    </tr>`).join("");
  const n = state.envios.length;
  const html = `
    ${printHead(`Envíos de ${emp.nombre}`, esc(state.oficina || "Control de envíos"))}
    <div class="p-meta">
      <span>${esc(filtrosTexto())}</span>
      <span>${n} ${n === 1 ? "envío" : "envíos"} · Impreso el ${nowStamp()} por ${esc(state.yo.nombre)}</span>
    </div>
    <table class="p-table">
      <thead><tr>
        <th>Fecha</th><th>Tipo</th><th>Guía</th><th>Remitente</th><th>Destinatario</th>
        <th>Destino</th><th>Estado</th><th class="p-r">Total</th><th class="p-r">Por cobrar</th>
      </tr></thead>
      <tbody>${rows}</tbody>
      <tfoot>${foot}</tfoot>
    </table>
    ${n >= 1000 ? '<p class="p-note">Incluye los 1000 envíos más recientes. Usa la búsqueda o los filtros para imprimir envíos anteriores.</p>' : ""}`;
  printNow(html, "reporte", `Envíos ${emp.nombre} ${todayIso()}`);
});

function comprobanteCopia(e, emp, copia) {
  const dato = (label, value, cls = "") => (value
    ? `<div class="p-dato ${cls}"><dt>${label}</dt><dd>${esc(value)}</dd></div>` : "");
  const parte = (titulo, p) => `<section class="p-parte">
      <h2>${titulo}</h2>
      <dl>
        ${dato("Nombre", fullName(e[`${p}_nombre`], e[`${p}_apellido`]) || "Sin nombre")}
        ${dato("Cédula", e[`${p}_cedula`])}
        ${dato("Celular", e[`${p}_cel`])}
        ${p === "rem" ? dato("Destino", e.destino) : ""}
        ${dato("Paquete", e[`${p}_paquete`])}
      </dl>
    </section>`;
  const forma = e.forma_pago ? `<div><dt>Forma de pago</dt><dd>${esc(FORMAS[e.forma_pago] || "")}</dd></div>` : "";
  let montos;
  if (!e.cobro_destino) {
    montos = `<div><dt>Total</dt><dd>${money(e.monto_total, e.moneda)}</dd></div>
      <div><dt>Pago</dt><dd>Pagado por el remitente</dd></div>${forma}`;
  } else {
    montos = `<div><dt>Total</dt><dd>${money(e.monto_total, e.moneda)}</dd></div>
      <div><dt>Pago</dt><dd>Cobro a destino</dd></div>
      <div><dt>Cancelado</dt><dd>${money(e.monto_cancelado, e.moneda)}</dd></div>${forma}
      <div class="p-saldo"><dt>Saldo por cobrar</dt><dd>${e.saldo > 0 ? money(e.saldo, e.moneda) : "Cobrado completo"}</dd></div>`;
  }
  const guia = `<div class="p-guia"><span class="p-copia-tag">${copia}</span>
      <span>Guía</span><b>${esc(e.guia) || "Sin guía"}</b></div>`;
  return `<article class="p-copia">
    ${printHead("Comprobante de envío", `${esc(state.oficina || "Control de envíos")} · ${esc(emp ? emp.nombre : "")}`, guia)}
    <dl class="p-fila">
      ${dato("Fecha", fmtDate(e.fecha))}
      ${dato("Tipo", e.tipo === "salida" ? "Sale de esta oficina" : "Llega a esta oficina")}
      ${dato("Estado", ESTADOS[e.estado])}
      ${dato("Registro", `N.º ${e.id}`)}
    </dl>
    <div class="p-partes">${parte("Remitente", "rem")}${parte("Destinatario", "des")}</div>
    <dl class="p-montos">${montos}</dl>
    ${e.notas ? `<p class="p-notas"><b>Notas:</b> ${esc(e.notas)}</p>` : ""}
    <div class="p-firmas">
      <span>Firma del remitente</span>
      <span>${e.tipo === "salida" ? "Recibido por la oficina" : "Firma de quien retira"}</span>
    </div>
    <p class="p-pie">Atendido por ${esc(e.creado_por_nombre || state.yo.nombre)} · Impreso el ${nowStamp()}</p>
  </article>`;
}

function guardarAntes(accion) {
  if (!state.dirty) return false;
  $("#form-error").textContent = `Guarda los cambios antes de ${accion}`;
  return true;
}

$("#btn-comprobante").addEventListener("click", () => {
  const e = state.editing;
  if (!e || guardarAntes("imprimir el comprobante")) return;
  const emp = empresaActual();
  const html = comprobanteCopia(e, emp, "Copia del cliente") + comprobanteCopia(e, emp, "Copia de la oficina");
  printNow(html, "recibo", `Comprobante ${e.guia || `envío ${e.id}`}`);
});

// Etiqueta para pegar en el paquete: grande lo que lee el que reparte.
function imprimirEtiqueta(e) {
  const emp = empresaActual();
  const para = fullName(e.des_nombre, e.des_apellido) || "Sin nombre";
  const de = fullName(e.rem_nombre, e.rem_apellido);
  const cobro = e.cobro_destino && e.saldo > 0 ? `<p class="l-cobro">Cobrar al entregar: ${money(e.saldo, e.moneda)}</p>` : "";
  const html = `<article class="l-label">
    <header class="l-head">
      <span class="wordmark p-mark"><span>Next</span><span>Cargo</span></span>
      <span class="l-emp">${esc(emp ? emp.nombre : "")}</span>
    </header>
    <div class="l-guia"><span>Guía</span><b>${esc(e.guia) || "Sin guía"}</b></div>
    <section class="l-para">
      <span class="l-k">Para</span>
      <p class="l-nombre">${esc(para)}</p>
      ${e.des_cel ? `<p class="l-dato">${esc(e.des_cel)}</p>` : ""}
      ${e.des_cedula ? `<p class="l-dato">C.I. ${esc(e.des_cedula)}</p>` : ""}
      ${e.destino ? `<p class="l-destino">${esc(e.destino)}</p>` : ""}
    </section>
    ${cobro}
    <footer class="l-foot">
      <span>${de ? `De: ${esc(de)}${e.rem_cel ? ` · ${esc(e.rem_cel)}` : ""}` : ""}</span>
      <span>${fmtDate(e.fecha)} · N.º ${e.id}</span>
    </footer>
    ${e.rem_paquete ? `<p class="l-paquete">${esc(e.rem_paquete)}</p>` : ""}
    <p class="l-oficina">${esc(state.oficina || "")}</p>
  </article>`;
  printNow(html, "etiqueta", `Etiqueta ${e.guia || `envío ${e.id}`}`);
}

// ---------------------------------------------------------------------------
// Avisos por WhatsApp: se abre el chat con el texto listo; la persona lo revisa y lo envía.
// ---------------------------------------------------------------------------

// 0414-1234567 → 584141234567. Un número que ya trae código de país se deja igual.
function waNumero(cel) {
  const d = String(cel || "").replace(/\D/g, "");
  if (/^58\d{10}$/.test(d)) return d;
  if (/^0\d{10}$/.test(d)) return `58${d.slice(1)}`;
  if (/^4\d{9}$/.test(d)) return `58${d}`;
  if (d.length >= 11 && d.length <= 15 && !d.startsWith("0")) return d;
  return null;
}

function waMensaje(e, a) {
  const emp = empresaActual();
  const empresa = emp ? emp.nombre : "";
  const oficina = state.oficina || "la oficina";
  const nombre = (a === "rem" ? e.rem_nombre : e.des_nombre) || "";
  const hola = nombre ? `Hola, ${nombre}.` : "Hola.";
  const guia = e.guia ? ` con guía ${e.guia}` : "";
  const saldo = e.cobro_destino && e.saldo > 0 ? ` El saldo por cancelar es ${money(e.saldo, e.moneda)}.` : "";
  if (a === "des") {
    if (e.estado === "en_oficina") {
      return `${hola} Le escribimos de ${oficina}. Su paquete de ${empresa}${guia} ya llegó y puede pasar a retirarlo. Traiga su cédula.${saldo}`;
    }
    if (e.estado === "entregado") return `${hola} Le escribimos de ${oficina}. Su paquete de ${empresa}${guia} quedó entregado. Gracias por preferirnos.`;
    if (e.estado === "devuelto") return `${hola} Le escribimos de ${oficina}. El paquete de ${empresa}${guia} fue devuelto. Por favor comuníquese con nosotros.`;
    const de = fullName(e.rem_nombre, e.rem_apellido);
    return `${hola} Le escribimos de ${oficina}. ${de ? `${de} le envió` : "Le enviaron"} un paquete por ${empresa}${guia}${e.destino ? ` con destino a ${e.destino}` : ""}. Le avisamos cuando llegue.${saldo}`;
  }
  if (e.estado === "pendiente") return `${hola} Le escribimos de ${oficina}. Recibimos su paquete para enviar por ${empresa}${guia}. Le avisamos cuando salga.`;
  if (e.estado === "enviado") return `${hola} Le escribimos de ${oficina}. Su envío por ${empresa}${guia} ya salió${e.destino ? ` hacia ${e.destino}` : ""}.`;
  if (e.estado === "en_oficina") return `${hola} Le escribimos de ${oficina}. Su envío de ${empresa}${guia} ya está en la oficina.`;
  if (e.estado === "entregado") return `${hola} Le escribimos de ${oficina}. Su envío por ${empresa}${guia} ya fue entregado. Gracias por preferirnos.`;
  return `${hola} Le escribimos de ${oficina}. Su envío por ${empresa}${guia} fue devuelto. Por favor comuníquese con nosotros.`;
}

async function avisar(a) {
  const e = state.editing;
  if (!e || guardarAntes("avisar")) return;
  const num = waNumero(a === "rem" ? e.rem_cel : e.des_cel);
  if (!num) {
    $("#form-error").textContent = "Ese celular no parece un número de WhatsApp. Revísalo.";
    return;
  }
  window.open(`https://wa.me/${num}?text=${encodeURIComponent(waMensaje(e, a))}`, "_blank", "noopener");
  try {
    const nuevo = await api("POST", `/api/envios/${e.id}/aviso`, { a });
    state.editing = nuevo;
    const i = state.envios.findIndex((x) => x.id === nuevo.id);
    if (i >= 0) state.envios[i] = nuevo;
    renderSheetActions();
    if ($("#historial").open) loadHistorial();
  } catch { /* el aviso ya salió; solo no quedó anotado */ }
}

async function rastrearZoom() {
  const e = state.editing;
  if (!e || !e.guia) return;
  const ok = await copiar(e.guia);
  window.open(ZOOM_RASTREO, "_blank", "noopener");
  toast(ok ? "Guía copiada. Pégala en la página de Zoom." : `Escribe la guía ${e.guia} en la página de Zoom.`);
}

function renderSheetActions() {
  const box = $("#sheet-actions");
  const e = state.editing;
  if (!e) {
    box.hidden = true;
    box.innerHTML = "";
    return;
  }
  const btns = [];
  for (const a of ["des", "rem"]) {
    if (!waNumero(e[`${a}_cel`])) continue;
    const quien = e[`${a}_nombre`] || (a === "rem" ? "remitente" : "destinatario");
    btns.push(`<button class="btn btn-sm" type="button" data-sa="wa-${a}" title="${a === "rem" ? "Remitente" : "Destinatario"}">WhatsApp a ${esc(quien)}</button>`);
  }
  btns.push(`<button class="btn btn-sm" type="button" data-sa="etiqueta">Etiqueta</button>`);
  if (esZoom(empresaActual()) && e.guia) btns.push(`<button class="btn btn-sm" type="button" data-sa="zoom">Rastrear en Zoom</button>`);
  const avisado = e.avisado ? `<span class="sa-meta">Último aviso ${fmtCorto(e.avisado)}</span>` : "";
  box.innerHTML = btns.join("") + avisado;
  box.hidden = false;
}

$("#sheet-actions").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-sa]");
  if (!b) return;
  const a = b.dataset.sa;
  if (a === "wa-rem") avisar("rem");
  if (a === "wa-des") avisar("des");
  if (a === "zoom") rastrearZoom();
  if (a === "etiqueta" && state.editing && !guardarAntes("imprimir la etiqueta")) imprimirEtiqueta(state.editing);
});

// ---------------------------------------------------------------------------
// Hoja del envío
// ---------------------------------------------------------------------------

const sheet = $("#sheet");
const form = $("#envio-form");

function setTipo(tipo) {
  state.tipo = tipo;
  for (const b of $$("#e-tipo button")) b.setAttribute("aria-checked", String(b.dataset.v === tipo));
  if (!state.editing && !state.estadoTocado) {
    form.elements.estado.value = tipo === "salida" ? "pendiente" : "en_oficina";
  }
}

function sheetMeta(e) {
  const reg = `Registrado${e.creado_por_nombre ? ` por ${e.creado_por_nombre}` : ""} el ${fmtStamp(e.creado)}`;
  if (!e.actualizado || e.actualizado === e.creado) return reg;
  return `${reg}. Modificado${e.actualizado_por_nombre ? ` por ${e.actualizado_por_nombre}` : ""} el ${fmtStamp(e.actualizado)}`;
}

function openSheet(envio) {
  limpiarPendientes();
  state.editing = envio || null;
  state.estadoTocado = false;
  state.dirty = false;
  state.fotos = [];
  const emp = empresaActual();
  const el = form.elements;
  $("#sheet-kicker").textContent = emp ? emp.nombre : "";
  $("#form-error").textContent = "";
  $("#btn-eliminar").hidden = !envio || !esAdmin();
  $("#btn-comprobante").hidden = !envio;
  $("#historial").hidden = !envio;
  $("#historial").open = false;
  $("#hist-list").innerHTML = "";

  if (envio) {
    $("#sheet-title").textContent = envio.guia ? `Guía ${envio.guia}` : `Envío del ${fmtDate(envio.fecha)}`;
    const stamp = $("#sheet-stamp");
    stamp.hidden = false;
    stamp.className = `stamp e-${envio.estado}`;
    stamp.textContent = ESTADOS[envio.estado];
    for (const f of TEXT_FIELDS) el[f].value = envio[f] || "";
    el.fecha.value = envio.fecha;
    el.estado.value = envio.estado;
    el.moneda.value = envio.moneda;
    el.forma_pago.value = envio.forma_pago || "";
    el.cobro_destino.checked = envio.cobro_destino;
    el.monto_total.value = centsToInput(envio.monto_total);
    el.monto_cancelado.value = centsToInput(envio.monto_cancelado);
    $("#sheet-meta").textContent = sheetMeta(envio);
    setTipo(envio.tipo);
    loadFotos();
  } else {
    $("#sheet-title").textContent = "Nuevo envío";
    $("#sheet-stamp").hidden = true;
    form.reset();
    el.fecha.value = todayIso();
    el.moneda.value = "USD";
    el.forma_pago.value = "";
    $("#sheet-meta").textContent = "";
    setTipo(state.filtros.tipo || "salida");
  }
  renderSheetActions();
  renderFotos();
  updateSaldo();
  openDialog(sheet);
  $(".sheet-body").scrollTop = 0;
  if (!envio && finePointer.matches) {
    setTimeout(() => form.elements[state.tipo === "salida" ? "rem_cedula" : "des_cedula"].focus(), 60);
  }
}

$("#e-tipo").addEventListener("click", (ev) => {
  const b = ev.target.closest("button");
  if (!b) return;
  setTipo(b.dataset.v);
  state.dirty = true;
});

form.elements.estado.addEventListener("change", () => { state.estadoTocado = true; });
form.addEventListener("input", (ev) => {
  if (ev.target.type === "file") return;
  state.dirty = true;
  if (["monto_total", "monto_cancelado", "cobro_destino", "moneda"].includes(ev.target.name)) updateSaldo();
});
form.addEventListener("change", (ev) => {
  if (["cobro_destino", "moneda"].includes(ev.target.name)) updateSaldo();
});

function updateSaldo() {
  const el = form.elements;
  const box = $("#saldo");
  const total = parseMoney(el.monto_total.value);
  const canc = parseMoney(el.monto_cancelado.value);
  const moneda = el.moneda.value;
  if (Number.isNaN(total) || Number.isNaN(canc)) {
    box.innerHTML = `<span class="form-error">Revisa los montos. Ejemplo: 125,50</span>`;
  } else if (!el.cobro_destino.checked) {
    box.innerHTML = total ? `<span>Pagado por el remitente</span>` : "";
  } else if (total - canc > 0) {
    box.innerHTML = `<span>Saldo por cobrar</span><b>${money(total - canc, moneda)}</b>`;
  } else if (total > 0) {
    box.innerHTML = `<span class="ok">Cobrado completo</span>`;
  } else {
    box.innerHTML = "";
  }
  // Equivalente con la tasa del día: solo para ver, no se guarda.
  const eq = $("#equiv-total");
  const t = state.tasa ? Number(state.tasa.valor) : 0;
  if (!t || Number.isNaN(total) || !total) {
    eq.textContent = "";
  } else if (moneda === "USD") {
    eq.textContent = `≈ ${money(Math.round(total * t), "Bs")} a ${tasaTxt(state.tasa)}`;
  } else {
    eq.textContent = `≈ ${money(Math.round(total / t), "USD")} a ${tasaTxt(state.tasa)}`;
  }
}

// Si la cédula ya está registrada, completa nombre, apellido y celular.
form.addEventListener("change", async (ev) => {
  const who = ev.target.dataset && ev.target.dataset.cedula;
  if (!who) return;
  const el = form.elements;
  const cedula = ev.target.value.trim();
  if (cedula.length < 4 || el[`${who}_nombre`].value.trim()) return;
  try {
    const c = await api("GET", `/api/cliente?cedula=${encodeURIComponent(cedula)}`);
    if (!c || el[`${who}_nombre`].value.trim()) return;
    el[`${who}_nombre`].value = c.nombre || "";
    if (!el[`${who}_apellido`].value) el[`${who}_apellido`].value = c.apellido || "";
    if (!el[`${who}_cel`].value) el[`${who}_cel`].value = c.cel || "";
    toast(c.envios > 1 ? `Cliente conocido: ${c.envios} envíos. Datos completados` : "Cliente encontrado, datos completados");
  } catch { /* sin conexión: se escribe a mano */ }
});

form.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const el = form.elements;
  const err = $("#form-error");
  err.textContent = "";
  const data = { empresa_id: state.empresaId, tipo: state.tipo };
  for (const f of TEXT_FIELDS) data[f] = el[f].value.trim();
  data.fecha = el.fecha.value;
  data.estado = el.estado.value;
  data.moneda = el.moneda.value;
  data.forma_pago = el.forma_pago.value;
  data.cobro_destino = el.cobro_destino.checked;
  data.monto_total = el.monto_total.value.trim();
  data.monto_cancelado = el.monto_cancelado.value.trim();

  if (!data.rem_nombre && !data.des_nombre) {
    err.textContent = "Escribe al menos el nombre del remitente o del destinatario";
    (state.tipo === "salida" ? el.rem_nombre : el.des_nombre).focus();
    return;
  }
  if (Number.isNaN(parseMoney(data.monto_total)) || Number.isNaN(parseMoney(data.monto_cancelado))) {
    err.textContent = "Revisa los montos";
    return;
  }
  if (!data.fecha) {
    err.textContent = "Falta la fecha";
    el.fecha.focus();
    return;
  }

  const btn = $("#btn-guardar");
  btn.disabled = true;
  const editando = Boolean(state.editing);
  try {
    let guardado;
    if (editando) {
      guardado = await api("PUT", `/api/envios/${state.editing.id}`, data);
    } else {
      guardado = await api("POST", "/api/envios", data);
    }
    state.dirty = false;
    let fallaron = 0;
    if (!editando && state.pendientes.length) {
      btn.textContent = "Subiendo fotos…";
      fallaron = await subirPendientes(guardado.id);
    }
    closeDialog(sheet);
    if (fallaron) toast(`Envío registrado. ${fallaron === 1 ? "Una foto no subió" : `${fallaron} fotos no subieron`}: ábrelo y tómala de nuevo.`);
    else toast(editando ? "Cambios guardados" : "Envío registrado");
    await loadEmpresas();
    renderTabs();
    loadAll();
  } catch (e) {
    err.textContent = e.message;
  } finally {
    btn.disabled = false;
    btn.textContent = "Guardar";
  }
});

$("#btn-eliminar").addEventListener("click", async () => {
  if (!state.editing) return;
  const ok = window.confirm("¿Eliminar este envío? Deja de aparecer en la lista y lo cobrado se descuenta del cierre de hoy. Sigue guardado en los respaldos.");
  if (!ok) return;
  try {
    await api("DELETE", `/api/envios/${state.editing.id}`);
    state.dirty = false;
    closeDialog(sheet);
    toast("Envío eliminado");
    await loadEmpresas();
    renderTabs();
    loadAll();
  } catch (e) {
    $("#form-error").textContent = e.message;
  }
});

function tryCloseSheet() {
  const sinSubir = !state.editing && state.pendientes.length;
  if ((state.dirty || sinSubir) && !window.confirm("Hay cambios sin guardar. ¿Cerrar de todos modos?")) return;
  closeDialog(sheet);
}

$("#btn-nuevo").addEventListener("click", () => openSheet(null));

// Historial de cambios del envío: se pide al abrirlo
const ACCION_TXT = {
  crear: "Registró", cambiar: "Cambió", eliminar: "Eliminó", aviso: "Avisó", foto: "Fotos",
};

async function loadHistorial() {
  const e = state.editing;
  if (!e) return;
  const ol = $("#hist-list");
  try {
    const rows = await api("GET", `/api/envios/${e.id}/historial`);
    ol.innerHTML = rows.length ? rows.map((h) => `<li>
        <span class="mono">${fmtCorto(h.momento)}</span>
        <b>${esc(h.persona || "Sistema")}</b>
        <span>${esc(h.detalle || ACCION_TXT[h.accion] || h.accion)}</span>
      </li>`).join("") : "<li><span>Sin cambios anotados.</span></li>";
  } catch (err) {
    ol.innerHTML = `<li><span>${esc(err.message)}</span></li>`;
  }
}
$("#historial").addEventListener("toggle", () => { if ($("#historial").open) loadHistorial(); });

// ---------------------------------------------------------------------------
// Fotos: el teléfono achica cada foto antes de enviarla; se guardan en datos/fotos.
// ---------------------------------------------------------------------------

function claveFoto() {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b); // funciona también por http en el wifi
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

async function leerImagen(file) {
  if (window.createImageBitmap) {
    try { return await createImageBitmap(file, { imageOrientation: "from-image" }); } catch { /* otro camino */ }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function achicar(file) {
  let src;
  try {
    src = await leerImagen(file);
  } catch {
    throw new Error("No se pudo leer esa foto. Prueba con otra o tómala de nuevo.");
  }
  const w0 = src.naturalWidth || src.width;
  const h0 = src.naturalHeight || src.height;
  const s = Math.min(1, 1600 / Math.max(w0, h0));
  const c = document.createElement("canvas");
  c.width = Math.round(w0 * s);
  c.height = Math.round(h0 * s);
  c.getContext("2d").drawImage(src, 0, 0, c.width, c.height);
  if (src.close) src.close();
  const blob = await new Promise((res) => c.toBlob(res, "image/jpeg", 0.82));
  if (!blob) throw new Error("No se pudo preparar la foto");
  return blob;
}

async function subirFoto(envioId, p) {
  let res;
  try {
    res = await fetch(`/api/envios/${envioId}/fotos?clase=${p.clase}&clave=${p.clave}`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "X-Requested-With": "control-envios", "Content-Type": "image/jpeg" },
      body: p.blob,
    });
  } catch {
    throw new Error(SIN_CONEXION[state.modo]);
  }
  if (!res.ok) {
    let msg = "La foto no subió";
    try { msg = (await res.json()).error || msg; } catch { /* sin detalle */ }
    throw new Error(msg);
  }
}

async function subirPendientes(envioId) {
  let fallaron = 0;
  for (const p of [...state.pendientes]) {
    try {
      await subirFoto(envioId, p);
    } catch {
      fallaron += 1;
    }
  }
  limpiarPendientes();
  return fallaron;
}

function limpiarPendientes() {
  for (const p of state.pendientes) URL.revokeObjectURL(p.url);
  state.pendientes = [];
}

async function loadFotos() {
  const e = state.editing;
  if (!e) return;
  try {
    const fotos = await api("GET", `/api/envios/${e.id}/fotos`);
    if (state.editing && state.editing.id === e.id) {
      state.fotos = fotos;
      renderFotos();
    }
  } catch { /* se ve sin fotos */ }
}

function renderFotos() {
  const box = $("#fotos");
  const guardadas = state.fotos.map((f) => `
    <button class="foto" type="button" data-foto="${f.id}">
      <img src="/api/fotos/${f.id}" alt="${CLASE_FOTO[f.clase]}" loading="lazy">
      <span>${CLASE_FOTO[f.clase]}</span>
    </button>`).join("");
  const pend = state.pendientes.map((p) => `
    <div class="foto foto-pend${p.error ? " foto-error" : ""}">
      <img src="${p.url}" alt="${CLASE_FOTO[p.clase]}">
      <span>${p.error ? "No subió" : (state.editing ? "Subiendo…" : `${CLASE_FOTO[p.clase]}, sin guardar`)}</span>
    </div>`).join("");
  box.innerHTML = guardadas + pend;
  box.hidden = !box.innerHTML.trim();
  $("#fotos-hint").textContent = state.editing
    ? `Desde el teléfono se abre la cámara. Cada foto se guarda ${state.modo === "nube" ? "en la nube" : "en esta PC"} al tomarla.`
    : "Desde el teléfono se abre la cámara. Las fotos se guardan junto con el envío.";
}

$$(".fotos-add input[type=file]").forEach((input) => {
  input.addEventListener("change", async () => {
    const files = Array.from(input.files || []);
    const clase = input.dataset.clase;
    input.value = "";
    for (const file of files) {
      let blob;
      try {
        blob = await achicar(file);
      } catch (e) {
        toast(e.message);
        continue;
      }
      const p = { clase, blob, url: URL.createObjectURL(blob), clave: claveFoto(), error: false };
      state.pendientes.push(p);
      renderFotos();
      if (state.editing) {
        const id = state.editing.id;
        try {
          await subirFoto(id, p);
          state.pendientes = state.pendientes.filter((x) => x !== p);
          URL.revokeObjectURL(p.url);
          await loadFotos();
          toast("Foto guardada");
        } catch (e) {
          p.error = true;
          renderFotos();
          toast(e.message);
        }
      }
    }
  });
});

const dlgFoto = $("#dlg-foto");
let fotoAbierta = null;

$("#fotos").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-foto]");
  if (!b) return;
  const f = state.fotos.find((x) => x.id === Number(b.dataset.foto));
  if (!f) return;
  fotoAbierta = f;
  $("#foto-title").textContent = f.clase === "guia" ? "Foto de la guía" : f.clase === "paquete" ? "Foto del paquete" : "Foto";
  $("#foto-big").src = `/api/fotos/${f.id}`;
  $("#foto-big").alt = CLASE_FOTO[f.clase];
  $("#foto-meta").textContent = `Tomada${f.persona ? ` por ${f.persona}` : ""} el ${fmtStamp(f.subida)}`;
  $("#btn-foto-quitar").hidden = !(esAdmin() || f.persona === state.yo.nombre);
  openDialog(dlgFoto);
});

$("#btn-foto-quitar").addEventListener("click", async () => {
  if (!fotoAbierta || !window.confirm(`¿Quitar esta foto del envío? Queda guardada ${state.modo === "nube" ? "en la nube" : "en la PC"} por si hace falta.`)) return;
  try {
    await api("DELETE", `/api/fotos/${fotoAbierta.id}`);
    closeDialog(dlgFoto);
    await loadFotos();
    toast("Foto quitada");
  } catch (e) {
    toast(e.message);
  }
});

// Cerrar diálogos: botón, Escape o clic fuera
for (const dlg of $$("dialog")) {
  dlg.addEventListener("cancel", (ev) => {
    ev.preventDefault();
    if (dlg === sheet) tryCloseSheet();
    else closeDialog(dlg);
  });
  dlg.addEventListener("click", (ev) => {
    if (ev.target.closest("[data-close]")) {
      if (dlg === sheet) tryCloseSheet();
      else closeDialog(dlg);
      return;
    }
    if (ev.target === dlg) {
      const r = dlg.getBoundingClientRect();
      const inside = ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom;
      if (!inside) {
        if (dlg === sheet) tryCloseSheet();
        else closeDialog(dlg);
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Tasa del BCV
// ---------------------------------------------------------------------------

const dlgTasa = $("#dlg-tasa");

function setTasa(t) {
  state.tasa = t || null;
  $("#tasa-chip").textContent = t ? tasaTxt(t) : "sin tasa";
  $("#btn-tasa").title = t ? `Tasa ${t.fuente === "bcv" ? "del BCV" : "escrita a mano"}, rige desde el ${fmtDate(t.fecha)}` : "Sin tasa del día";
  $("#btn-tasa").classList.toggle("chip-off", !t);
  if (sheet.open) updateSaldo();
}

function renderTasa(r) {
  const t = r.hoy;
  $("#tasa-hoy").innerHTML = t
    ? `<span class="stat-label">Tasa de hoy</span>
       <span class="stat-fig mono">Bs ${tasaTxt(t)}</span>
       <span class="hint">${t.fuente === "bcv" ? "Del BCV" : "Escrita a mano"}, rige desde el ${fmtDate(t.fecha)}</span>`
    : `<span class="stat-label">Tasa de hoy</span><span class="hint">Todavía no hay tasa. Búscala en el BCV o escríbela a mano.</span>`;
  $("#tasa-lista").innerHTML = (r.recientes || []).map((x) => `<li>
      <span>${fmtDate(x.fecha)}</span><b>${tasaTxt(x)}</b>
      <span class="muted">${x.fuente === "bcv" ? "BCV" : `a mano${x.persona ? `, ${esc(x.persona)}` : ""}`}</span></li>`).join("")
    || "<li><span class=\"muted\">Ninguna todavía</span></li>";
  if (r.bcv && r.bcv.error && !t) $("#tasa-error").textContent = r.bcv.error;
}

async function loadTasa() {
  try {
    const r = await api("GET", "/api/tasa");
    setTasa(r.hoy);
    return r;
  } catch {
    return null;
  }
}

async function openTasa() {
  $("#tasa-error").textContent = "";
  $("#tasa-fecha").value = todayIso();
  $("#tasa-valor").value = "";
  openDialog(dlgTasa);
  const r = await loadTasa();
  if (r) renderTasa(r);
}

$("#btn-tasa").addEventListener("click", openTasa);

$("#btn-tasa-bcv").addEventListener("click", async (ev) => {
  const btn = ev.currentTarget;
  btn.disabled = true;
  btn.textContent = "Buscando…";
  $("#tasa-error").textContent = "";
  try {
    const r = await api("POST", "/api/tasa-bcv");
    setTasa(r.hoy);
    renderTasa(r);
    toast(`Tasa del BCV: Bs ${tasaTxt(r.buscada)}, del ${fmtDate(r.buscada.fecha)}`);
  } catch (e) {
    $("#tasa-error").textContent = e.message;
  } finally {
    btn.disabled = false;
    btn.textContent = "Buscar ahora en el BCV";
  }
});

$("#tasa-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  $("#tasa-error").textContent = "";
  try {
    const r = await api("POST", "/api/tasa", { valor: $("#tasa-valor").value, fecha: $("#tasa-fecha").value });
    setTasa(r.hoy);
    renderTasa(r);
    $("#tasa-valor").value = "";
    toast("Tasa guardada");
  } catch (e) {
    $("#tasa-error").textContent = e.message;
  }
});

// ---------------------------------------------------------------------------
// Cierre del día
// ---------------------------------------------------------------------------

const dlgCierre = $("#dlg-cierre");
let cierreDatos = null;

function openCierre() {
  const sel = $("#cierre-empresa");
  const actual = sel.value;
  sel.innerHTML = `<option value="">Todas las empresas</option>` +
    state.empresas.map((e) => `<option value="${e.id}">${esc(e.nombre)}</option>`).join("");
  sel.value = state.empresas.some((e) => String(e.id) === actual) ? actual : "";
  if (!$("#cierre-fecha").value) $("#cierre-fecha").value = todayIso();
  openDialog(dlgCierre);
  loadCierre();
}

async function loadCierre() {
  const body = $("#cierre-body");
  const fecha = $("#cierre-fecha").value || todayIso();
  const empresa = $("#cierre-empresa").value;
  try {
    const r = await api("GET", `/api/cierre?fecha=${fecha}${empresa ? `&empresa=${empresa}` : ""}`);
    cierreDatos = r;
    body.innerHTML = cierreHtml(r);
  } catch (e) {
    cierreDatos = null;
    body.innerHTML = `<p class="form-error">${esc(e.message)}</p>`;
  }
}

function cierreTotales(r) {
  return Object.entries(r.totales || {}).map(([m, t]) => `<div class="ct">
      <span class="stat-label">Entró en ${m === "Bs" ? "bolívares" : "dólares"}</span>
      <span class="stat-fig mono">${money(t.total, m)}</span>
      <ul class="formas">${Object.entries(t.formas).filter(([, v]) => v).map(([f, v]) =>
        `<li><span>${esc(FORMAS[f] || f)}</span><b class="mono">${money(v, m)}</b></li>`).join("")}</ul>
    </div>`).join("");
}

function cierreEquivalente(r) {
  if (!r.tasa) {
    return `<div class="ct ct-key"><span class="stat-label">Todo junto</span>
      <span class="hint">No hay tasa para este día.</span>
      <button class="stat-btn" type="button" data-cierre="tasa">Buscar o escribir la tasa</button></div>`;
  }
  const eq = r.equivalente;
  return `<div class="ct ct-key"><span class="stat-label">Todo junto</span>
      ${eq ? `<span class="stat-fig mono">${money(eq.en_bs, "Bs")}</span><span class="mono">${money(eq.en_usd, "USD")}</span>` : '<span class="stat-fig mono">0</span>'}
      <span class="hint">Tasa ${r.tasa.fuente === "bcv" ? "BCV" : "a mano"} del ${fmtDate(r.tasa.fecha)}: Bs ${tasaTxt(r.tasa)}</span></div>`;
}

function cierreHtml(r) {
  const reg = r.registrados || { salidas: 0, entradas: 0 };
  const resumen = `<p class="cierre-meta">Envíos registrados ese día: ${reg.salidas} ${reg.salidas === 1 ? "sale" : "salen"} y ${reg.entradas} ${reg.entradas === 1 ? "llega" : "llegan"}. Entregados: ${r.entregados}.</p>`;
  if (!r.movimientos.length) {
    return `${resumen}<div class="empty"><p class="empty-title">Ese día no entró dinero a la caja</p>
      <p>Aquí se suma lo cobrado en la oficina: los envíos que salen pagados y lo cancelado al retirar los de cobro a destino.</p></div>`;
  }
  const filas = r.movimientos.map((m) => `<tr>
      <td class="mono">${m.momento.slice(11, 16)}</td>
      <td>${esc(m.empresa)}</td>
      <td class="mono">${esc(m.guia) || '<span class="zero">sin guía</span>'}</td>
      <td>${esc(m.cliente.trim()) || '<span class="zero">Sin nombre</span>'}${m.nota ? `<small>${esc(m.nota)}</small>` : ""}${m.eliminado ? "<small>Envío eliminado</small>" : ""}</td>
      <td>${esc(m.persona || "")}</td>
      <td>${esc(FORMAS[m.forma] || "")}</td>
      <td class="r mono${m.monto < 0 ? " neg" : ""}">${money(m.monto, m.moneda)}</td>
    </tr>`).join("");
  return `${resumen}
    <div class="cierre-totales">${cierreTotales(r)}${cierreEquivalente(r)}</div>
    <div class="cierre-tabla"><table class="table table-mini">
      <thead><tr><th>Hora</th><th>Empresa</th><th>Guía</th><th>Cliente</th><th>Atendió</th><th>Forma</th><th class="r">Monto</th></tr></thead>
      <tbody>${filas}</tbody></table></div>
    <p class="hint">Un monto negativo es una corrección: el envío se cambió o se eliminó después de cobrado.</p>`;
}

$("#cierre-fecha").addEventListener("change", loadCierre);
$("#cierre-empresa").addEventListener("change", loadCierre);
$("#cierre-body").addEventListener("click", (ev) => {
  if (ev.target.closest("[data-cierre=tasa]")) openTasa();
});
$("#btn-cierre").addEventListener("click", openCierre);

$("#btn-cierre-print").addEventListener("click", () => {
  const r = cierreDatos;
  if (!r) return;
  const sel = $("#cierre-empresa");
  const emp = sel.value ? sel.options[sel.selectedIndex].text : "Todas las empresas";
  const totales = Object.entries(r.totales || {}).map(([m, t]) => `<div>
      <dt>Entró en ${m === "Bs" ? "bolívares" : "dólares"}</dt><dd>${money(t.total, m)}</dd>
      ${Object.entries(t.formas).filter(([, v]) => v).map(([f, v]) => `<small>${esc(FORMAS[f] || f)}: ${money(v, m)}</small>`).join("")}
    </div>`).join("");
  const eq = r.tasa && r.equivalente
    ? `<div class="p-saldo"><dt>Todo junto (tasa ${fmtDate(r.tasa.fecha)}: Bs ${tasaTxt(r.tasa)})</dt>
       <dd>${money(r.equivalente.en_bs, "Bs")} · ${money(r.equivalente.en_usd, "USD")}</dd></div>` : "";
  const filas = r.movimientos.map((m) => `<tr>
      <td class="p-nw">${m.momento.slice(11, 16)}</td><td>${esc(m.empresa)}</td><td class="mono">${esc(m.guia)}</td>
      <td>${esc(m.cliente.trim())}</td><td>${esc(m.persona || "")}</td><td>${esc(FORMAS[m.forma] || "")}</td>
      <td class="p-r p-nw">${money(m.monto, m.moneda)}</td></tr>`).join("");
  const reg = r.registrados || { salidas: 0, entradas: 0 };
  const html = `
    ${printHead(`Cierre del día ${fmtDate(r.fecha)}`, `${esc(state.oficina || "Control de envíos")} · ${esc(emp)}`)}
    <div class="p-meta"><span>Envíos registrados: ${reg.salidas} ${reg.salidas === 1 ? "sale" : "salen"} y ${reg.entradas} ${reg.entradas === 1 ? "llega" : "llegan"}. Entregados: ${r.entregados}.</span>
      <span>Impreso el ${nowStamp()} por ${esc(state.yo.nombre)}</span></div>
    <dl class="p-montos">${totales || "<div><dt>Caja</dt><dd>Sin movimientos</dd></div>"}${eq}</dl>
    ${filas ? `<table class="p-table p-cierre"><thead><tr><th>Hora</th><th>Empresa</th><th>Guía</th><th>Cliente</th>
      <th>Atendió</th><th>Forma</th><th class="p-r">Monto</th></tr></thead><tbody>${filas}</tbody></table>` : ""}
    <div class="p-firmas"><span>Entregó</span><span>Recibió</span></div>`;
  printNow(html, "cierre", `Cierre ${r.fecha}`);
});

// ---------------------------------------------------------------------------
// Empresas (administración)
// ---------------------------------------------------------------------------

const dlgEmp = $("#dlg-empresas");

function renderEmpresas() {
  $("#emp-list").innerHTML = state.empresas.map((e) => `
    <li data-id="${e.id}">
      <label class="emp-name"><span class="sr">Nombre</span>
        <input value="${esc(e.nombre)}" maxlength="40" data-rename="${e.id}"></label>
      <span class="count">${e.envios} ${e.envios === 1 ? "envío" : "envíos"}</span>
      ${e.envios ? "" : `<button class="btn btn-danger-ghost" type="button" data-del="${e.id}">Borrar</button>`}
    </li>`).join("");
}

function openEmpresas(focusAdd) {
  $("#emp-error").textContent = "";
  renderEmpresas();
  openDialog(dlgEmp);
  if (focusAdd) setTimeout(() => $("#emp-nombre").focus(), 60);
}

$("#btn-empresas").addEventListener("click", () => openEmpresas(false));

$("#emp-add").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const input = $("#emp-nombre");
  const nombre = input.value.trim();
  if (!nombre) return;
  try {
    const e = await api("POST", "/api/empresas", { nombre });
    input.value = "";
    await loadEmpresas();
    renderEmpresas();
    state.empresaId = e.id;
    localStorage.setItem("envios-empresa", String(e.id));
    renderTabs();
    loadAll(true);
    toast(`${nombre} agregada`);
  } catch (err) {
    $("#emp-error").textContent = err.message;
  }
});

$("#emp-list").addEventListener("change", async (ev) => {
  const id = ev.target.dataset.rename;
  if (!id) return;
  const nombre = ev.target.value.trim();
  try {
    await api("PUT", `/api/empresas/${id}`, { nombre });
    await loadEmpresas();
    renderTabs();
    toast("Nombre cambiado");
    $("#emp-error").textContent = "";
  } catch (err) {
    $("#emp-error").textContent = err.message;
  }
});

$("#emp-list").addEventListener("click", async (ev) => {
  const id = ev.target.dataset && ev.target.dataset.del;
  if (!id) return;
  const emp = state.empresas.find((e) => e.id === Number(id));
  if (!window.confirm(`¿Borrar la pestaña ${emp ? emp.nombre : ""}? No tiene envíos.`)) return;
  try {
    await api("DELETE", `/api/empresas/${id}`);
    await loadEmpresas();
    if (state.empresaId === Number(id)) state.empresaId = (state.empresas[0] || {}).id || null;
    renderEmpresas();
    renderTabs();
    loadAll(true);
  } catch (err) {
    $("#emp-error").textContent = err.message;
  }
});

// ---------------------------------------------------------------------------
// Ajustes (administración)
// ---------------------------------------------------------------------------

const dlgAj = $("#dlg-ajustes");

async function openAjustes() {
  $("#aj-oficina-nombre").value = state.oficina;
  $("#aj-error").textContent = "";
  renderUpdate();
  openDialog(dlgAj);
  let traerListo = null;
  if (state.modo === "nube") {
    if (!respaldando) $("#respaldo-estado").textContent = "";
    traerListo = revisarTraer();
  }
  try {
    const r = await api("GET", "/api/ajustes");
    $("#aj-dias").value = r.dias_retirar;
  } catch (e) {
    $("#aj-error").textContent = e.message;
  }
  // Quien abre Ajustes desde el aviso de arriba necesita ver ya la sección de traer los datos
  await traerListo;
}
$("#btn-ajustes").addEventListener("click", openAjustes);

$("#aj-oficina").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  try {
    const r = await api("PUT", "/api/ajustes", {
      oficina: $("#aj-oficina-nombre").value,
      dias_retirar: Number($("#aj-dias").value),
    });
    state.oficina = r.oficina;
    $("#office-name").textContent = r.oficina;
    $("#aj-error").textContent = "";
    toast("Ajustes guardados");
    loadAll();
  } catch (e) {
    $("#aj-error").textContent = e.message;
  }
});

// ---- Personas ----

const dlgPer = $("#dlg-personas");
let personas = [];

async function openPersonas() {
  $("#per-error").textContent = "";
  openDialog(dlgPer);
  await loadPersonas();
}

async function loadPersonas() {
  try {
    personas = await api("GET", "/api/personas");
    renderPersonas();
  } catch (e) {
    $("#per-error").textContent = e.message;
  }
}

function renderPersonas() {
  $("#per-list").innerHTML = personas.map((p) => {
    const yo = p.id === state.yo.id;
    const estado = !p.activo ? "Desactivada"
      : (p.tiene_pin === 0 || p.tiene_pin === false) ? "Sin PIN: ponle uno para que pueda entrar"
      : (p.ultima ? `Entró por última vez el ${fmtStamp(p.ultima)}` : "Todavía no ha entrado");
    return `<li class="${p.activo ? "" : "per-off"}" data-id="${p.id}">
      <div class="per-main">
        <label class="emp-name"><span class="sr">Nombre</span>
          <input value="${esc(p.nombre)}" maxlength="40" data-per-nombre="${p.id}"></label>
        <span class="hint">${yo ? "Eres tú. " : ""}${esc(estado)}</span>
      </div>
      <label class="per-rol"><span class="sr">Puede</span>
        <select data-per-rol="${p.id}" ${yo ? "disabled" : ""}>
          <option value="empleado" ${p.rol === "empleado" ? "selected" : ""}>Empleado</option>
          <option value="admin" ${p.rol === "admin" ? "selected" : ""}>Administración</option>
        </select></label>
      <button class="btn btn-sm" type="button" data-per-pin="${p.id}">Nuevo PIN</button>
      ${yo ? "" : `<button class="btn btn-sm" type="button" data-per-activo="${p.id}">${p.activo ? "Desactivar" : "Activar"}</button>`}
      <form class="per-pin" data-per-pinform="${p.id}" hidden autocomplete="off">
        <input type="password" inputmode="numeric" maxlength="32" placeholder="PIN nuevo de ${esc(p.nombre)}" aria-label="PIN nuevo">
        <button class="btn btn-sm btn-primary" type="submit">Guardar PIN</button>
      </form>
    </li>`;
  }).join("");
}

async function cambiarPersona(id, datos, aviso) {
  $("#per-error").textContent = "";
  try {
    await api("PUT", `/api/personas/${id}`, datos);
    toast(aviso);
  } catch (e) {
    $("#per-error").textContent = e.message;
  }
  await loadPersonas();
}

$("#per-list").addEventListener("change", (ev) => {
  const t = ev.target;
  if (t.dataset.perNombre) cambiarPersona(t.dataset.perNombre, { nombre: t.value.trim() }, "Nombre cambiado");
  if (t.dataset.perRol) cambiarPersona(t.dataset.perRol, { rol: t.value }, "Permisos cambiados. Esa persona entra de nuevo.");
});

$("#per-list").addEventListener("click", (ev) => {
  const pin = ev.target.closest("[data-per-pin]");
  if (pin) {
    const f = $(`[data-per-pinform="${pin.dataset.perPin}"]`);
    f.hidden = !f.hidden;
    if (!f.hidden) $("input", f).focus();
    return;
  }
  const act = ev.target.closest("[data-per-activo]");
  if (act) {
    const p = personas.find((x) => x.id === Number(act.dataset.perActivo));
    if (p.activo && !window.confirm(`¿Desactivar a ${p.nombre}? No podrá entrar. Lo que registró queda con su nombre.`)) return;
    cambiarPersona(p.id, { activo: !p.activo }, p.activo ? `${p.nombre} ya no puede entrar` : `${p.nombre} puede entrar de nuevo`);
  }
});

$("#per-list").addEventListener("submit", (ev) => {
  ev.preventDefault();
  const f = ev.target.closest("[data-per-pinform]");
  if (!f) return;
  const pin = $("input", f).value;
  if (pin.length < 4) {
    $("#per-error").textContent = "El PIN debe tener al menos 4 caracteres";
    return;
  }
  cambiarPersona(f.dataset.perPinform, { pin }, "PIN cambiado. Esa persona entra de nuevo con el PIN nuevo.");
});

$("#per-add").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  $("#per-error").textContent = "";
  const nombre = $("#per-nombre").value.trim();
  const pin = $("#per-pin").value;
  if (!nombre) {
    $("#per-error").textContent = "Escribe el nombre";
    return;
  }
  if (pin.length < 4) {
    $("#per-error").textContent = "El PIN debe tener al menos 4 caracteres";
    return;
  }
  try {
    await api("POST", "/api/personas", { nombre, pin, rol: $("#per-rol").value });
    $("#per-nombre").value = "";
    $("#per-pin").value = "";
    $("#per-rol").value = "empleado";
    toast(`${nombre} agregada`);
    await loadPersonas();
  } catch (e) {
    $("#per-error").textContent = e.message;
  }
});

$("#btn-personas").addEventListener("click", openPersonas);

// ---- Bitácora ----

const dlgBit = $("#dlg-bitacora");

async function openBitacora() {
  if (!$("#bit-fecha").value) $("#bit-fecha").value = todayIso();
  openDialog(dlgBit);
  try {
    const lista = await api("GET", "/api/personas");
    const sel = $("#bit-persona");
    const actual = sel.value;
    sel.innerHTML = `<option value="">Todas</option>` + lista.map((p) => `<option value="${p.id}">${esc(p.nombre)}</option>`).join("");
    sel.value = lista.some((p) => String(p.id) === actual) ? actual : "";
  } catch { /* se ve sin filtro de persona */ }
  loadBitacora();
}

async function loadBitacora() {
  const p = new URLSearchParams();
  if ($("#bit-fecha").value) p.set("fecha", $("#bit-fecha").value);
  if ($("#bit-persona").value) p.set("persona", $("#bit-persona").value);
  const ol = $("#bit-list");
  try {
    const rows = await api("GET", `/api/bitacora?${p}`);
    ol.innerHTML = rows.length ? rows.map((b) => `<li>
        <span class="mono">${fmtCorto(b.momento)}</span>
        <b>${esc(b.persona || "Sistema")}</b>
        <span>${esc(b.detalle || ACCION_TXT[b.accion] || b.accion)}</span>
        <span class="mono muted">${b.guia ? esc(b.guia) : (b.envio_id ? `N.º ${b.envio_id}` : "")}</span>
      </li>`).join("") : `<li class="bit-empty"><span>Nada anotado ese día.</span></li>`;
  } catch (e) {
    ol.innerHTML = `<li><span class="form-error">${esc(e.message)}</span></li>`;
  }
}
$("#bit-fecha").addEventListener("change", loadBitacora);
$("#bit-persona").addEventListener("change", loadBitacora);
$("#btn-bitacora").addEventListener("click", openBitacora);

// ---------------------------------------------------------------------------
// Mi cuenta
// ---------------------------------------------------------------------------

const dlgCuenta = $("#dlg-cuenta");

function openCuenta() {
  $("#cuenta-quien").textContent = `${state.yo.nombre}, ${esAdmin() ? "administración" : "empleado"}${state.oficina ? ` en ${state.oficina}` : ""}.`;
  $("#aj-pin-actual").value = "";
  $("#aj-pin-nuevo").value = "";
  $("#cuenta-error").textContent = "";
  openDialog(dlgCuenta);
}
$("#btn-cuenta").addEventListener("click", openCuenta);

$("#aj-pin").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const nuevo = $("#aj-pin-nuevo").value;
  if (nuevo.length < 4) {
    $("#cuenta-error").textContent = "El PIN nuevo debe tener al menos 4 caracteres";
    return;
  }
  try {
    await api("POST", "/api/pin", { actual: $("#aj-pin-actual").value, nuevo });
    $("#aj-pin-actual").value = "";
    $("#aj-pin-nuevo").value = "";
    $("#cuenta-error").textContent = "";
    toast("PIN cambiado");
  } catch (e) {
    $("#cuenta-error").textContent = e.message;
  }
});

async function salir() {
  try { await api("POST", "/api/salir"); } catch { /* igual se va */ }
  boot();
}
$("#btn-salir").addEventListener("click", salir);
$("#btn-salir-2").addEventListener("click", salir);

// ---------------------------------------------------------------------------
// Actualizaciones: la versión nueva se publica en GitHub y se instala desde la PC
// principal. El servidor la descarga, la copia encima y se reinicia solo.
// ---------------------------------------------------------------------------

const upd = { info: null, busy: false };

function renderUpdate() {
  if (upd.busy) return;
  const i = upd.info;
  const estado = $("#upd-estado");
  const instalar = $("#btn-upd-instalar");
  const notas = $("#upd-notas");
  instalar.hidden = true;
  notas.hidden = true;
  const actual = $("#version").textContent;
  if (!i) {
    estado.textContent = `Versión instalada: ${actual}`;
    return;
  }
  if (i.error) {
    estado.textContent = `Versión instalada: ${actual}. ${i.error}`;
    return;
  }
  if (!i.disponible) {
    estado.textContent = `Tienes la última versión (v${i.actual})`;
    return;
  }
  estado.textContent = `Hay una versión nueva: v${i.ultima}. Tienes la v${i.actual}.`;
  if (i.notas) {
    notas.textContent = i.notas;
    notas.hidden = false;
  }
  if (i.puede_instalar) {
    instalar.textContent = `Actualizar a v${i.ultima}`;
    instalar.hidden = false;
  } else if (i.motivo) {
    estado.textContent += ` ${i.motivo}`;
  }
}

async function checkUpdate(force) {
  try {
    upd.info = await api("GET", `/api/actualizacion${force ? "?forzar=1" : ""}`);
  } catch (e) {
    upd.info = { error: e.message };
  }
  renderUpdate();
  const show = Boolean(upd.info && upd.info.puede_instalar);
  $("#update-bar").hidden = !show;
  if (show) $("#update-bar-text").textContent = `Hay una versión nueva del sistema: v${upd.info.ultima}`;
}

$("#btn-upd-buscar").addEventListener("click", async (ev) => {
  const btn = ev.currentTarget;
  btn.disabled = true;
  btn.textContent = "Buscando…";
  $("#aj-error").textContent = "";
  await checkUpdate(true);
  btn.disabled = false;
  btn.textContent = "Buscar actualización";
});

$("#btn-update-bar").addEventListener("click", async () => {
  await openAjustes();
  $(state.modo === "nube" ? "#aj-traer" : "#aj-update").scrollIntoView({ block: "nearest" });
});

async function waitForVersion(version) {
  const until = Date.now() + 90000;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 1500));
    try {
      const res = await fetch("/api/estado", { credentials: "same-origin", cache: "no-store" });
      const st = await res.json();
      if (st.version === version) {
        location.reload();
        return;
      }
    } catch { /* todavía se está reiniciando */ }
  }
  upd.busy = false;
  $("#upd-estado").textContent = "La versión nueva quedó instalada pero no volvió a abrir sola. Ábrela con el acceso directo «Control de envíos» del escritorio.";
}

$("#btn-upd-instalar").addEventListener("click", async (ev) => {
  if (upd.busy) return;
  const btn = ev.currentTarget;
  upd.busy = true;
  btn.disabled = true;
  $("#btn-upd-buscar").disabled = true;
  $("#aj-error").textContent = "";
  btn.textContent = "Descargando…";
  $("#upd-estado").textContent = "Descargando e instalando la versión nueva. Tarda alrededor de un minuto; no cierres el sistema.";
  try {
    const r = await api("POST", "/api/actualizacion");
    btn.textContent = "Reiniciando…";
    $("#upd-estado").textContent = `Versión ${r.version} instalada. El sistema se está reiniciando y esta ventana se recarga sola.`;
    await waitForVersion(r.version);
  } catch (e) {
    upd.busy = false;
    btn.disabled = false;
    $("#btn-upd-buscar").disabled = false;
    $("#aj-error").textContent = e.message;
    renderUpdate();
  }
});

// ---------------------------------------------------------------------------
// Conectar un teléfono: QR y dirección de esta PC en el wifi
// ---------------------------------------------------------------------------

const dlgTel = $("#dlg-telefono");

async function openPhone() {
  $("#tel-qr").innerHTML = "";
  $("#tel-urls").innerHTML = "";
  openDialog(dlgTel);
  try {
    const r = await api("GET", "/api/telefono");
    if (!r.lan) {
      $("#tel-body").hidden = true;
      $("#tel-note").textContent = "El sistema se abrió solo para esta PC, así que los teléfonos no pueden entrar. Ciérralo y ábrelo de nuevo sin la opción --solo-esta-pc.";
      return;
    }
    $("#tel-body").hidden = false;
    $("#tel-note").textContent = "Funciona mientras esta PC esté encendida y el sistema abierto.";
    // El SVG lo genera el servidor a partir de su propia dirección; no lleva datos del usuario.
    $("#tel-qr").innerHTML = r.qr || "";
    $("#tel-qr").hidden = !r.qr;
    $("#tel-urls").innerHTML = r.urls.length
      ? r.urls.map((u) => `<p class="phone-url">${esc(u)}</p>`).join("")
      : `<p class="hint">Esta PC no está conectada a ninguna red. Conéctala al wifi o al cable de la oficina.</p>`;
  } catch (e) {
    $("#tel-note").textContent = e.message;
  }
}

$("#btn-telefono").addEventListener("click", () => abrirTelefonos());

// ---------------------------------------------------------------------------
// En la nube: los teléfonos y computadoras autorizados, el respaldo y traer los datos de la PC
// ---------------------------------------------------------------------------

function abrirTelefonos() {
  return state.modo === "nube" ? openEquipos() : openPhone();
}

const dlgEq = $("#dlg-equipos");

async function openEquipos() {
  $("#eq-error").textContent = "";
  $("#eq-codigo").hidden = true;
  $("#eq-qr").innerHTML = "";
  $("#eq-nombre").value = "";
  openDialog(dlgEq);
  if (esAdmin()) await loadEquipos();
}

async function loadEquipos() {
  try {
    renderEquipos(await api("GET", "/api/equipos"));
  } catch (e) {
    $("#eq-error").textContent = e.message;
  }
}

function renderEquipos(r) {
  const codigos = r.codigos.map((k) => `<li class="eq-espera">
      <div class="per-main"><span>${esc(k.nombre)}</span>
        <span class="hint">Tiene un código sin usar hasta las ${esc(String(k.vence).slice(11, 16))}</span></div>
    </li>`);
  const equipos = r.equipos.map((q) => {
    const uso = !q.activo ? `Sin permiso desde el ${fmtStamp(q.quitado)}`
      : (q.ultimo ? `Se usó por última vez el ${fmtStamp(q.ultimo)}` : `Autorizado el ${fmtStamp(q.creado)}`);
    return `<li class="${q.activo ? "" : "per-off"}">
      <div class="per-main">
        <label class="emp-name"><span class="sr">Nombre</span>
          <input value="${esc(q.nombre)}" maxlength="40" data-eq-nombre="${q.id}"${q.activo ? "" : " disabled"}></label>
        <span class="hint">${q.este ? "Es este equipo. " : ""}${esc(uso)}${q.por ? `. Lo autorizó ${esc(q.por)}` : ""}</span>
      </div>
      ${q.activo && !q.este ? `<button class="btn btn-sm" type="button" data-eq-quitar="${q.id}">Quitar el permiso</button>` : ""}
    </li>`;
  });
  $("#eq-list").innerHTML = codigos.concat(equipos).join("");
}

$("#eq-add").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const btn = $("button[type=submit]", ev.currentTarget);
  $("#eq-error").textContent = "";
  const nombre = $("#eq-nombre").value.trim();
  if (!nombre) {
    $("#eq-error").textContent = "Ponle un nombre para reconocerlo, por ejemplo «Teléfono de Ana»";
    $("#eq-nombre").focus();
    return;
  }
  btn.disabled = true;
  try {
    const r = await api("POST", "/api/equipos", { nombre });
    // El QR lleva la dirección del sistema con el código: al abrirla, el equipo queda autorizado
    $("#eq-qr").innerHTML = QR.svg(`${location.origin}/#equipo=${r.codigo}`, { etiqueta: `Código QR para autorizar «${r.nombre}»` });
    $("#eq-num").textContent = `${r.codigo.slice(0, 4)} ${r.codigo.slice(4)}`;
    $("#eq-vence").textContent = `Para «${r.nombre}». Sirve una sola vez y vence a las ${r.vence.slice(11, 16)}, en ${r.minutos} minutos.`;
    $("#eq-dir").textContent = location.host;
    $("#eq-codigo").hidden = false;
    $("#eq-nombre").value = "";
    await loadEquipos();
  } catch (e) {
    $("#eq-error").textContent = e.message;
  } finally {
    btn.disabled = false;
  }
});

$("#eq-list").addEventListener("change", async (ev) => {
  const id = ev.target.dataset.eqNombre;
  if (!id) return;
  $("#eq-error").textContent = "";
  try {
    await api("PUT", `/api/equipos/${id}`, { nombre: ev.target.value.trim() });
    toast("Nombre cambiado");
  } catch (e) {
    $("#eq-error").textContent = e.message;
  }
  await loadEquipos();
});

$("#eq-list").addEventListener("click", async (ev) => {
  const b = ev.target.closest("[data-eq-quitar]");
  if (!b) return;
  const id = b.dataset.eqQuitar;
  const nombre = $(`[data-eq-nombre="${id}"]`).value;
  if (!window.confirm(`¿Quitarle el permiso a «${nombre}»? Ya no podrá abrir el sistema hasta que lo autorices otra vez con un código nuevo.`)) return;
  $("#eq-error").textContent = "";
  try {
    await api("DELETE", `/api/equipos/${id}`);
    toast(`«${nombre}» ya no puede abrir el sistema`);
  } catch (e) {
    $("#eq-error").textContent = e.message;
  }
  await loadEquipos();
});

$("#btn-equipos").addEventListener("click", openEquipos);

// ---- Lo largo (el respaldo y traer los datos) muestra cómo va: una barra y «Envíos: 120 de 300»

const PASOS = {
  empresas: "Empresas", personas: "Personas", ajustes: "Ajustes", envios: "Envíos",
  cobros: "Cobros", tasas: "Tasas", fotos: "Fotos", bitacora: "Bitácora",
};

function mostrarAvance(caja, a) {
  caja.hidden = false;
  const barra = $("progress", caja);
  barra.max = Math.max(1, a.total);
  barra.value = Math.min(a.hechos, a.total);
  $("span", caja).textContent = `${PASOS[a.paso] || a.paso}: ${a.hechos} de ${a.total}`;
}

function selloArchivo() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

// ---- El respaldo de la nube: la página pide cada tabla por partes y cada foto, y arma el zip aquí

let respaldando = false;

$("#btn-respaldo-nube").addEventListener("click", async (ev) => {
  if (respaldando) return;
  const btn = ev.currentTarget;
  const caja = $("#respaldo-avance");
  respaldando = true;
  btn.disabled = true;
  $("#aj-error").textContent = "";
  $("#respaldo-estado").textContent = "Preparando el respaldo. Puedes seguir trabajando; al terminar se descarga solo.";
  try {
    const { zip, faltan } = await Traer.respaldar(pedir, Respaldo.armarZip, (a) => mostrarAvance(caja, a));
    descargar(new Blob([zip], { type: "application/zip" }), `respaldo-envios-nube-${selloArchivo()}.zip`);
    $("#respaldo-estado").textContent = faltan
      ? `Listo. ${faltan === 1 ? "Una foto ya no estaba" : `${faltan} fotos ya no estaban`} en la nube y no van en el archivo.`
      : "Listo. Guarda el archivo en un pendrive o en Drive.";
  } catch (e) {
    $("#respaldo-estado").textContent = "";
    $("#aj-error").textContent = e.message;
  } finally {
    respaldando = false;
    caja.hidden = true;
    btn.disabled = false;
  }
});

// ---- Traer los datos de la PC (o de un respaldo de la nube) a una nube que todavía no tiene envíos

const traer = { datos: null, huella: "", cuenta: null, estado: null, ocupado: false };

async function revisarImportacion() {
  try {
    const r = await api("GET", "/api/importar");
    const enCurso = Boolean(r.estado && !r.estado.terminado);
    $("#update-bar").hidden = !enCurso;
    if (enCurso) {
      $("#update-bar-text").textContent = "Los datos de la PC quedaron a medio traer. Mientras tanto no se pueden registrar envíos.";
      $("#btn-update-bar").textContent = "Seguir";
    }
  } catch { /* se ve en Ajustes */ }
}

async function revisarTraer() {
  if (traer.ocupado) return;
  let r;
  try {
    r = await api("GET", "/api/importar");
  } catch {
    $("#aj-traer").hidden = true;
    return;
  }
  const st = r.estado;
  const enCurso = Boolean(st && !st.terminado);
  traer.estado = st;
  $("#aj-traer").hidden = !(r.puede || (st && st.terminado));
  $("#traer-ayuda").hidden = !r.puede;
  $("#traer-acciones").hidden = !r.puede;
  $("#btn-traer-deshacer").hidden = !enCurso;
  $("#btn-traer").hidden = !(r.puede && traer.datos);
  let txt = "";
  if (st && st.terminado) {
    const t = st.traidos || {};
    txt = `Ya se trajeron los datos de la PC el ${fmtStamp(st.fin)}: ${t.envios} envíos y ${t.fotos} fotos.`;
  } else if (enCurso) {
    txt = `Los datos de la PC quedaron a medio traer (empezó ${st.por || "la administración"} el ${fmtStamp(st.inicio)}). Mientras tanto no se pueden registrar envíos. Elige el mismo respaldo para seguir donde quedó, o deshaz lo traído.`;
  }
  if (r.puede && traer.datos) txt = traer.resumen;
  $("#traer-estado").textContent = txt;
}

// Lo que cambia al traer o deshacer: las empresas, la lista, la tasa y el nombre de la oficina
async function recargarTodo() {
  await loadEmpresas();
  if (!state.empresas.some((e) => e.id === state.empresaId)) state.empresaId = (state.empresas[0] || {}).id || null;
  renderTabs();
  loadAll(true);
  loadTasa();
  try {
    const aj = await api("GET", "/api/ajustes");
    state.oficina = aj.oficina;
    $("#office-name").textContent = aj.oficina;
    $("#aj-oficina-nombre").value = aj.oficina;
    $("#aj-dias").value = aj.dias_retirar;
  } catch { /* se ve al abrir Ajustes */ }
}

$("#traer-archivo").addEventListener("change", async (ev) => {
  const input = ev.target;
  const archivo = input.files && input.files[0];
  if (!archivo) return;
  $("#aj-error").textContent = "";
  traer.datos = null;
  $("#btn-traer").hidden = true;
  $("#traer-estado").textContent = "Leyendo el respaldo…";
  try {
    const bytes = new Uint8Array(await archivo.arrayBuffer());
    const datos = await Respaldo.leer(bytes);
    const n = Traer.revisar(datos);
    traer.huella = await Traer.huellaDe(bytes);
    traer.datos = datos;
    traer.cuenta = n;
    traer.resumen = `«${archivo.name}» trae ${n.envios} ${n.envios === 1 ? "envío" : "envíos"} y ${n.fotos} ${n.fotos === 1 ? "foto" : "fotos"}.`;
    $("#traer-estado").textContent = traer.resumen;
    $("#btn-traer").hidden = false;
    $("#btn-traer").focus();
  } catch (e) {
    $("#traer-estado").textContent = "";
    $("#aj-error").textContent = e.message;
  } finally {
    input.value = "";
  }
});

$("#btn-traer").addEventListener("click", async (ev) => {
  if (!traer.datos || traer.ocupado) return;
  const n = traer.cuenta;
  if (!window.confirm(`¿Traer a la nube ${n.envios} envíos y ${n.fotos} fotos? Mientras se traen no se pueden registrar envíos.`)) return;
  const btn = ev.currentTarget;
  const caja = $("#traer-avance");
  traer.ocupado = true;
  btn.disabled = true;
  $("#traer-acciones").hidden = true;
  $("#aj-error").textContent = "";
  $("#traer-estado").textContent = "Trayendo los datos. Deja esta ventana abierta hasta que termine.";
  let listo = false;
  try {
    const fin = await Traer.subir(traer.datos, traer.huella, pedir, (a) => mostrarAvance(caja, a));
    const t = (fin.estado && fin.estado.traidos) || {};
    listo = true;
    traer.datos = null;
    $("#update-bar").hidden = true;
    $("#traer-ayuda").hidden = true;
    $("#btn-traer-deshacer").hidden = true;
    $("#traer-estado").textContent = `Listo: llegaron ${t.envios} envíos y ${t.fotos} fotos${fin.sinFoto ? ` (${fin.sinFoto} no venían en el respaldo)` : ""}. Ahora ponle un PIN nuevo a cada persona en «Personas y PIN».`;
    await recargarTodo();
  } catch (e) {
    $("#aj-error").textContent = `${e.message.replace(/[.\s]+$/, "")}. Si se cortó, toca «Traer los datos» otra vez: sigue donde quedó.`;
  } finally {
    traer.ocupado = false;
    caja.hidden = true;
    btn.disabled = false;
    if (!listo) revisarTraer();
  }
});

$("#btn-traer-deshacer").addEventListener("click", async (ev) => {
  const st = traer.estado;
  if (!st || traer.ocupado) return;
  if (!window.confirm("¿Deshacer lo que se trajo de la PC? Se quitan de la nube todos los envíos, cobros y fotos que llegaron. El respaldo de la PC no cambia.")) return;
  const btn = ev.currentTarget;
  btn.disabled = true;
  $("#aj-error").textContent = "";
  try {
    await api("POST", "/api/importar/deshacer", { huella: st.huella });
    traer.datos = null;
    $("#update-bar").hidden = true;
    toast("Se deshizo lo que se trajo de la PC");
    await recargarTodo();
  } catch (e) {
    $("#aj-error").textContent = e.message;
  } finally {
    btn.disabled = false;
    revisarTraer();
  }
});

// ---------------------------------------------------------------------------
// Ayuda, menú del teléfono y atajos
// ---------------------------------------------------------------------------

const dlgAyuda = $("#dlg-ayuda");

function openAyuda(seccion) {
  openDialog(dlgAyuda);
  const s = $(`#${seccion || "ayuda-lista"}`);
  for (const x of $$("#ayuda section")) x.classList.toggle("aqui", x === s);
  requestAnimationFrame(() => s && s.scrollIntoView({ block: "start" }));
}

function ayudaAqui() {
  if (sheet.open) return "ayuda-hoja";
  if (dlgCierre.open) return "ayuda-cierre";
  return "ayuda-lista";
}
$("#btn-ayuda").addEventListener("click", () => openAyuda(ayudaAqui()));

const dlgMenu = $("#dlg-menu");
const IR = {
  cierre: openCierre,
  tasa: openTasa,
  telefono: abrirTelefonos,
  empresas: () => openEmpresas(false),
  personas: openPersonas,
  bitacora: openBitacora,
  ajustes: openAjustes,
  cuenta: openCuenta,
  ayuda: () => openAyuda("ayuda-lista"),
};
$("#btn-menu").addEventListener("click", () => {
  $("#menu-quien").textContent = `${state.yo.nombre}${state.oficina ? ` · ${state.oficina}` : ""}`;
  openDialog(dlgMenu);
});
$("#menu-list").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-go]");
  if (!b) return;
  closeDialog(dlgMenu);
  IR[b.dataset.go]();
});

document.addEventListener("keydown", (ev) => {
  if ($("#app").hidden) return;
  if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && ev.key.toLowerCase() === "s") {
    if (sheet.open) {
      ev.preventDefault();
      form.requestSubmit();
    }
    return;
  }
  if (ev.ctrlKey || ev.metaKey || ev.target.closest("input, textarea, select, [contenteditable]")) return;
  const abierta = $$("dialog").some((d) => d.open);
  if (ev.altKey) {
    const m = /^Digit([1-9])$/.exec(ev.code);
    if (m && !abierta) {
      const emp = state.empresas[Number(m[1]) - 1];
      if (emp) {
        ev.preventDefault();
        selectEmpresa(emp.id);
      }
    }
    return;
  }
  if (ev.key === "?") {
    ev.preventDefault();
    openAyuda(ayudaAqui());
    return;
  }
  if (abierta) return;
  const k = ev.key.toLowerCase();
  if (k === "n") {
    ev.preventDefault();
    openSheet(null);
  } else if (k === "/") {
    ev.preventDefault();
    $("#q").focus();
    $("#q").select();
  } else if (k === "c") {
    ev.preventDefault();
    openCierre();
  }
});

$("#btn-theme").addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "oscuro" ? "claro" : "oscuro";
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem("envios-tema", next); } catch { /* sin almacenamiento */ }
});

// Cuando se vuelve a la pestaña del navegador, trae lo que otros registraron.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && !$("#app").hidden && !sheet.open) {
    loadAll();
    loadTasa();
  }
});

boot();
