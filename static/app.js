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
const TEXT_FIELDS = [
  "guia", "rem_nombre", "rem_apellido", "rem_cedula", "rem_cel", "destino", "rem_paquete",
  "des_nombre", "des_apellido", "des_cedula", "des_cel", "des_paquete", "notas",
];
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
  seq: 0,
};

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => (
  { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
));

const nf = new Intl.NumberFormat("es-VE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const money = (cents, moneda) => `${moneda === "Bs" ? "Bs" : "$"} ${nf.format((cents || 0) / 100)}`;
const centsToInput = (cents) => (cents ? (cents / 100).toFixed(2).replace(".", ",") : "");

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
const fullName = (n, a) => [n, a].filter(Boolean).join(" ");

const ICON_OUT = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5 11 11 5M6 5h5v5"/></svg>';
const ICON_IN = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M11 5 5 11M10 11H5V6"/></svg>';

async function api(method, path, body) {
  const opts = {
    method,
    credentials: "same-origin",
    headers: { "X-Requested-With": "control-envios" },
  };
  if (body !== undefined) {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, opts);
  } catch {
    throw new Error("No hay conexión con la PC de la oficina");
  }
  const data = (res.headers.get("Content-Type") || "").includes("json") ? await res.json() : null;
  if (res.status === 401 && !["/api/entrar", "/api/configurar"].includes(path)) {
    boot();
    throw new Error((data && data.error) || "Sesión vencida");
  }
  if (!res.ok) throw new Error((data && data.error) || "Algo salió mal");
  return data;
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
  }, 2400);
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
  }, reduceMotion.matches ? 0 : 140);
}

// ---------------------------------------------------------------------------
// Acceso
// ---------------------------------------------------------------------------

let gateMode = "login";

async function boot() {
  let st;
  try {
    st = await api("GET", "/api/estado");
  } catch (e) {
    document.body.textContent = e.message;
    return;
  }
  $("#version").textContent = `v${st.version}`;
  state.oficina = st.oficina || "";
  if (!st.sesion) {
    showGate(st);
    return;
  }
  enterApp();
}

function showGate(st) {
  for (const d of $$("dialog")) if (d.open) d.close();
  $("#app").hidden = true;
  $("#gate").hidden = false;
  gateMode = st.configurado ? "login" : "setup";
  $("#gate-setup").hidden = gateMode !== "setup";
  $("#gate-login").hidden = gateMode !== "login";
  $("#gate-office").textContent = st.configurado ? state.oficina : "";
  $("#gate-submit").textContent = gateMode === "setup" ? "Crear PIN y entrar" : "Entrar";
  $("#gate-error").textContent = "";
  $("#login-pin").value = "";
  const first = gateMode === "setup" ? $("#setup-oficina") : $("#login-pin");
  setTimeout(() => first.focus(), 50);
}

$("#gate-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const err = $("#gate-error");
  const btn = $("#gate-submit");
  err.textContent = "";
  try {
    btn.disabled = true;
    if (gateMode === "setup") {
      const pin = $("#setup-pin").value;
      if (pin.length < 4) throw new Error("El PIN debe tener al menos 4 caracteres");
      if (pin !== $("#setup-pin2").value) throw new Error("Los dos PIN no coinciden");
      const oficina = $("#setup-oficina").value.trim();
      await api("POST", "/api/configurar", { pin, oficina });
      state.oficina = oficina;
    } else {
      const pin = $("#login-pin").value;
      if (!pin) throw new Error("Escribe el PIN");
      await api("POST", "/api/entrar", { pin });
    }
    $("#setup-pin").value = "";
    $("#setup-pin2").value = "";
    $("#login-pin").value = "";
    enterApp();
  } catch (e) {
    err.textContent = e.message;
  } finally {
    btn.disabled = false;
  }
});

async function enterApp() {
  $("#gate").hidden = true;
  $("#app").hidden = false;
  $("#office-name").textContent = state.oficina;
  await loadEmpresas();
  const saved = Number(localStorage.getItem("envios-empresa"));
  state.empresaId = state.empresas.some((e) => e.id === saved) ? saved : (state.empresas[0] || {}).id || null;
  renderTabs();
  loadAll(true);
  checkUpdate(false);
  // El menú del ícono junto al reloj abre la app en /#telefono
  if (location.hash === "#telefono") {
    history.replaceState(null, "", "/");
    openPhone();
  }
}

// ---------------------------------------------------------------------------
// Pestañas de empresas
// ---------------------------------------------------------------------------

async function loadEmpresas() {
  state.empresas = await api("GET", "/api/empresas");
}

const empresaActual = () => state.empresas.find((e) => e.id === state.empresaId);

