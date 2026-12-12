// Aplica el tema guardado antes de pintar la página, para que no parpadee.
(function () {
  var saved = null;
  try { saved = localStorage.getItem("envios-tema"); } catch (e) { /* sin almacenamiento */ }
  var dark = saved ? saved === "oscuro"
    : window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  document.documentElement.dataset.theme = dark ? "oscuro" : "claro";
})();