function renderTabs() {
  const nav = $("#tabs");
  nav.innerHTML = state.empresas.map((e) => `
    <button class="tab" role="tab" type="button" data-id="${e.id}"
      aria-selected="${e.id === state.empresaId}" tabindex="${e.id === state.empresaId ? 0 : -1}">
      <span>${esc(e.nombre)}</span><span class="count">${e.envios}</span>
    </button>`).join("") +
    `<button class="tab tab-add" type="button" id="tab-add">Agregar empresa</button>`;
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
  if (f.estado) p.set("estado", f.estado);
  if (f.por_cobrar) p.set("por_cobrar", "1");
  return p;
}

async function loadAll(fresh = false) {
  if (!state.empresaId) {
    $("#stats").innerHTML = "";
    $("#list").innerHTML = `<div class="empty"><p class="empty-title">No hay empresas</p>
      <p>Agrega una empresa para empezar a registrar envíos.</p></div>`;
    return;
  }
  const seq = ++state.seq;
  try {
    const [resumen, envios] = await Promise.all([
      api("GET", `/api/resumen?empresa=${state.empresaId}`),
      api("GET", `/api/envios?${listParams()}`),
    ]);
    if (seq !== state.seq) return; // llegó una respuesta más nueva
    state.envios = envios;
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
  $("#stats").innerHTML = `
    <div class="stat">
      <span class="stat-label">Envíos en ${esc(mes)}</span>
      <span class="stat-fig">${r.mes.total}</span>
      <span class="stat-sub">${r.mes.salidas} salen, ${r.mes.entradas} llegan</span>
    </div>
    <div class="stat">
      <span class="stat-label">Salieron en ${esc(mes)}</span>
      <span class="stat-fig">${r.mes.salidas}</span>
      <span class="stat-sub">Registrados en esta oficina</span>
    </div>
    <div class="stat">
      <span class="stat-label">Por retirar</span>
      <span class="stat-fig">${r.por_retirar}</span>
      <button class="stat-sub stat-btn" type="button" data-filter="retirar">Ver paquetes en la oficina</button>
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
  if (b.dataset.filter === "retirar") setFiltros({ estado: "en_oficina", por_cobrar: false });
  if (b.dataset.filter === "cobrar") setFiltros({ estado: "", por_cobrar: true });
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
    return `<tr tabindex="0" data-id="${e.id}">
      <td class="c-fecha"><span class="date">${fmtDate(e.fecha)}</span></td>
      <td class="c-dir"><span class="dir">${e.tipo === "salida" ? ICON_OUT + "Sale" : ICON_IN + "Llega"}</span></td>
      <td class="c-guia"><span class="guia">${esc(e.guia)}</span></td>
      <td class="c-rem"><span class="who"><b>${esc(rem) || '<span class="zero">Sin nombre</span>'}</b><small>${esc(e.rem_cedula)}</small></span></td>
      <td class="c-des"><span class="who"><b>${esc(des) || '<span class="zero">Sin nombre</span>'}</b><small>${esc(e.des_cedula)}</small></span></td>
      <td class="c-destino">${esc(e.destino)}</td>
      <td class="c-estado"><span class="estado e-${e.estado}">${ESTADOS[e.estado]}</span></td>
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

$("#btn-export").addEventListener("click", () => {
  window.location.href = `/api/exportar?${listParams()}`;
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
  if (f.estado) parts.push(`Estado: ${ESTADOS[f.estado]}`);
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
      <span>${n} ${n === 1 ? "envío" : "envíos"} · Impreso el ${nowStamp()}</span>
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
  let montos;
  if (!e.cobro_destino) {
    montos = `<div><dt>Total</dt><dd>${money(e.monto_total, e.moneda)}</dd></div>
      <div><dt>Pago</dt><dd>Pagado por el remitente</dd></div>`;
  } else {
    montos = `<div><dt>Total</dt><dd>${money(e.monto_total, e.moneda)}</dd></div>
      <div><dt>Pago</dt><dd>Cobro a destino</dd></div>
      <div><dt>Cancelado</dt><dd>${money(e.monto_cancelado, e.moneda)}</dd></div>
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
    <p class="p-pie">Impreso el ${nowStamp()}</p>
  </article>`;
}

$("#btn-comprobante").addEventListener("click", () => {
  const e = state.editing;
  if (!e) return;
  if (state.dirty) {
    $("#form-error").textContent = "Guarda los cambios antes de imprimir el comprobante";
    return;
  }
  const emp = empresaActual();
  const html = comprobanteCopia(e, emp, "Copia del cliente") + comprobanteCopia(e, emp, "Copia de la oficina");
  printNow(html, "recibo", `Comprobante ${e.guia || `envío ${e.id}`}`);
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

function openSheet(envio) {
  state.editing = envio || null;
  state.estadoTocado = false;
  state.dirty = false;
  const emp = empresaActual();
  const el = form.elements;
  $("#sheet-kicker").textContent = emp ? emp.nombre : "";
  $("#form-error").textContent = "";
  $("#btn-eliminar").hidden = !envio;
  $("#btn-comprobante").hidden = !envio;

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
    el.cobro_destino.checked = envio.cobro_destino;
    el.monto_total.value = centsToInput(envio.monto_total);
    el.monto_cancelado.value = centsToInput(envio.monto_cancelado);
    $("#sheet-meta").textContent = envio.actualizado && envio.actualizado !== envio.creado
      ? `Registrado ${fmtStamp(envio.creado)}, modificado ${fmtStamp(envio.actualizado)}`
      : `Registrado ${fmtStamp(envio.creado)}`;
    setTipo(envio.tipo);
  } else {
    $("#sheet-title").textContent = "Nuevo envío";
    $("#sheet-stamp").hidden = true;
    form.reset();
    el.fecha.value = todayIso();
    el.moneda.value = "USD";
    $("#sheet-meta").textContent = "";
    setTipo(state.filtros.tipo || "salida");
  }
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
form.addEventListener("input", () => { state.dirty = true; });
form.addEventListener("input", (ev) => {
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
    toast("Cliente encontrado, datos completados");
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
  try {
    if (state.editing) {
      await api("PUT", `/api/envios/${state.editing.id}`, data);
    } else {
      await api("POST", "/api/envios", data);
    }
    state.dirty = false;
    closeDialog(sheet);
    toast(state.editing ? "Cambios guardados" : "Envío registrado");
    await loadEmpresas();
    renderTabs();
    loadAll();
  } catch (e) {
    err.textContent = e.message;
  } finally {
    btn.disabled = false;
  }
});

$("#btn-eliminar").addEventListener("click", async () => {
  if (!state.editing) return;
  const ok = window.confirm("¿Eliminar este envío? Deja de aparecer en la lista. Sigue guardado en los respaldos.");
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
  if (state.dirty && !window.confirm("Hay cambios sin guardar. ¿Cerrar de todos modos?")) return;
  closeDialog(sheet);
}

$("#btn-nuevo").addEventListener("click", () => openSheet(null));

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
// Empresas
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
// Ajustes, tema y salida
// ---------------------------------------------------------------------------

const dlgAj = $("#dlg-ajustes");

$("#btn-ajustes").addEventListener("click", () => {
  $("#aj-oficina-nombre").value = state.oficina;
  $("#aj-pin-actual").value = "";
  $("#aj-pin-nuevo").value = "";
  $("#aj-error").textContent = "";
  renderUpdate();
  openDialog(dlgAj);
});

$("#aj-oficina").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  try {
    const r = await api("PUT", "/api/ajustes", { oficina: $("#aj-oficina-nombre").value });
    state.oficina = r.oficina;
    $("#office-name").textContent = r.oficina;
    toast("Nombre guardado");
  } catch (e) {
    $("#aj-error").textContent = e.message;
  }
});

$("#aj-pin").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const nuevo = $("#aj-pin-nuevo").value;
  if (nuevo.length < 4) {
    $("#aj-error").textContent = "El PIN nuevo debe tener al menos 4 caracteres";
    return;
  }
  try {
    await api("POST", "/api/pin", { actual: $("#aj-pin-actual").value, nuevo });
    $("#aj-pin-actual").value = "";
    $("#aj-pin-nuevo").value = "";
    $("#aj-error").textContent = "";
    toast("PIN cambiado");
  } catch (e) {
    $("#aj-error").textContent = e.message;
  }
});

// Actualizaciones: la versión nueva se publica en GitHub y se instala desde la PC
// principal. El servidor la descarga, la copia encima y se reinicia solo.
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

$("#btn-update-bar").addEventListener("click", () => {
  $("#btn-ajustes").click();
  $("#aj-update").scrollIntoView({ block: "nearest" });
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

// Conectar un teléfono: QR y dirección de esta PC en el wifi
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

$("#btn-telefono").addEventListener("click", openPhone);

$("#btn-theme").addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "oscuro" ? "claro" : "oscuro";
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem("envios-tema", next); } catch { /* sin almacenamiento */ }
});

$("#btn-salir").addEventListener("click", async () => {
  try { await api("POST", "/api/salir"); } catch { /* igual se va */ }
  boot();
});

// Cuando se vuelve a la pestaña del navegador, trae lo que otros registraron.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && !$("#app").hidden && !sheet.open) loadAll();
});

boot();
