/* =============================================================================
 *  Temperatura de tinas — Lucciano's (frontend)
 *  Tinas de maduración de la Planta Helados: carga, tomas de temperatura, vaciado, limpieza, verificación e informe.
 *  Vanilla JS, sin build. Habla con el Worker tinas-api (window.TINAS_API).
 *  Rutas por hash: #/tinas, #/limpieza, #/verificar, #/historial, #/informe, #/config, #/guia, #/cuenta
 *  Misma base visual y de código que Monitoreo BPM, Calidad y Asientos (marco común de Herramientas).
 *
 *  Nada espera a la red: cada acción se ve en el acto, queda en una lista de envío guardada en el dispositivo (S.cola)
 *  y se manda por detrás. Sin señal se sigue trabajando y se envía sola al volver.
 * ============================================================================= */
'use strict';

/* Entrada desde Herramientas: si en este navegador quedó la sesión de OTRA persona,
   se descarta y el portal consigue la de quien está usando la compu. */
(function controlarCuenta() {
  const m = location.hash.match(/^#portal(?:!(\d+))?(?:=.*)?$/);
  if (!m) return;
  try {
    const uid = m[1];
    const token = localStorage.getItem('tinas_token') || '';
    const dueno = localStorage.getItem('herr_uid');
    if (token && uid && dueno !== uid) { localStorage.removeItem('tinas_token'); localStorage.removeItem('herr_uid'); }
    if (uid) history.replaceState(null, '', location.pathname + location.search + location.hash.replace('!' + uid, ''));
  } catch (e) { /* sin storage */ }
})();
try { if (localStorage.getItem('herr_portal') === '0') document.head.insertAdjacentHTML('beforeend', '<style>[aria-label="Volver al portal"]{display:none!important}</style>'); } catch (e) { /* sin storage */ }

// ---------------------------------------------------------------------------
//  Estado y utilidades
// ---------------------------------------------------------------------------
// La dirección del servidor es fija: no se puede cambiar desde un link ni queda guardada en el navegador.
// Se borra la que pudo haber quedado de versiones anteriores.
try { localStorage.removeItem('tinas_api'); } catch (e) { /* sin storage */ }
const API = String(window.TINAS_API).replace(/\/$/, '');
const PORTAL = 'https://herramientas.luccianos.com.ar';
const ACCESO_API = 'https://acceso-api.lucciano-viaticos.workers.dev';
const ACCESO_APP = 'tinas';
const S = { token: null, user: null, ro: false, instalar: null, cola: [], rech: [], sinRed: false, filtro: '', limp: null, fh: null, fi: null, acc: {} };
try { S.token = localStorage.getItem('tinas_token'); } catch { /* sin storage */ }

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const esAdmin = () => S.user && S.user.rol === 'admin';
const puedeCargar = () => S.user && !S.ro;
const puedeVerificar = () => S.user && !S.ro && ['admin', 'calidad'].includes(S.user.rol);
const puedeCorregir = () => puedeVerificar();   // toda Calidad (pedido del 24/12/2026)

function toast(msg, error = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'ver' + (error ? ' error' : '');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.className = ''; }, error ? 6000 : 3000);
}

/* Redibujo suave: cuando llegan datos nuevos de fondo, la pantalla se actualiza sin saltos (sin animaciones,
   en el mismo lugar del scroll). Si la persona está escribiendo o tiene una ventana abierta, espera a que termine. */
let redibujoPendiente = null;
function ocupadoParaRedibujar() {
  const a = document.activeElement;
  if (a && a.matches && a.matches('input, textarea, select, [contenteditable="true"]')) return true;
  // Solo cuenta una ventana que se esté viendo de verdad (la caja de la ventana existe siempre, adentro de un contenedor oculto)
  return [...document.querySelectorAll('dialog[open], .modal-bg:not(.hidden), .modal.abierto, .hoja.abierta, .overlay.abierto, [aria-modal="true"]')]
    .some(e => !e.closest('[hidden]') && e.getClientRects().length > 0);
}
function redibujoSuave(dibujar) {
  clearTimeout(redibujoPendiente);
  if (ocupadoParaRedibujar()) { redibujoPendiente = setTimeout(() => redibujoSuave(dibujar), 2500); return; }
  if (!document.getElementById('estilo-redibujo')) document.head.insertAdjacentHTML('beforeend', '<style id="estilo-redibujo">.redibujo-suave *, .redibujo-suave *::before, .redibujo-suave *::after { animation: none !important; transition: none !important; }</style>');
  const y = window.scrollY, raiz = document.documentElement;
  const scrolls = [...document.querySelectorAll('main, .main, .contenido, .tabla-wrap')].map(e => [e, e.scrollTop]);
  raiz.classList.add('redibujo-suave');
  Promise.resolve().then(dibujar).catch(() => null).then(() => new Promise(r => setTimeout(r, 60))).then(() => {
    window.scrollTo(0, y);
    scrolls.forEach(([e, t]) => { if (e.isConnected) e.scrollTop = t; });
    requestAnimationFrame(() => requestAnimationFrame(() => raiz.classList.remove('redibujo-suave')));
  });
}

/* ---- Pantallas rápidas: el inicio y la salud muestran al instante lo último que se vio y se actualizan solas
   de fondo (si llegó algo nuevo, la pantalla se vuelve a dibujar). Se guarda en este navegador, por persona. ---- */
// TODAS las pantallas abren al instante con lo último guardado y se actualizan de fondo (menos las fotos, que se guardan aparte)
const RAPIDAS = /^\/api\/(?!fotos\/)/;
const RAPIDA_FRESCA_MS = 15000;
const rapidaEnCurso = new Set();
let rapidaRedibujo = null;
function rapidaClave(path) { let u = ''; try { u = localStorage.getItem('herr_uid') || ''; } catch (e) { /* sin storage */ } return 'rapida:' + u + ':' + path; }
function rapidaGuardar(k, d) { try { localStorage.setItem(k, JSON.stringify({ at: Date.now(), data: d })); } catch (e) { /* sin lugar: se ignora */ } }
async function api(path, opts = {}) {
  const metodo = String(opts.method || 'GET').toUpperCase();
  if (metodo !== 'GET') {
    // se cambió algo: lo guardado de las pantallas rápidas (inicio, contadores) ya no vale
    const r = await apiRed(path, opts);
    try { const pre = rapidaClave(''); Object.keys(localStorage).filter(k => k.startsWith(pre)).forEach(k => localStorage.removeItem(k)); } catch (e) { /* sin storage */ }
    return r;
  }
  if (opts.raw || !RAPIDAS.test(path)) return apiRed(path, opts);
  const k = rapidaClave(path);
  let c = null;
  try { c = JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) { c = null; }
  if (c && Date.now() - c.at < RAPIDA_FRESCA_MS) return c.data;
  if (!c) { const d = await apiRed(path, opts); rapidaGuardar(k, d); return d; }
  if (!rapidaEnCurso.has(k)) {
    rapidaEnCurso.add(k);
    const hash = location.hash;
    apiRed(path, opts).then(d => {
      const cambio = JSON.stringify(d) !== JSON.stringify(c.data);
      rapidaGuardar(k, d);
      if (cambio && location.hash === hash) { clearTimeout(rapidaRedibujo); rapidaRedibujo = setTimeout(() => redibujoSuave(() => { if (typeof router === 'function') return router(); }), 150); }
    }).catch(() => { /* sin conexión: queda lo guardado */ }).finally(() => rapidaEnCurso.delete(k));
  }
  return c.data;
}

// Precarga silenciosa: mientras se mira el Inicio, se trae de fondo lo que se abre después (Análisis e Historial),
// así la primera vez que se entra ya está.
async function apiRed(path, { method = 'GET', body } = {}) {
  let res;
  for (let intento = 0; ; intento++) {
    try {
      res = await fetch(API + path, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(S.token ? { Authorization: 'Bearer ' + S.token } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (method === 'GET' && [502, 503, 504].includes(res.status) && intento < 2) throw new TypeError('HTTP ' + res.status);
      break;
    } catch (e) {
      if (!(e instanceof TypeError)) throw e;
      if (method !== 'GET' || intento >= 2) throw Object.assign(new Error(method === 'GET' ? 'No hay conexión con el servidor. Probá de nuevo en unos segundos.' : 'Se cortó la conexión y no sé si se guardó. Probá de nuevo: si ya se había guardado, no se duplica.'), { st: 0 });
      await new Promise(r => setTimeout(r, 700 * (intento + 1)));
    }
  }
  if (res.status === 401 && S.token) {
    salir();
    throw Object.assign(new Error('La sesión se cerró. Volvé a entrar desde el portal.'), { st: 401 });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'HTTP ' + res.status), { st: res.status });
  return data;
}

async function conBoton(btn, fn) {
  const txt = btn?.innerHTML;
  if (btn) { btn.disabled = true; btn.innerHTML = '<span class="cargando"></span>'; }
  try { return await fn(); }
  catch (e) { toast(e.message, true); }
  finally { if (btn && btn.isConnected) { btn.disabled = false; btn.innerHTML = txt; } }
}

function modal(html, { ancho = false, alMontar, foco = true } = {}) {
  const m = $('#modal');
  $('.modal-box', m).classList.toggle('ancho', ancho);
  $('.modal-cuerpo', m).innerHTML = html;
  m.hidden = false;
  document.body.classList.add('con-modal');
  const cerrar = () => { m.hidden = true; $('.modal-cuerpo', m).innerHTML = ''; document.body.classList.remove('con-modal'); };
  $('.modal-cerrar', m).onclick = cerrar;
  // un clic afuera solo cierra si empezó afuera (no al soltar después de seleccionar texto)
  let empezoAfuera = false;
  m.onmousedown = (e) => { empezoAfuera = e.target === m; };
  m.onclick = (e) => { if (e.target === m && empezoAfuera) cerrar(); };
  if (alMontar) alMontar($('.modal-cuerpo', m), cerrar);
  const primero = foco && matchMedia('(hover: hover)').matches ? $('input:not([type=checkbox]):not([disabled]), textarea:not([disabled])', m) : null;
  if (primero) setTimeout(() => primero.focus(), 30);
  return cerrar;
}
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#modal').hidden) $('.modal-cerrar').click(); });

function confirmar(texto, { boton = 'Sí, seguir', peligro = false } = {}) {
  return new Promise((resolve) => {
    let hecho = false;
    modal(`<h2 style="margin-bottom:6px">¿Confirmás?</h2><p class="muted" style="white-space:pre-line;margin:0 0 18px">${esc(texto)}</p>
      <div class="acciones" style="justify-content:flex-end"><button class="btn" data-no>Cancelar</button><button class="btn ${peligro ? 'btn-rojo' : 'btn-acento'}" data-si>${esc(boton)}</button></div>`, {
      foco: false,
      alMontar: (el, cerrar) => {
        const fin = (v) => { if (hecho) return; hecho = true; cerrar(); resolve(v); };
        $('[data-si]', el).onclick = () => fin(true);
        $('[data-no]', el).onclick = () => fin(false);
        const obs = new MutationObserver(() => { if ($('#modal').hidden) { obs.disconnect(); if (!hecho) { hecho = true; resolve(false); } } });
        obs.observe($('#modal'), { attributes: true });
      },
    });
  });
}

// ---------------------------------------------------------------------------
//  Íconos (set de Facturas: trazo 2px estilo feather)
// ---------------------------------------------------------------------------
const svgI = (p) => `<svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${p}</svg>`;
const ICO = {
  termo: svgI('<path d="M14 14.76V5a2 2 0 0 0-4 0v9.76a4 4 0 1 0 4 0Z"/><path d="M12 9v8.5"/>'),
  gota: svgI('<path d="M12 2.7s6.5 6.9 6.5 11.6a6.5 6.5 0 0 1-13 0C5.5 9.6 12 2.7 12 2.7Z"/>'),
  home: svgI('<path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>'),
  libro: svgI('<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>'),
  checklist: svgI('<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 3h6v3H9zM9 12l2 2 4-4M9 17h6"/>'),
  chart: svgI('<path d="M3 3v18h18"/><rect x="7" y="12" width="3" height="6"/><rect x="12" y="8" width="3" height="10"/><rect x="17" y="4" width="3" height="14"/>'),
  hist: svgI('<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5M12 7v5l3 2"/>'),
  gear: svgI('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>'),
  mas: svgI('<path d="M12 5v14M5 12h14"/>'),
  search: svgI('<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>'),
  refresh: svgI('<path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/>'),
  check: svgI('<path d="M20 6 9 17l-5-5"/>'),
  arrow: svgI('<path d="M5 12h14M13 6l6 6-6 6"/>'),
  back: svgI('<path d="M19 12H5M11 6l-6 6 6 6"/>'),
  x: svgI('<path d="M6 6l12 12M18 6 6 18"/>'),
  camera: svgI('<path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/>'),
  trash: svgI('<path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v6M14 11v6"/>'),
  download: svgI('<path d="M12 3v12M8 11l4 4 4-4"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/>'),
  copy: svgI('<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>'),
  alert: svgI('<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/>'),
  shield: svgI('<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/>'),
  sun: svgI('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>'),
  moon: svgI('<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>'),
  grid: svgI('<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>'),
  phone: svgI('<rect x="6" y="2" width="12" height="20" rx="2"/><path d="M11 18h2"/>'),
  clock: svgI('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
  chev: svgI('<path d="m6 9 6 6 6-6"/>'),
  factory: svgI('<path d="M2 20h20M4 20V10l5 3V10l5 3V6l6 3v11"/><path d="M8 17h2M14 17h2"/>'),
};
const iniciales = (s) => String(s || '?').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(w => w && !/^(y|e|de|del|la|el|los|las)$/i.test(w)).slice(0, 2).map(w => w[0]).join('').toUpperCase() || '?';

function temaActual() { const t = document.documentElement.dataset.theme; return t || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'); }
function alternarTema() {
  const nuevo = temaActual() === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = nuevo;
  try { localStorage.setItem('tinas_tema', nuevo); } catch { }
  const b = $('#b-tema'); if (b) b.innerHTML = nuevo === 'dark' ? ICO.sun : ICO.moon;
}

// ---------------------------------------------------------------------------
//  Fechas y números
// ---------------------------------------------------------------------------
const diaAR = (n = 0) => new Date(Date.now() - 3 * 3600e3 + n * 864e5).toISOString().slice(0, 10);
const hoy = () => diaAR(0);
const horaAR = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(11, 16);
const fmtF = (d) => { if (!d) return '—'; const p = String(d).slice(0, 10).split('-'); return p.length === 3 ? `${p[2]}/${p[1]}/${p[0]}` : d; };
const fmtFC = (d) => { if (!d) return '—'; const p = String(d).slice(0, 10).split('-'); return p.length === 3 ? `${p[2]}/${p[1]}` : d; };
const fmtFH = (iso) => { if (!iso) return '—'; const d = new Date(iso); return isNaN(d) ? iso : d.toLocaleString('es-AR', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' }); };
const pct = (x) => Math.round(x * 100) + '%';
const dec1 = (x) => (Number(x) || 0).toFixed(1).replace('.', ',');
const diaSemana = (d) => { const s = new Date(d + 'T12:00:00').toLocaleDateString('es-AR', { weekday: 'long', day: 'numeric', month: 'long' }); return s.charAt(0).toUpperCase() + s.slice(1); };
function inicioSemana(s) { const d = new Date(s + 'T12:00:00Z'); const w = (d.getUTCDay() + 6) % 7; d.setUTCDate(d.getUTCDate() - w); return d.toISOString().slice(0, 10); }

// ---------------------------------------------------------------------------
//  Sesión (login único del portal)
// ---------------------------------------------------------------------------
function guardarToken(t) { S.token = t; try { t ? localStorage.setItem('tinas_token', t) : localStorage.removeItem('tinas_token'); } catch { } }
function salir() { guardarToken(null); S.user = null; vistaLogin(); }

async function canjearAcceso() {
  const mPortal = location.hash.match(/^#portal(?:=(.+))?$/);
  if (mPortal) {
    const destino = mPortal[1] ? decodeURIComponent(mPortal[1]) : '';
    history.replaceState(null, '', location.pathname + location.search + destino);
    if (!S.token) { location.replace(PORTAL + '/#ir=' + ACCESO_APP); return 'redirigiendo'; }
    return;
  }
  const m = location.hash.match(/^#acceso=([\w-]+)$/);
  if (!m) return;
  history.replaceState(null, '', location.pathname + location.search);
  try {
    const res = await fetch(ACCESO_API + '/canjear', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ codigo: m[1], app: ACCESO_APP }),
    });
    const r = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(r.error || 'No se pudo ingresar.');
    guardarToken(r.token);
    try {
      localStorage.setItem('herr_uid', String(r.usuario?.id || ''));
      localStorage.setItem('herr_portal', r.ve_portal === false ? '0' : '1');
    } catch (e2) { /* sin storage */ }
  } catch (e) {
    setTimeout(() => toast(e.message.includes('fetch') ? 'No se pudo conectar para ingresar. Volvé a entrar desde el portal.' : e.message, true), 400);
  }
}

// ---------------------------------------------------------------------------
//  Tinas: reglas del registro (iguales a las del Worker)
// ---------------------------------------------------------------------------
const H = 36e5, MIN = 6e4;
const LIM = { min: 0, max: 6, horas: 24, horarios: [6, 8, 10, 12, 14, 16, 18, 20], tolerancia: 15 };
const ORDEN = ['12', '01', '03', '02', '04', '17', '18', '19', '20', '05', '08', '09', '07', '10', '06', '11'];   // como están en la planta
const REG_LIMPIEZA = 'CAL-MN-05-REG-03.2 · Rev. 03';
const ar = (t) => new Date(t - 3 * H).toISOString();
const dia = (t) => ar(t).slice(0, 10);
const hm = (t) => ar(t).slice(11, 16);
const dma = (t) => { const d = dia(t); return `${d.slice(8)}/${d.slice(5, 7)}/${d.slice(0, 4)}`; };
const dm = (t) => dma(t).slice(0, 5);
const fh = (t) => `${dma(t)} ${hm(t)}`;
const cuando = (t) => dia(t) === dia(Date.now()) ? hm(t) : `${dm(t)} ${hm(t)}`;
const aCampo = (t) => ar(t).slice(0, 16);
const deCampo = (s) => { const t = Date.parse(s + ':00-03:00'); return isNaN(t) ? null : t; };
const fT = (v) => (Math.round(v * 10) / 10).toFixed(1).replace('.', ',') + ' °C';
const leerT = (v) => { const s = String(v).trim().replace(',', '.').replace('−', '-'); return s === '' || !isFinite(+s) ? null : Math.round(+s * 10) / 10; };
const malT = (v) => v < LIM.min || v > LIM.max;
const dur = (ms) => { const m = Math.max(0, Math.round(ms / MIN)), h = Math.floor(m / 60); return h ? `${h} h ${String(m % 60).padStart(2, '0')} min` : `${m} min`; };
const sinTilde = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const plu = (n, uno, mas) => `${n} ${n === 1 ? uno : mas}`;
const nuevoId = () => (crypto.randomUUID ? crypto.randomUUID() : 'x' + Date.now().toString(36) + Math.random().toString(36).slice(2, 12));
function proxima(t) {
  const [a, m, d] = dia(t).split('-').map(Number);
  for (let k = 0; k < 3; k++) for (const h of LIM.horarios) { const s = Date.UTC(a, m - 1, d + k, h + 3); if (s > t + 10 * MIN) return s; }
  return t + 2 * H;
}
function estado(c, ahora = Date.now()) {
  const u = c.tomas[c.tomas.length - 1], toca = proxima(u ? u.t : c.inicio), lleva = (c.fin || ahora) - c.inicio;
  return { u, toca, lleva, mal: !!u?.fuera, tarde: c.activa && ahora > toca + LIM.tolerancia * MIN, larga: lleva > LIM.horas * H };
}

// ---------------------------------------------------------------------------
//  Lista de envío: lo que se hizo y todavía no llegó al servidor. Se aplica encima de lo último que se bajó.
// ---------------------------------------------------------------------------
const claveCola = (q) => { let u = ''; try { u = localStorage.getItem('herr_uid') || ''; } catch (e) { /* nada */ } return `tinas_${q}:${u}`; };
function leerCola() { try { S.cola = JSON.parse(localStorage.getItem(claveCola('cola')) || '[]'); S.rech = JSON.parse(localStorage.getItem(claveCola('rech')) || '[]'); } catch (e) { S.cola = []; S.rech = []; } }
function guardarCola() { try { localStorage.setItem(claveCola('cola'), JSON.stringify(S.cola)); localStorage.setItem(claveCola('rech'), JSON.stringify(S.rech)); } catch (e) { /* sin lugar: queda en memoria */ } }
// Hace sobre una copia de los datos lo mismo que va a hacer el servidor. Sirve para el tablero y para el historial.
function aplicar(D, op) {
  const b = op.b, yo = op.yo, c = D.cargas.find(x => x.id === op.ref), tina = (n) => (D.tinas || []).find(x => x.n === n);
  const toma = (t, cid, n) => ({ id: t.id, carga: cid, tina: n, t: t.t, temp: t.temp, fuera: malT(t.temp), resp: t.resp || '', acc: t.acc || '', registro: yo, verif: null, cambios: [] });
  if (op.tipo === 'cargar') { if (D.tinas && !D.cargas.some(x => x.id === b.id)) D.cargas.push({ id: b.id, tina: b.tina, base: b.base, lote: b.lote, inicio: b.inicio, activa: true, registro: yo, fin: null, fin_por: '', fin_resp: '', cambios: [], tomas: [toma(b.toma, b.id, b.tina)] }); }
  else if (op.tipo === 'tomar') { if (c && !c.tomas.some(x => x.id === b.id)) { c.tomas.push(toma(b, c.id, c.tina)); c.tomas.sort((p, q) => p.t - q.t); } }
  else if (op.tipo === 'vaciar') { if (c && c.activa) { Object.assign(c, { activa: false, fin: b.t, fin_por: yo, fin_resp: b.resp || '' }); const x = tina(c.tina); if (x) { x.vaciada = Math.max(x.vaciada || 0, b.t); x.ultima = c; } } }
  else if (op.tipo === 'deshacer') { const x = D.tinas && D.tinas.find(k => k.ultima?.id === op.ref), k = c || x?.ultima;
    if (k && !k.activa) { if (!c) D.cargas.push(k); k.cambios = [...k.cambios, { por: yo, motivo: b.motivo, at: op.at, que: op.que }]; Object.assign(k, { activa: true, fin: null, fin_por: '', fin_resp: '' }); } if (x) x.ultima = null; }
  else if (op.tipo === 'anular') { const l = D.limpiezas.find(k => k.id === op.ref); if (l && !l.anulada) Object.assign(l, { anulada: true, cambios: [...l.cambios, { por: yo, motivo: b.motivo, at: op.at, que: op.que }] }); const x = l && tina(l.tina); if (x && x.limpia === l.t) x.limpia = null; }
  else if (op.tipo === 'limpiar') { if (D.tinas && !D.limpiezas.some(x => x.id === b.id)) D.limpiezas.push({ id: b.id, tina: b.tina, t: b.t, ok: b.ok, obs: b.obs || '', registro: yo, verif: null, cambios: [] }); const x = tina(b.tina); if (x) x.limpia = Math.max(x.limpia || 0, b.t); }
  else if (op.tipo === 'uso') { const x = tina(op.ref); if (x) { x.fuera = b.fuera; x.motivo = b.motivo || ''; } }
  else if (op.tipo === 'verificar') for (const i of b.items) {
    const v = { por: yo, at: op.at, acc: '' };
    if (i.tipo === 'limpieza') { const l = D.limpiezas.find(x => x.id === i.id); if (l && !l.verif) l.verif = { ...v, acc: l.ok ? '' : i.acc || '' }; }
    else (D.cargas.find(x => x.id === i.id)?.tomas || []).forEach(t => { if (!t.verif) t.verif = { ...v, acc: t.fuera ? i.acc || '' : '' }; });
  } else if (op.tipo === 'corregir') {
    const cambio = { por: yo, motivo: b.motivo, at: op.at, que: op.que };
    if (op.que2 === 'carga') { if (c) { Object.assign(c, { base: b.base, lote: b.lote, inicio: b.inicio }); if (c.fin) c.fin = b.fin; c.cambios = [...c.cambios, cambio]; } }
    else if (op.que2 === 'toma') D.cargas.forEach(k => k.tomas.forEach(t => { if (t.id === op.ref) { const f = malT(b.temp); Object.assign(t, { t: b.t, temp: b.temp, fuera: f, resp: f ? b.resp : '', acc: f ? b.acc : '', verif: null, cambios: [...t.cambios, cambio] }); } }));
    else { const l = D.limpiezas.find(x => x.id === op.ref); if (l) Object.assign(l, { tina: b.tina, t: b.t, ok: b.ok, obs: b.ok ? '' : b.obs, verif: null, cambios: [...l.cambios, cambio] }); }
  }
  return D;
}
const conCola = (d) => S.cola.reduce(aplicar, JSON.parse(JSON.stringify(d)));
const TAB = '/api/tablero';
async function datosTablero() { return conCola(await api(TAB)); }
function hacer(op) {
  op.yo = S.user.nombre; op.at = Date.now();
  S.cola.push(op); guardarCola(); router(); enviarCola();
}
let enviando = false, reintento = null;
async function enviarCola() {
  if (enviando || !S.token || !S.cola.length) return;
  enviando = true; clearTimeout(reintento);
  let hubo = false;
  while (S.cola.length) {
    const op = S.cola[0];
    try {
      const r = await apiRed(op.p, { method: op.m, body: op.b });
      S.sinRed = false; hubo = true;
      if (r.tablero) rapidaGuardar(rapidaClave(TAB), r.tablero);
      // el historial que ya se bajó recibe el mismo cambio, y se vuelve a pedir la próxima vez
      try { const pre = rapidaClave('/api/registros'); Object.keys(localStorage).filter(k => k.startsWith(pre)).forEach(k => { const c = JSON.parse(localStorage.getItem(k)); localStorage.setItem(k, JSON.stringify({ at: 0, data: aplicar(c.data, op) })); }); } catch (e) { /* nada */ }
      S.cola.shift(); guardarCola();
    } catch (e) {
      if (!e.st || e.st >= 500 || e.st === 401) { S.sinRed = !e.st; reintento = setTimeout(enviarCola, 15000); break; }   // sin señal: se reintenta solo
      S.cola.shift(); S.rech.push({ txt: op.txt, error: e.message, at: op.at }); guardarCola(); hubo = true;
      try { localStorage.removeItem(rapidaClave(TAB)); } catch (e2) { /* nada */ }
      toast(`No se guardó: ${op.txt}. ${e.message}`, true);
    }
  }
  enviando = false;
  pintarEnvio(); if (hubo) redibujoSuave(() => router());
}
window.addEventListener('online', () => enviarCola());
function pintarEnvio() {
  const el = $('#envio'); if (!el) return;
  const n = S.cola.length;
  el.innerHTML = (S.sinRed && n ? `<div class="t-aviso">${ICO.clock}<span><b>Sin conexión.</b> ${plu(n, 'registro guardado', 'registros guardados')} en este dispositivo. Se ${n === 1 ? 'envía solo' : 'envían solos'} al volver la señal.</span></div>` : '')
    + S.rech.map((r, i) => `<div class="t-aviso mal">${ICO.alert}<span><b>No se guardó: ${esc(r.txt)}</b> (${esc(cuando(r.at))}). ${esc(r.error)}</span><button class="btn btn-chico" data-rech="${i}">Entendido</button></div>`).join('');
  $$('[data-rech]', el).forEach(b => b.onclick = () => { S.rech.splice(+b.dataset.rech, 1); guardarCola(); pintarEnvio(); });
}

function vistaLogin() {
  $('#app').innerHTML = `<div class="login">
    <div class="login-arte"><img src="logo-negro.png" alt="Lucciano's"><p class="login-sub">Temperatura de tinas</p>
      <div class="login-txt"><h2>Las tinas de maduración, controladas hora por hora.</h2><p>Cada tina con su base, su lote, su temperatura y cuándo toca la próxima toma.</p></div>
      <div class="pasos"><span>${ICO.termo}Se controla</span><span>${ICO.gota}Se limpia</span><span>${ICO.shield}Se verifica</span></div></div>
    <div class="login-form"><div class="caja">
      <h1>Ingresar</h1>
      <p>Entrá desde el portal de Herramientas, con tu usuario de Lucciano's.</p>
      <a class="btn btn-acento btn-grande" href="${PORTAL}/#ir=${ACCESO_APP}" style="text-decoration:none;justify-content:center">Ir al portal ${ICO.arrow}</a>
    </div></div></div>`;
}

// ---------------------------------------------------------------------------
//  Marco (barra lateral + barra superior + menú inferior) y router
// ---------------------------------------------------------------------------
const RUTAS = [
  { re: /^#\/tinas$/, v: vistaTinas, nav: 'tinas', miga: 'Trabajo / <b>Tinas</b>' },
  { re: /^#\/limpieza$/, v: vistaLimpieza, nav: 'limpieza', miga: 'Trabajo / <b>Limpieza</b>' },
  { re: /^#\/verificar$/, v: vistaVerificar, nav: 'verificar', miga: 'Trabajo / <b>Verificar</b>', ok: puedeVerificar },
  { re: /^#\/historial$/, v: vistaHistorial, nav: 'historial', miga: 'Datos / <b>Historial</b>' },
  { re: /^#\/informe$/, v: vistaInforme, nav: 'informe', miga: 'Datos / <b>Informe</b>' },
  { re: /^#\/config$/, v: vistaConfig, nav: 'config', miga: '<b>Configuración</b>', ok: esAdmin },
  { re: /^#\/guia$/, v: vistaGuia, nav: 'guia', miga: '<b>Guía de uso</b>' },
  { re: /^#\/cuenta$/, v: vistaMiCuenta, nav: '', miga: '<b>Mi cuenta</b>' },
];
const rutaInicial = () => '#/tinas';
const nombreRol = () => ({ admin: 'Líder / Admin', calidad: 'Calidad', planta: 'Planta' }[S.ro ? '' : S.user.rol] || 'Consulta');

function shell(ruta) {
  const a = ruta.nav;
  const it = (k, ic, t, cnt = '') => `<a href="#/${k}" class="${k === a ? 'activo' : ''}" ${k === a ? 'aria-current="page"' : ''}>${ICO[ic]}<span>${t}</span>${cnt}</a>`;
  const mi = (k, ic, t, cnt = '') => `<a href="#/${k}" class="${k === a ? 'activo' : ''}">${ICO[ic]}${t}${cnt}</a>`;
  return `<div class="app">
    <aside class="side">
      <a class="brand" href="${rutaInicial()}"><img src="logo-negro.png" alt="Lucciano's"><span>Temperatura de tinas</span></a>
      <nav class="nav" aria-label="Secciones">
        <div class="grp-t">Trabajo</div>
        ${it('tinas', 'termo', 'Tinas', '<span class="cnt hot" data-cnt="tarde"></span>')}
        ${it('limpieza', 'gota', 'Limpieza', '<span class="cnt" data-cnt="sucias"></span>')}
        ${puedeVerificar() ? it('verificar', 'shield', 'Verificar', '<span class="cnt" data-cnt="verif"></span>') : ''}
        <div class="grp-t">Datos</div>
        ${it('historial', 'hist', 'Historial')}
        ${it('informe', 'checklist', 'Informe')}
        ${esAdmin() ? `<div class="grp-t">Configuración</div>${it('config', 'gear', 'Configuración')}` : ''}
        <div class="grp-t">Ayuda</div>
        ${it('guia', 'libro', 'Guía de uso')}
      </nav>
      <div class="me"><a class="av" href="#/cuenta" title="Mi cuenta">${esc(iniciales(S.user.nombre))}</a>
        <a class="who" href="#/cuenta"><b>${esc(S.user.nombre)}</b><small>${esc(nombreRol())}</small></a>
        <div class="ibtns"><button class="ibtn" id="b-tema" title="Claro / oscuro" aria-label="Cambiar tema">${temaActual() === 'dark' ? ICO.sun : ICO.moon}</button><a class="ibtn" href="${PORTAL}" title="Volver al portal" aria-label="Volver al portal">${ICO.grid}</a></div></div>
    </aside>
    <div style="min-width:0">
      <header class="top"><img class="marca-m" src="logo-negro.png" alt="Lucciano's"><div class="crumbs">${ruta.miga}</div>
        <label class="buscar">${ICO.search}<input id="buscar-global" placeholder="Buscar…" aria-label="Buscar en el historial (Ctrl K)" title="Buscar tina, base o lote (Ctrl K)"></label>
        ${S.ro ? '<span class="tag">Solo consulta</span>' : ''}
        <button class="ibtn" id="b-actualizar" title="Actualizar" aria-label="Actualizar">${ICO.refresh}</button></header>
      <div id="envio" class="t-envio" role="status"></div>
      <main id="vista"><div class="vacio"><span class="cargando"></span></div></main>
    </div></div>
    <nav class="mnav" aria-label="Secciones">
      ${mi('tinas', 'termo', 'Tinas', '<span class="cnt hot" data-cnt="tarde"></span>')}
      ${mi('limpieza', 'gota', 'Limpieza')}
      ${puedeVerificar() ? mi('verificar', 'shield', 'Verificar', '<span class="cnt" data-cnt="verif"></span>') : ''}
      ${mi('historial', 'hist', 'Historial')}
      ${mi('informe', 'checklist', 'Informe')}
    </nav>`;
}
const pendTomas = (D) => D.cargas.filter(c => c.tomas.some(t => !t.verif));
const pendLimp = (D) => D.limpiezas.filter(l => !l.verif && !l.anulada);
const sucia = (x, D) => !x.fuera && x.vaciada && (x.limpia || 0) < x.vaciada && !D.cargas.some(c => c.activa && c.tina === x.n);
function pintarContadores(D) {
  const c = { tarde: D.cargas.filter(x => x.activa && estado(x).tarde).length, sucias: D.tinas.filter(x => sucia(x, D)).length, verif: pendTomas(D).length + pendLimp(D).length };
  $$('[data-cnt]').forEach(x => { x.textContent = c[x.dataset.cnt] || ''; });
}

let vuelta = 0;
async function router() {
  if (!S.token) return vistaLogin();
  const esta = ++vuelta;
  let h = location.hash, r = RUTAS.find(x => x.re.test(h));
  if (!r || (r.ok && !r.ok())) { h = rutaInicial(); history.replaceState(null, '', location.pathname + location.search + h); r = RUTAS.find(x => x.re.test(h)); }
  const clave = [S.user.id, S.user.rol, S.ro].join('|'), otra = S.nav !== r.nav;
  if (S.marco !== clave || !$('#vista')) { $('#app').innerHTML = shell(r); S.marco = clave; }
  else {
    // mismo marco: se marca la sección y se cambia la ruta de arriba, sin pantallazo
    $$('.side .nav a, .mnav a').forEach(a => { const on = a.getAttribute('href') === '#/' + r.nav; a.classList.toggle('activo', on); on ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current'); });
    const cr = $('header.top .crumbs'); if (cr && otra) cr.innerHTML = r.miga;
  }
  S.nav = r.nav;
  $('#b-actualizar').onclick = actualizar;
  $('#b-tema').onclick = alternarTema;
  const bg = $('#buscar-global');
  bg.onkeydown = (e) => {
    if (e.key === 'Escape' && bg.value) { e.preventDefault(); bg.value = ''; return; }
    if (e.key !== 'Enter') return;
    S.fh = { ...(S.fh || filtrosHistorial()), q: bg.value.trim(), desde: diaAR(-365), hasta: '' }; bg.value = '';
    if (location.hash === '#/historial') router(); else location.hash = '#/historial';
  };
  pintarEnvio();
  if (otra) window.scrollTo(0, 0);
  try { await r.v($('#vista'), () => esta === vuelta); datosTablero().then(pintarContadores).catch(() => null); }
  catch (e) {
    if (S.token && $('#vista') && esta === vuelta) {
      $('#vista').innerHTML = `<div class="panel panel-pad"><h2>No se pudo cargar</h2><p class="muted">${esc(e.message)}</p><button class="btn btn-acento" id="b-reint">${ICO.refresh}Reintentar</button></div>`;
      $('#b-reint').onclick = () => router();
    }
  }
}
async function actualizar() {
  const b = $('#b-actualizar');
  if (b) b.classList.add('girando');
  try {
    const reg = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : null;
    if (reg) { await reg.update().catch(() => null); if (reg.waiting || reg.installing) { location.reload(); return; } }
    await enviarCola();
    const y = await apiRed('/api/yo'); rapidaGuardar(rapidaClave('/api/yo'), y); S.user = y.usuario; S.ro = !!y.usuario.solo_lectura;
    rapidaGuardar(rapidaClave(TAB), await apiRed(TAB));
    await router(); toast('Actualizado');
  } catch (e) { toast(e.message, true); }
  finally { const x = $('#b-actualizar'); if (x) x.classList.remove('girando'); }
}
async function iniciar() {
  if (await canjearAcceso() === 'redirigiendo') return;
  if (!S.token) return vistaLogin();
  leerCola();
  try { const r = await api('/api/yo'); S.user = r.usuario; S.ro = !!r.usuario.solo_lectura; }
  catch (e) { if (S.token) { $('#app').innerHTML = `<div class="vacio"><span class="grande">No se pudo conectar</span>${esc(e.message)}<p><button class="btn btn-acento" onclick="location.reload()">Reintentar</button></p></div>`; } return; }
  if (!RUTAS.some(x => x.re.test(location.hash))) history.replaceState(null, '', location.pathname + location.search + rutaInicial());
  await router();
  enviarCola();
  // lo que se abre después queda traído de antemano
  (window.requestIdleCallback || ((f) => setTimeout(f, 600)))(() => { api(urlReg(filtrosHistorial(), true)).catch(() => null); api(urlReg(filtrosInforme())).catch(() => null); });
  // el tablero se mantiene al día solo: la hora corre en el dispositivo y cada minuto se mira si cargó algo otra persona
  setInterval(() => { if (document.hidden) return; if (S.nav === 'tinas') redibujoSuave(() => router()); else api(TAB).catch(() => null); }, 60e3);
}
window.addEventListener('hashchange', router);
document.addEventListener('visibilitychange', () => { if (!document.hidden && S.user) { enviarCola(); redibujoSuave(() => router()); } });
document.addEventListener('DOMContentLoaded', iniciar);
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { const b = $('#buscar-global'); if (b) { e.preventDefault(); b.focus(); b.select(); } }
});

// ---------------------------------------------------------------------------
//  TINAS (tablero)
// ---------------------------------------------------------------------------
const mark = (ok, si, no) => ok ? `<span class="bx-ok">${ICO.check}${si}</span>` : `<span class="bx-nc">${no}</span>`;
function curva(ts, alto = 40) {
  if (!ts.length) return '';
  const W = 240, vs = ts.map(t => t.temp), lo = Math.min(-1, ...vs), hi = Math.max(8, ...vs), y = (v) => alto - 4 - (v - lo) / (hi - lo) * (alto - 8), x = (i) => ts.length === 1 ? W / 2 : 6 + i * (W - 12) / (ts.length - 1);
  return `<svg class="t-curva" viewBox="0 0 ${W} ${alto}" aria-hidden="true"><rect x="0" y="${y(LIM.max).toFixed(1)}" width="${W}" height="${(y(LIM.min) - y(LIM.max)).toFixed(1)}" rx="3"/><polyline points="${ts.map((t, i) => x(i).toFixed(1) + ',' + y(t.temp).toFixed(1)).join(' ')}"/>${ts.map((t, i) => `<circle cx="${x(i).toFixed(1)}" cy="${y(t.temp).toFixed(1)}" r="3.4" class="${t.fuera ? 'mal' : ''}"/>`).join('')}</svg>`;
}
const FILTROS = { act: 'En maduración', mal: 'Fuera de límite', tarde: 'Tomas atrasadas', larga: 'Más de 24 horas', sucias: 'Sin limpiar' };
async function vistaTinas(el, sigue) {
  const D = await datosTablero(); if (!sigue()) return;
  const ahora = Date.now(), act = new Map(D.cargas.filter(c => c.activa).map(c => [c.tina, c]));
  const T = ORDEN.map(n => D.tinas.find(x => x.n === n)).filter(Boolean).map(x => { const c = act.get(x.n), e = c && estado(c, ahora); return { ...x, c, e, k: { act: !!c, mal: !!e?.mal, tarde: !!e?.tarde, larga: !!e?.larga, sucias: sucia(x, D) } }; });
  const n = (k) => T.filter(x => x.k[k]).length;
  if (S.filtro && !n(S.filtro)) S.filtro = '';
  const saludo = +hm(ahora).slice(0, 2) < 13 ? 'Buen día' : +hm(ahora).slice(0, 2) < 20 ? 'Buenas tardes' : 'Buenas noches';
  const nombre = String(S.user.nombre || '').split(' ')[0], kp = (k, sub, clase) => `<button type="button" class="kpi t-kpi ${clase}" data-f="${k}" aria-pressed="${S.filtro === k}" ${n(k) ? '' : 'disabled'}><div class="et">${FILTROS[k]}</div><div class="val">${n(k)}</div><div class="sub">${sub}</div></button>`;
  const prox = LIM.horarios.map(h => String(h).padStart(2, '0') + ':00').find(h => h > hm(ahora - LIM.tolerancia * MIN)) || '06:00';
  el.innerHTML = `<div class="encabezado"><div><h1>${saludo}${nombre ? ', ' + esc(nombre) : ''}</h1><p>${esc(diaSemana(dia(ahora)))} · Planta Helados · límites ${LIM.min} °C a ${LIM.max} °C, hasta ${LIM.horas} horas en la tina · horario de toma: ${prox}</p></div></div>
    <div class="kpis t-kpis">${kp('act', `de ${T.filter(x => !x.fuera).length} disponibles`, 'pista')}${kp('mal', n('mal') ? 'Informar al responsable' : 'Todo dentro', n('mal') ? 'alerta' : 'ok')}${kp('tarde', n('tarde') ? 'Tomar ahora' : 'Al día', n('tarde') ? 'aviso' : 'ok')}${kp('larga', n('larga') ? 'Vaciar' : 'Ninguna', n('larga') ? 'alerta' : 'ok')}${kp('sucias', n('sucias') ? 'Limpiar antes de cargar' : 'Todas limpias', n('sucias') ? 'aviso' : 'ok')}</div>
    <div class="t-tablero">${T.filter(x => !S.filtro || x.k[S.filtro]).map(x => tarjeta(x, ahora)).join('')}</div>`;
  $$('[data-f]', el).forEach(b => b.onclick = () => { S.filtro = S.filtro === b.dataset.f ? '' : b.dataset.f; router(); });
  $$('[data-a]', el).forEach(b => b.onclick = () => { const x = T.find(y => y.n === b.dataset.n); ({ deshacer: () => abrirDeshacer(x), cargar: () => abrirCarga(x, D), tomar: () => abrirToma(x, D), vaciar: () => abrirVaciado(x, D), limpiar: () => { S.limp = { tina: x.n, ok: null, obs: '' }; location.hash = '#/limpieza'; }, fuera: () => abrirFuera(x), uso: () => { hacer({ tipo: 'uso', ref: x.n, m: 'PUT', p: '/api/tinas/' + x.n, b: { fuera: false }, txt: `Tina ${x.n} disponible` }); toast(`Tina ${x.n} disponible`); } })[b.dataset.a](); });
}
function tarjeta(x, ahora) {
  const cab = (b) => `<div class="t-cab"><h2>Tina ${x.n}</h2>${b}</div>`, bt = (a, t, c = '') => `<button type="button" class="btn ${c}" data-a="${a}" data-n="${x.n}">${t}</button>`, si = puedeCargar();
  if (!x.c) {
    if (x.fuera) return `<article class="panel t-tina vacia">${cab('<span class="tag">Fuera de uso</span>')}<p class="t-nota">${esc(x.motivo) || 'Sin motivo anotado'}</p>${si ? `<div class="t-bot">${bt('uso', 'Volver a usar')}</div>` : ''}</article>`;
    return `<article class="panel t-tina vacia">${cab(x.k.sucias ? '<span class="t-et avi">Sin limpiar</span>' : '<span class="tag">Vacía</span>')}
      <p class="t-nota">${x.k.sucias ? `Se vació ${dia(x.vaciada) === dia(ahora) ? 'a las' : 'el'} ${cuando(x.vaciada)}` : x.limpia ? `Última limpieza: ${cuando(x.limpia)}` : 'Lista para cargar'}</p>
      ${si ? `<div class="t-bot">${x.k.sucias ? bt('limpiar', 'Registrar limpieza', 'btn-acento') + bt('cargar', 'Cargar') : bt('cargar', 'Cargar tina', 'btn-acento')}</div><div class="t-links">${x.k.sucias && x.ultima && puedeCorregir() ? `<button type="button" class="btn-link small" data-a="deshacer" data-n="${x.n}">Deshacer vaciado</button>` : ''}<button type="button" class="btn-link small" data-a="fuera" data-n="${x.n}">Marcar fuera de uso</button></div>` : ''}</article>`;
  }
  const { c, e } = x, pc = Math.min(100, e.lleva / (LIM.horas * H) * 100);
  return `<article class="panel t-tina ${e.mal || e.larga ? 'mal' : e.tarde ? 'avi' : ''}">
    ${cab(e.mal ? '<span class="bx-nc">Fuera de límite</span>' : e.larga ? '<span class="bx-nc">Más de 24 h</span>' : e.tarde ? '<span class="t-et avi">Toma atrasada</span>' : '<span class="bx-ok">En maduración</span>')}
    <p class="t-prod"><b>${esc(c.base)}</b> · lote ${esc(c.lote)}</p>
    <div class="t-temp ${e.mal ? 'mal' : ''}"><strong>${e.u ? fT(e.u.temp) : '—'}</strong>${e.u ? `<span>a las ${hm(e.u.t)}<br>hace ${dur(ahora - e.u.t)}</span>` : '<span>Sin tomas</span>'}</div>
    ${curva(c.tomas)}
    <div class="t-perm"><span>${dur(e.lleva)} en la tina</span><span>${LIM.horas} h</span><div class="track"><i class="${e.larga ? 'mal' : e.lleva > (LIM.horas - 4) * H ? 'avi' : ''}" style="width:${pc}%"></i></div></div>
    <p class="t-prox ${e.tarde ? 'avi' : ''}">${e.tarde ? `Tocaba a las ${cuando(e.toca)}` : `Próxima toma: ${cuando(e.toca)}`}</p>
    ${si ? `<div class="t-bot">${bt('tomar', 'Tomar temperatura', 'btn-acento')}${bt('vaciar', 'Vaciar')}</div>` : ''}</article>`;
}

// ---- Ventanas de carga ----
const cTexto = (id, l, v = '', extra = '') => `<div class="campo"><label for="${id}">${l}</label><input id="${id}" value="${esc(v)}" autocomplete="off" ${extra}></div>`;
const cHora = (id, l, t) => `<div class="campo"><label for="${id}">${l}</label><input type="datetime-local" id="${id}" value="${aCampo(t)}"></div>`;
const cTemp = (v = '') => `<div class="campo"><label for="f-temp">Temperatura</label><div class="t-num"><button type="button" class="btn" id="f-signo" aria-label="Cambiar entre bajo cero y sobre cero">±</button><input id="f-temp" inputmode="decimal" autocomplete="off" placeholder="0,0" value="${esc(v)}"><span>°C</span></div></div><div id="f-fuera"></div>`;
const dl = (id, xs) => `<datalist id="${id}">${[...new Set(xs)].map(x => `<option value="${esc(x)}">`).join('')}</datalist>`;
const cPie = (t) => `<p class="t-err" id="f-err" role="alert"></p><div class="acciones t-pie"><button type="button" class="btn" data-no>Cancelar</button><button type="submit" class="btn btn-acento btn-grande">${t}</button></div>`;
const cAviso = (resp = '', acc = '') => `<div class="t-aviso mal quieto">${ICO.alert}<span id="f-fuera-t"></span></div>${cTexto('f-resp', 'Responsable de turno informado', resp, 'list="l-resp"')}<div class="campo"><label for="f-acc">Acción / observación</label><textarea id="f-acc" rows="2">${esc(acc)}</textarea></div>`;
// Muestra lo que hay que informar cuando la temperatura escrita está fuera de límite
function conectarTemp(el, previo = {}) {
  const i = $('#f-temp', el), caja = $('#f-fuera', el), ver = () => { const v = leerT(i.value), mal = v != null && malT(v);
    if (mal && !$('#f-resp', caja)) caja.innerHTML = cAviso(previo.resp, previo.acc); else if (!mal) caja.innerHTML = '';
    if (mal) $('#f-fuera-t', caja).innerHTML = `<b>${fT(v)} está fuera del límite</b> (${LIM.min} °C a ${LIM.max} °C). Informá al responsable de turno.`; };
  i.oninput = ver; $('#f-signo', el).onclick = () => { const s = i.value.trim(); i.value = s.startsWith('-') ? s.slice(1) : '-' + s; i.focus(); ver(); }; ver();
}
// Ventana con formulario: valida, cierra en el acto y manda por detrás
function ventana(html, alMontar, guardar) {
  modal(`<form class="t-form" novalidate>${html}</form>`, { foco: false, alMontar: (el, cerrar) => {
    if (alMontar) alMontar(el);
    const err = (m, id) => { $('#f-err', el).textContent = m; const x = id && $(id, el); if (x) x.focus(); return null; }, val = (id) => ($(id, el)?.value || '').trim();
    $('[data-no]', el).onclick = cerrar;
    $('form', el).onsubmit = (e) => { e.preventDefault(); $('#f-err', el).textContent = ''; const op = guardar(val, err, el); if (op) { cerrar(); hacer(op); toast(op.txt); } };
    const f = $('[data-foco]', el) || $('input:not([type="datetime-local"])', el); if (f) setTimeout(() => f.focus(), 30);
  } });
}
const FUT = () => Date.now() + 5 * MIN, minuto = (t) => Math.floor(t / MIN);
function leerToma(val, err, inicio) {
  const temp = leerT(val('#f-temp')), t = deCampo(val('#f-t'));
  if (temp == null || temp < -30 || temp > 40) return err('Ingresá una temperatura válida.', '#f-temp');
  if (!t) return err('Revisá la hora de la toma.', '#f-t');
  if (t > FUT()) return err('La hora de la toma no puede ser futura.', '#f-t');
  if (minuto(t) < minuto(inicio)) return err('La toma no puede ser anterior al llenado de la tina.', '#f-t');
  const mal = malT(temp); if (mal && !val('#f-resp')) return err('Indicá a qué responsable de turno se informó.', '#f-resp');
  return { t, temp, resp: mal ? val('#f-resp') : '', acc: mal ? val('#f-acc') : '' };
}
function abrirCarga(x, D) {
  const a = Date.now();
  ventana(`<h2>Cargar tina ${x.n}</h2>${x.k.sucias ? `<div class="t-aviso quieto">${ICO.alert}<span><b>No tiene registrada la limpieza</b> desde que se vació (${esc(cuando(x.vaciada))}).</span></div>` : ''}
    <div class="t-2">${cTexto('f-base', 'Base', '', 'list="l-base" data-foco')}${cTexto('f-lote', 'Lote', '', 'inputmode="numeric"')}</div>${dl('l-base', D.bases)}${dl('l-resp', D.avisos)}
    <p class="ayuda">Llenar la tina por completo, dejar reposar unos minutos y tomar la primera temperatura.</p>
    <div class="t-2">${cHora('f-ini', 'Llenado', a)}${cHora('f-t', 'Primera toma', a)}</div>${cTemp()}${cPie('Guardar carga')}`, conectarTemp, (val, err) => {
    if (!val('#f-base')) return err('Completá la base.', '#f-base'); if (!val('#f-lote')) return err('Completá el lote.', '#f-lote');
    const inicio = deCampo(val('#f-ini')); if (!inicio) return err('Revisá la hora de llenado.', '#f-ini'); if (inicio > FUT()) return err('La hora de llenado no puede ser futura.', '#f-ini');
    if (x.vaciada && minuto(inicio) < minuto(x.vaciada)) return err(`La tina se vació el ${fh(x.vaciada)}: el llenado no puede ser anterior.`, '#f-ini');
    const t = leerToma(val, err, inicio); if (!t) return null;
    const id = nuevoId(); return { tipo: 'cargar', ref: id, m: 'POST', p: '/api/cargas', b: { id, tina: x.n, base: val('#f-base'), lote: val('#f-lote'), inicio, toma: { id: nuevoId(), ...t } }, txt: `Tina ${x.n} cargada, ${fT(t.temp)}` };
  });
}
function abrirToma(x, D) {
  ventana(`<h2>Tina ${x.n}: ${esc(x.c.base)}</h2><p class="muted" style="margin:-8px 0 14px">Lote ${esc(x.c.lote)} · cargada ${esc(cuando(x.c.inicio))} · última toma ${x.e.u ? `${fT(x.e.u.temp)} a las ${hm(x.e.u.t)}` : 'sin registrar'}</p>
    ${cTemp()}${dl('l-resp', D.avisos)}${cHora('f-t', 'Hora de la toma', Date.now())}${cPie('Guardar temperatura')}`, conectarTemp, (val, err) => {
    const t = leerToma(val, err, x.c.inicio); if (!t) return null;
    return { tipo: 'tomar', ref: x.c.id, m: 'POST', p: `/api/cargas/${x.c.id}/tomas`, b: { id: nuevoId(), ...t }, txt: `Tina ${x.n}: ${fT(t.temp)}` };
  });
}
function abrirVaciado(x, D) {
  const a = Date.now(), larga = (t) => t - x.c.inicio > LIM.horas * H;
  ventana(`<h2>Vaciar tina ${x.n}</h2><p class="muted" style="margin:-8px 0 14px">${esc(x.c.base)} · lote ${esc(x.c.lote)}</p><div id="f-lleva"></div>${cHora('f-t', 'Fecha y hora de vaciado', a)}<div id="f-larga"></div>${dl('l-resp', D.avisos)}${cPie('Confirmar vaciado')}`, (el) => {
    const ver = () => { const t = deCampo($('#f-t', el).value) || a, l = larga(t); $('#f-lleva', el).innerHTML = `<div class="t-aviso quieto ${l ? 'mal' : 'bien'}">${l ? ICO.alert : ICO.check}<span><b>${dur(t - x.c.inicio)} en la tina.</b>${l ? ' Supera las 24 horas: informá al responsable de turno.' : ''}</span></div>`;
      const c = $('#f-larga', el); if (l && !$('#f-resp', c)) c.innerHTML = cTexto('f-resp', 'Responsable de turno informado', '', 'list="l-resp"'); else if (!l) c.innerHTML = ''; };
    $('#f-t', el).onchange = ver; ver();
  }, (val, err) => {
    const t = deCampo(val('#f-t')), u = x.c.tomas[x.c.tomas.length - 1];
    if (!t || t > FUT()) return err('Revisá la fecha y hora de vaciado.', '#f-t');
    if (minuto(t) < minuto(Math.max(x.c.inicio, u ? u.t : 0))) return err(`El vaciado no puede ser anterior a la última toma (${fh(u ? u.t : x.c.inicio)}).`, '#f-t');
    if (larga(t) && !val('#f-resp')) return err('Indicá a qué responsable de turno se informó.', '#f-resp');
    return { tipo: 'vaciar', ref: x.c.id, m: 'POST', p: `/api/cargas/${x.c.id}/vaciar`, b: { t, resp: larga(t) ? val('#f-resp') : '' }, txt: `Tina ${x.n} vaciada` };
  });
}
// Un vaciado marcado por error (Calidad): la tina vuelve a maduración con su base, su lote y todas sus tomas
function abrirDeshacer(x) {
  const c = x.ultima, u = c.tomas[c.tomas.length - 1];
  ventana(`<h2>Deshacer el vaciado de la tina ${x.n}</h2><p class="muted" style="margin:-8px 0 14px">${esc(c.base)} · lote ${esc(c.lote)} · cargada ${esc(cuando(c.inicio))}${u ? ` · última toma ${fT(u.temp)} a las ${hm(u.t)}` : ''}</p>
    <div class="t-aviso quieto">${ICO.alert}<span>${esc(c.fin_por)} la marcó como vaciada (${esc(cuando(c.fin))}). La tina vuelve a <b>En maduración</b>, con todas sus tomas, y se puede seguir cargando la temperatura.</span></div>
    ${cTexto('f-motivo', 'Motivo de la corrección', '', 'data-foco placeholder="Por ejemplo, se marcó la tina equivocada"')}<p class="ayuda">Queda guardado quién lo corrigió y por qué.</p>${cPie('Deshacer vaciado')}`, null, (val, err) => {
    if (!val('#f-motivo')) return err('Escribí el motivo de la corrección.', '#f-motivo');
    return { tipo: 'deshacer', ref: c.id, m: 'PUT', p: `/api/cargas/${c.id}/deshacer-vaciado`, b: { motivo: val('#f-motivo') }, que: [`Vaciado del ${fh(c.fin)}, registrado por ${c.fin_por}, anulado`], txt: `Tina ${x.n} otra vez en maduración` };
  });
}
function abrirFuera(x) {
  ventana(`<h2>Tina ${x.n} fuera de uso</h2>${cTexto('f-mot', 'Motivo (opcional)', '', 'placeholder="Por ejemplo, mantenimiento"')}${cPie('Marcar fuera de uso')}`, null,
    (val) => ({ tipo: 'uso', ref: x.n, m: 'PUT', p: '/api/tinas/' + x.n, b: { fuera: true, motivo: val('#f-mot') }, txt: `Tina ${x.n} fuera de uso` }));
}

// ---------------------------------------------------------------------------
//  LIMPIEZA
// ---------------------------------------------------------------------------
async function vistaLimpieza(el, sigue) {
  const [D, R] = await Promise.all([datosTablero(), api(urlReg({ desde: diaAR(-30), hasta: '' }))]); if (!sigue()) return;
  const L = S.limp || (S.limp = { tina: '', ok: null, obs: '' }), llenas = new Set(D.cargas.filter(c => c.activa).map(c => c.tina)), suc = D.tinas.filter(x => sucia(x, D));
  const vistas = new Map(R.limpiezas.map(l => [l.id, l])); D.limpiezas.forEach(l => vistas.set(l.id, l));
  const ult = [...vistas.values()].sort((a, b) => b.t - a.t).slice(0, 15);
  el.innerHTML = `<div class="encabezado"><div><h1>Limpieza</h1><p>Monitoreo POES · Limpieza de maduradoras · ${REG_LIMPIEZA}</p></div></div>
    <div class="${puedeCargar() ? 'dos t-dos' : ''}">${puedeCargar() ? `<form class="panel panel-pad t-form" id="limp" novalidate><h2>Registrar una limpieza</h2>
      <div class="campo"><span class="lbl">Tina</span><div class="t-botones">${ORDEN.slice().sort().map(n => `<button type="button" data-tina="${n}" class="${L.tina === n ? 'on' : ''} ${suc.some(x => x.n === n) ? 'suc' : ''}" aria-pressed="${L.tina === n}" ${llenas.has(n) ? 'disabled title="En maduración"' : ''}>${n}</button>`).join('')}</div><p class="ayuda">${suc.length ? `Con punto naranja, ${suc.length === 1 ? 'la que se vació y falta limpiar' : 'las que se vaciaron y falta limpiar'}.` : 'Todas las tinas vacías están limpias.'}</p></div>
      ${cHora('f-t', 'Fecha y hora de la limpieza', L.t || Date.now())}
      <div class="campo"><span class="lbl">Resultado</span><div class="t-okx"><button type="button" data-ok="1" class="ok ${L.ok === true ? 'on' : ''}" aria-pressed="${L.ok === true}">${ICO.check}OK</button><button type="button" data-ok="0" class="mal ${L.ok === false ? 'on' : ''}" aria-pressed="${L.ok === false}">${ICO.x}Hay un desvío</button></div></div>
      ${L.ok === false ? `<div class="campo"><label for="f-obs">Detalle del desvío</label><textarea id="f-obs" rows="3" placeholder="Qué se encontró y qué se hizo">${esc(L.obs)}</textarea></div>` : ''}
      <p class="t-err" id="f-err" role="alert"></p><button type="submit" class="btn btn-acento btn-grande" style="width:100%">Guardar limpieza</button></form>` : ''}
    <div class="panel"><div class="panel-titulo"><h2>Últimas limpiezas</h2><span class="ayuda">30 días</span></div>${tablaLimp(ult)}</div></div>`;
  conectarCorregir(el, { cargas: [], limpiezas: ult });
  const f = $('#limp', el); if (!f) return;
  const toma = () => { const o = $('#f-obs', el); if (o) L.obs = o.value; const v = $('#f-t', el).value; if (v !== $('#f-t', el).defaultValue) L.t = deCampo(v); };
  $$('[data-tina]', el).forEach(b => b.onclick = () => { toma(); L.tina = b.dataset.tina; router(); });
  $$('[data-ok]', el).forEach(b => b.onclick = async () => { toma(); L.ok = b.dataset.ok === '1'; await router(); if (!L.ok) $('#f-obs')?.focus(); });
  f.onsubmit = (e) => { e.preventDefault(); toma(); const t = deCampo($('#f-t', el).value), err = (m) => { $('#f-err', el).textContent = m; };
    if (!L.tina) return err('Elegí la tina.'); if (!t || t > FUT()) return err('Revisá la fecha y hora de la limpieza.'); if (L.ok === null) return err('Indicá si la limpieza está OK o si hay un desvío.'); if (!L.ok && !L.obs.trim()) return err('Detallá el desvío.');
    const id = nuevoId(), op = { tipo: 'limpiar', ref: id, m: 'POST', p: '/api/limpiezas', b: { id, tina: L.tina, t, ok: L.ok, obs: L.ok ? '' : L.obs.trim() }, txt: `Limpieza de la tina ${L.tina} guardada` };
    S.limp = null; document.activeElement?.blur(); hacer(op); toast(op.txt); };
}
const verifCelda = (v) => v ? `<span class="t-ver" title="${esc(fh(v.at))}">${ICO.shield}${esc(v.por)}</span>` : '<span class="t-et avi">Pendiente</span>';
const nota = (x) => x.cambios?.length ? `<div class="t-corr">${x.cambios.map(c => `Corregido el ${esc(fh(c.at))} por ${esc(c.por)} (${esc(c.motivo)}): ${esc(c.que.join('; '))}`).join('<br>')}</div>` : '';
const bCorr = (tipo, id, t = 'Corregir') => puedeCorregir() ? `<button type="button" class="btn-link small" data-corr="${tipo}" data-id="${esc(id)}">${t}</button>` : '';
const okLimp = (l) => l.anulada ? '<span class="tag">Anulada</span>' : mark(l.ok, 'OK', 'Desvío');
const detLimp = (l) => [l.obs, l.verif?.acc && 'Acción correctiva: ' + l.verif.acc].filter(Boolean).join('. ');
function tablaLimp(ls) {
  return ls.length ? `<div class="tabla-wrap"><table><thead><tr><th>Fecha</th><th>Tina</th><th>Resultado</th><th>Registró</th><th>Verificó</th>${ls.some(l => detLimp(l) || l.cambios.length) ? '<th>Detalle</th>' : ''}${puedeCorregir() ? '<th></th>' : ''}</tr></thead><tbody>${ls.map(l => `<tr><td class="t-nw">${dm(l.t)} ${hm(l.t)}</td><td><b>${esc(l.tina)}</b></td><td>${okLimp(l)}</td><td class="t-per">${esc(l.registro)}</td><td class="t-per">${l.anulada ? '—' : verifCelda(l.verif)}</td>${ls.some(k => detLimp(k) || k.cambios.length) ? `<td><span class="t-una" title="${esc([detLimp(l), corrTxt(l)].filter(Boolean).join('. '))}">${esc([detLimp(l), corrTxt(l)].filter(Boolean).join('. ')) || '—'}</span></td>` : ''}${puedeCorregir() ? `<td>${l.anulada ? '' : bCorr('limpieza', l.id)}</td>` : ''}</tr>`).join('')}</tbody></table></div>` : '<div class="vacio"><span class="grande">Todavía no hay limpiezas</span>Las que se registren aparecen acá.</div>';
}

// ---------------------------------------------------------------------------
//  VERIFICAR (Calidad)
// ---------------------------------------------------------------------------
const infoFuera = (t) => t.fuera ? [t.resp && 'Informado a ' + t.resp, t.acc].filter(Boolean).join('. ') : '';
async function vistaVerificar(el, sigue) {
  const D = await datosTablero(); if (!sigue()) return;
  $$('[data-acc]', el).forEach(t => { S.acc[t.dataset.acc] = t.value; });
  const cs = pendTomas(D).map(c => ({ c, ts: c.tomas.filter(t => !t.verif) })).sort((a, b) => a.ts[0].t - b.ts[0].t), ls = pendLimp(D).sort((a, b) => a.t - b.t);
  const bien = [...cs.filter(x => !x.ts.some(t => t.fuera)).map(x => ({ tipo: 'tomas', id: x.c.id })), ...ls.filter(l => l.ok).map(l => ({ tipo: 'limpieza', id: l.id }))];
  const accion = (id) => `<div class="campo"><label for="a-${esc(id)}">Acción correctiva realizada</label><textarea id="a-${esc(id)}" data-acc="${esc(id)}" rows="2">${esc(S.acc[id] || '')}</textarea></div>`;
  el.innerHTML = `<div class="encabezado"><div><h1>Verificar</h1><p>Calidad revisa las tomas y las limpiezas. Cuando algo estuvo fuera de límite o con un desvío, se anota la acción correctiva.</p></div>${bien.length > 1 ? `<div class="acciones"><button class="btn btn-acento" id="v-todo">${ICO.check}Verificar las ${bien.length} que están bien</button></div>` : ''}</div>
    ${cs.length || ls.length ? '' : `<div class="panel"><div class="vacio"><span class="grande">Está todo verificado</span>Lo que cargue la planta va a aparecer acá.</div></div>`}
    ${cs.length ? `<h2 class="t-sec">Temperaturas</h2><div class="t-pend">${cs.map(({ c, ts }) => { const mal = ts.some(t => t.fuera); return `<article class="panel panel-pad ${mal ? 'mal' : ''}"><div class="t-cab"><h3>Tina ${esc(c.tina)}</h3>${mark(!mal, 'Dentro de límite', 'Fuera de límite')}</div><p class="t-prod"><b>${esc(c.base)}</b> · lote ${esc(c.lote)} · ${c.activa ? 'en maduración' : 'vaciada'}</p>
      <ul class="t-tomas">${ts.map(t => `<li class="${t.fuera ? 'mal' : ''}"><b>${fT(t.temp)}</b><span>${cuando(t.t)} · ${esc(t.registro)}</span>${t.fuera ? `<em>${esc(infoFuera(t))}</em>` : ''}${nota(t)}${bCorr('toma', t.id)}</li>`).join('')}</ul>${mal ? accion(c.id) : ''}<button class="btn btn-negro" data-v="tomas" data-id="${esc(c.id)}" ${mal ? 'data-pide' : ''}>Verificar ${plu(ts.length, 'toma', 'tomas')}</button></article>`; }).join('')}</div>` : ''}
    ${ls.length ? `<h2 class="t-sec">Limpiezas</h2><div class="t-pend">${ls.map(l => `<article class="panel panel-pad ${l.ok ? '' : 'mal'}"><div class="t-cab"><h3>Tina ${esc(l.tina)}</h3>${mark(l.ok, 'OK', 'Desvío')}</div><p class="t-prod">${cuando(l.t)} · ${esc(l.registro)}</p>${l.ok ? '' : `<p><b>Desvío:</b> ${esc(l.obs)}</p>${accion(l.id)}`}${nota(l)}<div class="acciones"><button class="btn btn-negro" data-v="limpieza" data-id="${esc(l.id)}" ${l.ok ? '' : 'data-pide'}>Verificar limpieza</button>${bCorr('limpieza', l.id)}</div></article>`).join('')}</div>` : ''}`;
  const mandar = (items, txt) => { document.activeElement?.blur(); hacer({ tipo: 'verificar', ref: '', m: 'POST', p: '/api/verificar', b: { items }, txt }); toast(txt); };
  $$('[data-v]', el).forEach(b => b.onclick = () => { const id = b.dataset.id, t = $(`[data-acc="${id}"]`, el), acc = t ? t.value.trim() : '';
    if (b.hasAttribute('data-pide') && !acc) { toast('Anotá la acción correctiva', true); return t.focus(); }
    delete S.acc[id]; if (t) t.removeAttribute('data-acc'); mandar([{ tipo: b.dataset.v, id, acc, hasta: Date.now() }], 'Verificado'); });
  if ($('#v-todo')) $('#v-todo').onclick = () => mandar(bien.map(x => ({ ...x, hasta: Date.now() })), `${bien.length} registros verificados`);
  conectarCorregir(el, D);
}

// ---- Correcciones: Calidad y la Líder. Queda qué cambió, quién y por qué, y el registro vuelve a verificación ----
function conectarCorregir(el, D) {
  $$('.t-una', el).forEach(x => x.onclick = () => x.classList.toggle('toda'));   // el detalle largo se lee completo al tocarlo
  $$('[data-corr]', el).forEach(b => b.onclick = () => { const id = b.dataset.id, tipo = b.dataset.corr;
    const x = tipo === 'carga' ? D.cargas.find(c => c.id === id) : tipo === 'toma' ? D.cargas.flatMap(c => c.tomas).find(t => t.id === id) : D.limpiezas.find(l => l.id === id);
    if (x) abrirCorreccion(tipo, x, D.cargas.find(c => c.id === x.carga)); });
}
function abrirCorreccion(tipo, x, c) {
  const campos = tipo === 'toma' ? `<h2>Corregir toma de la tina ${esc(x.tina)}</h2>${cTemp(String(x.temp).replace('.', ','))}${cHora('f-t', 'Hora de la toma', x.t)}`
    : tipo === 'carga' ? `<h2>Corregir carga de la tina ${esc(x.tina)}</h2><div class="t-2">${cTexto('f-base', 'Base', x.base)}${cTexto('f-lote', 'Lote', x.lote)}</div><div class="t-2">${cHora('f-ini', 'Llenado', x.inicio)}${x.fin ? cHora('f-fin', 'Vaciado', x.fin) : ''}</div>`
      : `<h2>Corregir limpieza</h2><div class="t-2">${cTexto('f-tina', 'Tina', x.tina, 'inputmode="numeric" maxlength="2"')}${cHora('f-t', 'Fecha y hora', x.t)}</div><div class="campo"><span class="lbl">Resultado</span><div class="t-okx"><button type="button" data-ok="1" class="ok ${x.ok ? 'on' : ''}">${ICO.check}OK</button><button type="button" data-ok="0" class="mal ${x.ok ? '' : 'on'}">${ICO.x}Hay un desvío</button><button type="button" data-ok="no" class="nada">No se hizo</button></div></div><p class="ayuda" id="f-anula" hidden>La limpieza queda anulada y la tina vuelve a figurar sin limpiar. El registro no se borra: se ve como “Anulada”.</p><div class="campo" id="f-obs-c" ${x.ok ? 'hidden' : ''}><label for="f-obs">Detalle del desvío</label><textarea id="f-obs" rows="2">${esc(x.obs)}</textarea></div>`;
  let ok = x.ok;
  ventana(`${campos}${cTexto('f-motivo', 'Motivo de la corrección')}<p class="ayuda">Queda guardado qué cambió, quién lo cambió y por qué.${tipo === 'carga' ? '' : '<span id="f-vuelve"> El registro vuelve a verificación.</span>'}</p>${cPie('Guardar corrección')}`, (el) => {
    if (tipo === 'toma') conectarTemp(el, x);
    $$('[data-ok]', el).forEach(b => b.onclick = () => { ok = b.dataset.ok === 'no' ? null : b.dataset.ok === '1'; $$('[data-ok]', el).forEach(k => k.classList.toggle('on', k === b)); $('#f-obs-c', el).hidden = ok !== false; $('#f-anula', el).hidden = ok !== null; $('#f-vuelve', el).hidden = ok === null; });
  }, (val, err) => {
    const h = (id, t) => val(id) === aCampo(t) ? t : deCampo(val(id)), que = [], ver = (n, a, b, f = (v) => v) => { if (a !== b) que.push(`${n}: ${a === '' || a == null ? 'vacío' : f(a)} pasó a ${b === '' || b == null ? 'vacío' : f(b)}`); }; let b;
    if (tipo === 'toma') {
      b = leerToma(val, err, c ? c.inicio : 0); if (!b) return null; b.t = h('#f-t', x.t);
      if (c?.fin && b.t > c.fin + MIN) return err('La toma no puede ser posterior al vaciado.', '#f-t');
      ver('Temperatura', x.temp, b.temp, fT); ver('Hora', x.t, b.t, fh); ver('Informado a', x.resp, b.resp); ver('Observación', x.acc, b.acc);
    } else if (tipo === 'carga') {
      b = { base: val('#f-base'), lote: val('#f-lote'), inicio: h('#f-ini', x.inicio) }; if (x.fin) b.fin = h('#f-fin', x.fin);
      const t1 = x.tomas[0], t2 = x.tomas[x.tomas.length - 1];
      if (!b.base || !b.lote) return err('Completá la base y el lote.'); if (!b.inicio || b.inicio > FUT()) return err('Revisá la hora de llenado.', '#f-ini');
      if (t1 && minuto(b.inicio) > minuto(t1.t)) return err(`El llenado no puede ser posterior a la primera toma (${fh(t1.t)}).`, '#f-ini');
      if (x.fin && (!b.fin || b.fin > FUT() || b.fin < b.inicio || (t2 && minuto(b.fin) < minuto(t2.t)))) return err('Revisá la hora de vaciado: tiene que ser posterior a la última toma.', '#f-fin');
      ver('Base', x.base, b.base); ver('Lote', x.lote, b.lote); ver('Llenado', x.inicio, b.inicio, fh); if (x.fin) ver('Vaciado', x.fin, b.fin, fh);
    } else if (ok === null) {
      if (!val('#f-motivo')) return err('Escribí el motivo de la corrección.', '#f-motivo');
      return { tipo: 'anular', ref: x.id, m: 'PUT', p: `/api/limpiezas/${x.id}/anular`, b: { motivo: val('#f-motivo') }, que: ['Limpieza anulada: no se hizo'], txt: `Limpieza de la tina ${x.tina} anulada` };
    } else {
      b = { tina: val('#f-tina').padStart(2, '0'), t: h('#f-t', x.t), ok, obs: ok ? '' : val('#f-obs') };
      if (!ORDEN.includes(b.tina)) return err('Esa tina no existe.', '#f-tina'); if (!b.t || b.t > FUT()) return err('Revisá la fecha y hora.', '#f-t'); if (!ok && !b.obs) return err('Detallá el desvío.', '#f-obs');
      ver('Tina', x.tina, b.tina); ver('Hora', x.t, b.t, fh); ver('Resultado', x.ok, b.ok, v => v ? 'OK' : 'Desvío'); ver('Detalle', x.obs, b.obs);
    }
    if (!que.length) return err('No cambiaste ningún dato.'); b.motivo = val('#f-motivo'); if (!b.motivo) return err('Escribí el motivo de la corrección.', '#f-motivo');
    return { tipo: 'corregir', que2: tipo, ref: x.id, m: 'PUT', p: `/api/corregir/${tipo}/${x.id}`, b, que, txt: 'Corrección guardada' };
  });
}

// ---------------------------------------------------------------------------
//  HISTORIAL
// ---------------------------------------------------------------------------
const urlReg = (F, inicio) => '/api/registros?' + new URLSearchParams({ desde: F.desde || '', hasta: F.hasta || '', ...(inicio ? { por: 'inicio' } : {}) });
function filtrosHistorial() { return { desde: diaAR(-30), hasta: '', q: '', mal: false, ver: 'cargas' }; }
async function vistaHistorial(el, sigue) {
  const F = S.fh || (S.fh = filtrosHistorial()), R = await api(urlReg(F, true)); if (!sigue()) return;
  const D = S.cola.reduce(aplicar, JSON.parse(JSON.stringify(R)));
  const cab = `<div class="encabezado"><div><h1>Historial</h1><p>Cada carga con sus tomas, y cada limpieza. Tocá una carga para ver el detalle.</p></div><div class="acciones"><button class="btn" id="b-csv">${ICO.download}Bajar a Excel</button></div></div>`;
  if (!$('#h-res', el)) {
    el.innerHTML = `${cab}<div class="panel"><div class="tabs"><button data-ver="cargas">Temperaturas</button><button data-ver="limpiezas">Limpiezas</button></div><div class="filtros">
      <div class="campo ancho"><label for="h-q">Buscar</label><div class="campo-buscar">${ICO.search}<input id="h-q" value="${esc(F.q)}" placeholder="Tina, base, lote o persona"></div></div>
      <div class="campo"><label for="h-d">Desde</label><input type="date" id="h-d" value="${esc(F.desde)}"></div><div class="campo"><label for="h-h">Hasta</label><input type="date" id="h-h" value="${esc(F.hasta)}"></div>
      <label class="check t-check"><input type="checkbox" id="h-mal" ${F.mal ? 'checked' : ''}><span id="h-mal-t"></span></label></div><div id="h-res"></div></div>`;
    $('#h-q').oninput = (e) => { F.q = e.target.value.trim(); $('#vista')._pintar(); };
    $('#h-q').onkeydown = (e) => { if (e.key === 'Escape' && e.target.value) { e.preventDefault(); e.target.value = ''; F.q = ''; $('#vista')._pintar(); } };
    ['#h-d', '#h-h'].forEach(s => $(s).onchange = () => { const d = $('#h-d').value, h = $('#h-h').value; if (d && h && d > h) return toast('La fecha “Desde” es posterior a “Hasta”', true); F.desde = d || diaAR(-30); F.hasta = h; router(); });
    $('#h-mal').onchange = (e) => { F.mal = e.target.checked; $('#vista')._pintar(); };
    $$('[data-ver]', el).forEach(b => b.onclick = () => { F.ver = b.dataset.ver; $('#vista')._pintar(); });
  } else if ($('#h-q').value.trim() !== F.q) { $('#h-q').value = F.q; $('#h-d').value = F.desde; $('#h-h').value = F.hasta; }
  let cs = [], ls = [];
  const abiertas = new Set($$('details[open]', el).map(d => d.dataset.id));
  const pintar = el._pintar = () => {
    const q = sinTilde(F.q), v = (...xs) => !q || q.split(/\s+/).every(p => sinTilde(xs.join(' ')).includes(p));
    $$('[data-ver]', el).forEach(b => b.classList.toggle('activo', b.dataset.ver === F.ver)); $('#h-mal-t').textContent = F.ver === 'cargas' ? 'Solo fuera de límite o más de 24 horas' : 'Solo con desvío';
    cs = D.cargas.filter(c => v('tina', c.tina, c.base, c.lote, c.registro, c.fin_por, ...c.tomas.map(t => t.registro)) && (!F.mal || c.tomas.some(t => t.fuera) || estado(c).larga)); ls = D.limpiezas.filter(l => v('tina', l.tina, l.registro, l.obs) && (!F.mal || (!l.ok && !l.anulada)));
    const res = $('#h-res');
    if (F.ver === 'limpiezas') { res.innerHTML = ls.length ? tablaLimp(ls.slice(0, 400)) : '<div class="vacio"><span class="grande">No hay limpiezas con esos filtros</span>Probá con otras fechas o borrá la búsqueda.</div>'; conectarCorregir(res, D); return; }
    res.innerHTML = cs.length ? `<p class="t-cuenta">${plu(cs.length, 'carga', 'cargas')}${D.hay_mas ? ' (hay más: acortá las fechas)' : ''}, ${cs.filter(c => c.tomas.some(t => t.fuera)).length} con temperaturas fuera de límite</p>${cs.slice(0, 200).map(c => { const e = estado(c), mal = c.tomas.some(t => t.fuera), ts = c.tomas.map(t => t.temp), pend = c.tomas.some(t => !t.verif);
      return `<details class="t-det" data-id="${esc(c.id)}" ${abiertas.has(c.id) ? 'open' : ''}><summary><b class="t-n">Tina ${esc(c.tina)}</b><span class="t-q"><b>${esc(c.base)}</b><small>Lote ${esc(c.lote)}</small></span><span class="t-c"><b>${dma(c.inicio)} ${hm(c.inicio)}</b><small>${c.fin ? dur(e.lleva) + ' en la tina' : 'En maduración'}</small></span><span class="t-r">${ts.length ? (Math.min(...ts) === Math.max(...ts) ? fT(ts[0]) : `${fT(Math.min(...ts)).replace(' °C', '')} a ${fT(Math.max(...ts))}`) : ''}</span><span class="t-e">${mal ? '<span class="bx-nc">Fuera de límite</span>' : e.larga ? '<span class="bx-nc">Más de 24 h</span>' : pend ? '<span class="t-et avi">Sin verificar</span>' : `<span class="bx-ok">${ICO.check}OK</span>`}</span>${ICO.chev}</summary>
        <div class="t-cuerpo">${curva(c.tomas, 64)}<div class="tabla-wrap"><table><thead><tr><th>Hora</th><th>Temperatura</th><th>Registró</th><th>Verificó</th><th>Detalle</th>${puedeCorregir() ? '<th></th>' : ''}</tr></thead><tbody>${c.tomas.map(t => `<tr><td class="t-nw">${dm(t.t)} ${hm(t.t)}</td><td class="t-nw ${t.fuera ? 't-mal' : ''}"><b>${fT(t.temp)}</b></td><td class="t-per">${esc(t.registro)}</td><td class="t-per">${verifCelda(t.verif)}</td><td>${esc([infoFuera(t), t.verif?.acc && 'Acción correctiva: ' + t.verif.acc].filter(Boolean).join('. ')) || (t.cambios.length ? '' : '—')}${nota(t)}</td>${puedeCorregir() ? `<td>${bCorr('toma', t.id)}</td>` : ''}</tr>`).join('')}</tbody></table></div>
        <p class="t-nota">Cargó ${esc(c.registro)}${c.fin ? `. Vació ${esc(c.fin_por)} el ${fh(c.fin)}${c.fin_resp ? `, informado a ${esc(c.fin_resp)}` : ''}` : ''}.</p>${nota(c)}${bCorr('carga', c.id, 'Corregir base, lote u horarios')}</div></details>`; }).join('')}${cs.length > 200 ? '<p class="t-cuenta">Se muestran las primeras 200. El Excel trae todas.</p>' : ''}` : '<div class="vacio"><span class="grande">No hay cargas con esos filtros</span>Probá con otras fechas o borrá la búsqueda.</div>';
    conectarCorregir(res, D);
  };
  pintar();
  $('#b-csv').onclick = () => F.ver === 'cargas' ? csvTomas(cs) : csvLimp(ls);
}
function bajarCSV(nombre, filas) {
  if (filas.length < 2) return toast('No hay registros para bajar', true);
  const q = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"';
  bajar(new Blob(['\ufeff' + filas.map(f => f.map(q).join(';')).join('\r\n')], { type: 'text/csv;charset=utf-8' }), nombre);
}
function bajar(blob, nombre) { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = nombre; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 4000); toast('Archivo descargado'); }
const corrTxt = (x) => (x.cambios || []).map(c => `Corregido el ${fh(c.at)} por ${c.por} (${c.motivo}): ${c.que.join('; ')}`).join('. ');
function csvTomas(cs) {
  bajarCSV(`temperatura-tinas-${hoy()}.csv`, [['Fecha', 'Hora', 'Tina', 'Base', 'Lote', 'Temperatura °C', 'Fuera de límite', 'Registró', 'Responsable informado', 'Acción / observación', 'Verificó', 'Acción correctiva', 'Llenado', 'Vaciado', 'Horas en la tina', 'Correcciones'],
    ...cs.slice().reverse().flatMap(c => c.tomas.map(t => [dma(t.t), hm(t.t), c.tina, c.base, c.lote, String(t.temp).replace('.', ','), t.fuera ? 'Sí' : 'No', t.registro, t.resp, t.acc, t.verif ? t.verif.por : 'Pendiente', t.verif?.acc, fh(c.inicio), c.fin ? fh(c.fin) : 'En maduración', c.fin ? ((c.fin - c.inicio) / H).toFixed(1).replace('.', ',') : '', [corrTxt(t), corrTxt(c)].filter(Boolean).join(' | ')]))]);
}
function csvLimp(ls) { bajarCSV(`limpieza-tinas-${hoy()}.csv`, [['Fecha', 'Hora', 'Tina', 'Resultado', 'Detalle del desvío', 'Registró', 'Verificó', 'Acción correctiva', 'Correcciones'], ...ls.slice().reverse().map(l => [dma(l.t), hm(l.t), l.tina, l.anulada ? 'Anulada' : l.ok ? 'OK' : 'Desvío', l.obs, l.registro, l.anulada ? '' : l.verif ? l.verif.por : 'Pendiente', l.verif?.acc, corrTxt(l)])]); }

// ---------------------------------------------------------------------------
//  INFORME para auditoría (pantalla y PDF salen del mismo armado)
// ---------------------------------------------------------------------------
function filtrosInforme() { return { desde: hoy(), hasta: hoy(), que: 'TL', tinas: [] }; }
function armarInforme(D, F) {
  const ini = deCampo(F.desde + 'T00:00'), fin = deCampo(F.hasta + 'T00:00') + 24 * H, un = F.desde === F.hasta, ahora = Date.now(), sel = (n) => !F.tinas.length || F.tinas.includes(n), en = (t) => t >= ini && t < fin;
  const f1 = un ? [] : ['Fecha'], f0 = (t) => un ? [] : [dma(t)], ver = (x) => x.verif ? `${x.verif.por}, ${dm(x.verif.at)} ${hm(x.verif.at)}` : 'Pendiente', secs = [], cifras = []; let n = 0, pend = 0;
  if (F.que.includes('T')) {
    // una carga sin tomas en el período se informa solo si, mientras estuvo en la tina, pasó algún horario de control
    const g = D.cargas.filter(c => sel(c.tina)).map(c => ({ c, ts: c.tomas.filter(t => en(t.t)) })).filter(({ c, ts }) => ts.length || proxima(Math.max(ini, c.inicio)) + LIM.tolerancia * MIN <= Math.min(fin, c.fin || ahora)).sort((a, b) => a.c.tina.localeCompare(b.c.tina) || a.c.inicio - b.c.inicio);
    const ts = g.flatMap(x => x.ts), mal = ts.filter(t => t.fuera).length, largas = g.filter(x => estado(x.c, ahora).larga).length;
    g.forEach(({ c, ts }) => { const e = estado(c, ahora); secs.push({ titulo: `Tina ${c.tina}: ${c.base}, lote ${c.lote}`, mal: e.larga, cols: [...f1, 'Hora', 'Temperatura', 'Resultado', 'Registró', 'Verificación de Calidad', 'Desvío y acción correctiva'], vacio: 'Sin tomas de temperatura en este período.',
      sub: `Cargada el ${fh(c.inicio)} por ${c.registro}. ${c.fin ? `Vaciada el ${fh(c.fin)} por ${c.fin_por}` : 'En maduración'}. ${dur(e.lleva)} en la tina${e.larga ? ', supera las 24 horas' : ''}${c.fin_resp ? `. Informado a ${c.fin_resp}` : ''}${c.cambios.length ? '. ' + corrTxt(c) : ''}.`,
      filas: ts.map(t => ({ mal: t.fuera, c: [...f0(t.t), hm(t.t), fT(t.temp), t.fuera ? 'Fuera de límite' : 'OK', t.registro, ver(t), [infoFuera(t), t.fuera && t.verif?.acc && 'Acción correctiva: ' + t.verif.acc, corrTxt(t)].filter(Boolean).join('. ')] })) }); });
    if (!g.length) secs.push({ titulo: 'Temperaturas', cols: [], filas: [], vacio: 'Sin tinas en maduración en este período.' });
    n += g.length; pend += ts.filter(t => !t.verif).length; cifras.push([ts.length, 'Tomas'], [new Set(g.map(x => x.c.tina)).size, 'Tinas'], [mal, 'Fuera de límite', mal > 0], [largas, 'Más de 24 horas', largas > 0]);
  }
  if (F.que.includes('L')) {
    const ls = D.limpiezas.filter(l => en(l.t) && sel(l.tina)).sort((a, b) => a.t - b.t), va = ls.filter(l => !l.anulada), mal = va.filter(l => !l.ok).length;   // las anuladas se listan, pero no se cuentan
    secs.push({ titulo: `Limpieza de tinas (${REG_LIMPIEZA})`, cols: [...f1, 'Hora', 'Tina', 'Resultado', 'Registró', 'Verificación de Calidad', 'Desvío y acción correctiva'], vacio: 'Sin limpiezas registradas en este período.', filas: ls.map(l => ({ mal: !l.ok && !l.anulada, c: [...f0(l.t), hm(l.t), l.tina, l.anulada ? 'Anulada' : l.ok ? 'OK' : 'Desvío', l.registro, l.anulada ? '-' : ver(l), [detLimp(l), corrTxt(l)].filter(Boolean).join('. ')] })) });
    n += ls.length; pend += va.filter(l => !l.verif).length; cifras.push([va.length, 'Limpiezas'], [mal, 'Con desvío', mal > 0]);
  }
  cifras.push([pend, 'Sin verificar']);
  return { n, secs, cifras, emitido: fh(ahora), titulo: { T: 'Informe de temperatura de tinas', L: 'Informe de limpieza de tinas', TL: 'Informe de temperatura y limpieza de tinas' }[F.que], doc: 'Planta Helados' + (F.que.includes('T') ? ` · Límites ${LIM.min} °C a ${LIM.max} °C · Máximo ${LIM.horas} horas en la tina` : ''),
    datos: [['Período', un ? dma(ini) : `${dma(ini)} al ${dma(fin - H)}`], ['Tinas', F.tinas.length ? F.tinas.slice().sort().join(', ') : 'Todas'], ['Emitido', `${fh(ahora)} por ${S.user.nombre}`]], archivo: `informe-tinas-${F.desde}${un ? '' : '-a-' + F.hasta}.pdf` };
}
async function vistaInforme(el, sigue) {
  const F = S.fi || (S.fi = filtrosInforme()), D = S.cola.reduce(aplicar, JSON.parse(JSON.stringify(await api(urlReg(F))))); if (!sigue()) return;
  const I = armarInforme(D, F), PER = [['Hoy', hoy(), hoy()], ['Ayer', diaAR(-1), diaAR(-1)], ['Últimos 7 días', diaAR(-6), hoy()], ['Este mes', hoy().slice(0, 8) + '01', hoy()]]; let quedan = 400;
  el.innerHTML = `<div class="encabezado"><div><h1>Informe para auditoría</h1><p>Elegí el período y, si querés, algunas tinas. Se baja en PDF, listo para presentar.</p></div><div class="acciones"><button class="btn btn-acento btn-grande" id="i-pdf" ${I.n ? '' : 'disabled'}>${ICO.download}Bajar PDF</button></div></div>
    <div class="panel panel-pad t-inf-f"><div class="seg">${PER.map(([t, d, h], i) => `<button type="button" data-per="${i}" class="${F.desde === d && F.hasta === h ? 'on' : ''}">${t}</button>`).join('')}</div>
      <div class="t-fechas"><div class="campo"><label for="i-d">Desde</label><input type="date" id="i-d" value="${F.desde}"></div><div class="campo"><label for="i-h">Hasta</label><input type="date" id="i-h" value="${F.hasta}"></div></div>
      <div class="seg">${[['TL', 'Todo'], ['T', 'Temperaturas'], ['L', 'Limpieza']].map(([k, t]) => `<button type="button" data-que="${k}" class="${F.que === k ? 'on' : ''}">${t}</button>`).join('')}</div>
      <div class="t-botones chicos" role="group" aria-label="Tinas del informe">${ORDEN.slice().sort().map(n => `<button type="button" data-tina="${n}" class="${F.tinas.includes(n) ? 'on' : ''}" aria-pressed="${F.tinas.includes(n)}">${n}</button>`).join('')}</div></div>
    <article class="panel t-hoja"><header><h2>${esc(I.titulo)}</h2><p>${esc(I.doc)}</p></header><dl>${I.datos.map(([a, b]) => `<div><dt>${a}</dt><dd>${esc(b)}</dd></div>`).join('')}</dl><div class="t-cifras">${I.cifras.map(([v, t, m]) => `<div class="${m ? 'mal' : ''}"><b>${v}</b>${t}</div>`).join('')}</div>
      ${I.secs.map(s => { if (quedan <= 0) return ''; const fs = s.filas.slice(0, quedan); quedan -= fs.length + 1; return `<section><h3>${esc(s.titulo)}</h3>${s.sub ? `<p class="${s.mal ? 't-mal' : ''}">${esc(s.sub)}</p>` : ''}${fs.length ? `<div class="tabla-wrap"><table><thead><tr>${s.cols.map(c => `<th>${c}</th>`).join('')}</tr></thead><tbody>${fs.map(r => `<tr>${r.c.map((v, i) => `<td class="${['Fecha', 'Hora', 'Temperatura'].includes(s.cols[i]) ? 't-nw' : ''}">${v === 'Anulada' ? '<span class="tag">Anulada</span>' : s.cols[i] === 'Resultado' ? mark(!r.mal, 'OK', v) : v === 'Pendiente' ? '<span class="t-et avi">Pendiente</span>' : s.cols[i] === 'Temperatura' ? `<b class="${r.mal ? 't-mal' : ''}">${v}</b>` : esc(v) || '—'}</td>`).join('')}</tr>`).join('')}</tbody></table></div>` : `<p class="t-nota">${s.vacio}</p>`}</section>`; }).join('')}${quedan <= 0 ? '<p class="t-nota">En pantalla se ve una parte. El PDF trae todos los registros del período.</p>' : ''}${D.hay_mas ? '<p class="t-mal">El período tiene demasiados registros: acortá las fechas para que entren todos.</p>' : ''}</article>`;
  const fechas = (d, h) => { if (d > h) return toast('La fecha “Desde” es posterior a “Hasta”', true); F.desde = d; F.hasta = h; router(); };
  $$('[data-per]', el).forEach(b => b.onclick = () => fechas(PER[b.dataset.per][1], PER[b.dataset.per][2]));
  ['#i-d', '#i-h'].forEach(s => $(s).onchange = () => { if ($('#i-d').value && $('#i-h').value) fechas($('#i-d').value, $('#i-h').value); });
  $$('[data-que]', el).forEach(b => b.onclick = () => { F.que = b.dataset.que; router(); });
  $$('[data-tina]', el).forEach(b => b.onclick = () => { const n = b.dataset.tina; F.tinas = F.tinas.includes(n) ? F.tinas.filter(x => x !== n) : [...F.tinas, n]; router(); });
  $('#i-pdf').onclick = async () => { toast('Armando el PDF…'); try { bajar(await pdfInforme(I), I.archivo); } catch (e) { console.error(e); toast('No se pudo armar el PDF. Revisá la conexión y probá de nuevo.', true); } };
}
const guion = (src) => new Promise((ok, mal) => { const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = () => { s.remove(); mal(new Error('No se pudo cargar ' + src)); }; document.head.append(s); });
async function pdfInforme(I) {
  if (!window.jspdf) await guion('lib/jspdf.umd.min.js');
  if (!window.jspdf.jsPDF.API.autoTable) await guion('lib/jspdf.plugin.autotable.min.js');
  const logo = await new Promise(ok => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => ok(null); i.src = 'logo-blanco.png'; });
  const p = new window.jspdf.jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4', compress: true }), W = 297, M = 14, TINTA = [21, 20, 15], GRIS = [108, 106, 98], ROJO = [180, 35, 24];
  const t = (s) => String(s ?? '').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/…/g, '...').replace(/[^\n\x20-\x7e\xa0-\xff]/g, '?'), f = (e, z, c) => p.setFont('helvetica', e).setFontSize(z).setTextColor(...[].concat(c));
  p.setFillColor(...TINTA).rect(0, 0, W, 30, 'F'); if (logo) p.addImage(logo, 'PNG', M, 5.5, 44, 19);
  f('bold', 18, [255, 255, 255]).text(t(I.titulo), W - M, 14, { align: 'right' }); f('normal', 10, [255, 255, 255]).text(t(I.doc), W - M, 21, { align: 'right' });
  let y = 39;
  I.datos.forEach(([a, b]) => { f('normal', 10, GRIS).text(a, M, y); f('normal', 10, TINTA); const l = p.splitTextToSize(t(b), W - 2 * M - 24); p.text(l, M + 24, y); y += l.length * 4.6 + .8; });
  y += 2; p.setDrawColor(...TINTA).setLineWidth(.4).line(M, y, W - M, y);
  const an = (W - 2 * M) / I.cifras.length; I.cifras.forEach(([v, n, m], i) => { f('bold', 18, m ? ROJO : TINTA).text(String(v), M + an * i, y + 9); f('normal', 9, GRIS).text(n, M + an * i, y + 14); });
  y += 18; p.line(M, y, W - M, y); y += 9;
  const col = { Fecha: 22, Hora: 14, Tina: 14, Temperatura: 25, Resultado: 30, 'Registró': 42, 'Verificación de Calidad': 56 };
  I.secs.forEach(s => {
    if (y > 168 || (s.filas.length <= 14 && y + (s.sub ? 16 : 11) + s.filas.length * 8 > 187)) { p.addPage(); y = 18; }
    f('bold', 13, TINTA).text(t(s.titulo), M, y);
    if (s.sub) { y += 5; f('normal', 9, s.mal ? ROJO : GRIS); const l = p.splitTextToSize(t(s.sub), W - 2 * M); p.text(l, M, y); y += (l.length - 1) * 4; }
    if (!s.filas.length) { f('normal', 10, GRIS).text(t(s.vacio), M, y + 6); y += 16; return; }
    const cs = {}; s.cols.forEach((c, i) => { if (col[c]) cs[i] = { cellWidth: col[c] }; }); const ir = s.cols.indexOf('Resultado'), it = s.cols.indexOf('Temperatura'), iv = s.cols.indexOf('Verificación de Calidad');
    p.autoTable({ startY: y + 3, margin: { left: M, right: M, top: 16, bottom: 16 }, head: [s.cols.map(t)], body: s.filas.map(r => r.c.map(t)), theme: 'grid', rowPageBreak: 'avoid', styles: { font: 'helvetica', fontSize: 9, textColor: TINTA, lineColor: [225, 222, 214], lineWidth: .2, cellPadding: 1.8, overflow: 'linebreak' }, headStyles: { fillColor: TINTA, textColor: 255, fontStyle: 'bold' }, columnStyles: cs,
      didParseCell: (c) => { if (c.section !== 'body') return; const r = s.filas[c.row.index], k = c.column.index; if (r.mal) c.cell.styles.fillColor = [251, 232, 230]; if (k === ir || k === it) { c.cell.styles.fontStyle = 'bold'; if (r.mal) c.cell.styles.textColor = ROJO; } if (k === iv && r.c[iv] === 'Pendiente') { c.cell.styles.fontStyle = 'bold'; c.cell.styles.textColor = [163, 90, 7]; } } });
    y = p.lastAutoTable.finalY + 12;
  });
  const n = p.getNumberOfPages(); for (let i = 1; i <= n; i++) { p.setPage(i); f('normal', 8, GRIS).text(t(`${I.titulo} · Emitido ${I.emitido}`), M, 203); p.text(`Página ${i} de ${n}`, W - M, 203, { align: 'right' }); }
  return p.output('blob');
}

// ---------------------------------------------------------------------------
//  CONFIGURACIÓN → Salud (solo administradores)
// ---------------------------------------------------------------------------
async function vistaConfig(el, sigue) {
  const s = await api('/api/salud'); if (!sigue()) return;
  const reg = (n, u, uno, mas, nada) => ({ ok: true, t: plu(n, uno, mas), det: u ? `Última: ${fh(u)}.` : nada });
  el.innerHTML = `<div class="encabezado"><div><h1>Configuración</h1><p>Estado de la app. Las personas y sus permisos se manejan desde el portal.</p></div></div><div class="panel"><div class="tabs"><button class="activo">Salud</button></div><div class="panel-pad">${saludHtml([
    { titulo: 'Conexiones', filas: [{ ok: true, t: 'Base de datos', det: `Funciona bien (versión ${cfgEsc(s.version)}).` }, { ok: !S.cola.length, txtNo: 'Pendiente', t: S.cola.length ? plu(S.cola.length, 'registro por enviar', 'registros por enviar') : 'Todo enviado', det: S.cola.length ? 'Se envían solos al volver la conexión.' : 'Este dispositivo no tiene nada pendiente.' }] },
    { titulo: 'Datos', filas: [reg(s.tomas, s.ultima_toma, 'toma de temperatura', 'tomas de temperatura', 'Todavía no se cargó ninguna.'), reg(s.limpiezas, s.ultima_limpieza, 'limpieza', 'limpiezas', 'Todavía no se cargó ninguna.'), { ok: true, t: plu(s.personas.length, 'persona entró', 'personas entraron'), det: cfgEsc(s.personas.map(p => p.nombre).join(', ')) }] }])}</div></div>`;
}

// ---------------------------------------------------------------------------
//  Guía de uso y Mi cuenta (igual que en el resto de las Herramientas)
// ---------------------------------------------------------------------------
async function vistaGuia(el) {
  el.innerHTML = `<div class="encabezado"><div><h1>Guía de uso</h1><p>El control de las tinas de maduración, de la carga al informe.</p></div></div>
    <div class="dos"><div class="panel panel-pad guia-txt"><h2 style="margin-bottom:10px">En la planta</h2>
      <p><b>1. Cargar la tina.</b> Llenarla por completo, dejar reposar unos minutos y tomar la primera temperatura. Se anotan la base y el lote.</p>
      <p><b>2. Tomar la temperatura</b> en los horarios fijos: ${LIM.horarios.join(', ').replace(/, (\d+)$/, ' y $1')} h. La tarjeta de cada tina dice cuándo toca y avisa si se pasó la hora.</p>
      <p><b>3. Fuera de límite.</b> El rango es de ${LIM.min} °C a ${LIM.max} °C. Si se supera, se informa al responsable de turno y se anota a quién.</p>
      <p><b>4. Vaciar.</b> La permanencia máxima es de ${LIM.horas} horas.</p>
      <p><b>5. Limpiar.</b> Al vaciarse, la tina queda “Sin limpiar” hasta que se registra la limpieza.</p>
      <p><b>Sin señal</b> se puede seguir cargando: los registros quedan en el dispositivo y se envían solos.</p></div>
    <div class="panel panel-pad guia-txt"><h2 style="margin-bottom:10px">Calidad</h2>
      <p><b>Verificar.</b> Calidad revisa las tomas y las limpiezas. Si hubo un desvío, anota la acción correctiva.</p>
      <p><b>Corregir.</b> Lo hace Calidad. Queda guardado qué cambió, quién y por qué, y el registro vuelve a verificación.</p>
      <p><b>Vaciado por error.</b> Si se marcó vacía una tina que seguía llena, Calidad toca “Deshacer vaciado” en la tarjeta de esa tina: vuelve a maduración con todas sus tomas. Se puede mientras no se la haya limpiado ni vuelto a cargar.</p>
      <p><b>Limpieza por error.</b> En Limpieza, Calidad toca “Corregir” y cambia la tina, la hora o el resultado. Si no se hizo, elige “No se hizo” y queda anulada.</p>
      <p><b>Historial.</b> Todas las cargas y limpiezas, con búsqueda y descarga a Excel.</p>
      <p><b>Informe.</b> Arma el PDF para una auditoría, por fechas y por tina.</p>
      <p><b>Quién hizo cada cosa</b> sale del usuario con el que se ingresó: no hace falta escribir el nombre.</p></div></div>`;
}
// ---------------------------------------------------------------------------
//  Calendario propio para los campos de fecha (el del navegador no respeta la letra ni los colores del sistema).
//  En la compu reemplaza al nativo; en el celular se deja el del teléfono, que es más cómodo.
// ---------------------------------------------------------------------------
const CAL_MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
function cerrarCalendario() { $('#cal-pop')?.remove(); document.removeEventListener('mousedown', calFuera, true); window.removeEventListener('scroll', cerrarCalendario, true); window.removeEventListener('resize', cerrarCalendario); }
function calFuera(e) { if (!e.target.closest('#cal-pop') && !e.target.closest('input[type="date"]')) cerrarCalendario(); }
function abrirCalendario(inp) {
  cerrarCalendario();
  const hoy = new Date().toLocaleDateString('sv-SE');
  const sel = /^\d{4}-\d{2}-\d{2}$/.test(inp.value) ? inp.value : '';
  let ver = new Date((sel || hoy).slice(0, 7) + '-01T12:00:00');
  const pop = document.createElement('div');
  pop.id = 'cal-pop'; pop.className = 'cal-pop'; pop.setAttribute('role', 'dialog'); pop.setAttribute('aria-label', 'Elegir fecha');
  document.body.appendChild(pop);
  const fuera = (iso) => (inp.min && iso < inp.min) || (inp.max && iso > inp.max);
  const elegir = (iso) => { inp.value = iso; inp.dispatchEvent(new Event('input', { bubbles: true })); inp.dispatchEvent(new Event('change', { bubbles: true })); cerrarCalendario(); inp.focus(); };
  const pintar = () => {
    const y = ver.getFullYear(), m = ver.getMonth();
    const ini = new Date(y, m, 1, 12), corr = (ini.getDay() + 6) % 7;   // la semana empieza el lunes
    const dias = [];
    for (let i = 0; i < 42; i++) { const d = new Date(y, m, 1 - corr + i, 12); dias.push(d); }
    pop.innerHTML = `<div class="cal-cab"><button type="button" class="cal-nav" data-n="-1" aria-label="Mes anterior">‹</button><b>${CAL_MESES[m]} ${y}</b><button type="button" class="cal-nav" data-n="1" aria-label="Mes siguiente">›</button></div>
      <div class="cal-sem">${['lu', 'ma', 'mi', 'ju', 'vi', 'sá', 'do'].map(d => `<span>${d}</span>`).join('')}</div>
      <div class="cal-dias">${dias.map(d => { const iso = d.toLocaleDateString('sv-SE'); return `<button type="button" data-d="${iso}" class="${d.getMonth() !== m ? 'otro' : ''} ${iso === hoy ? 'hoy' : ''} ${iso === sel ? 'sel' : ''}" ${fuera(iso) ? 'disabled' : ''}>${d.getDate()}</button>`; }).join('')}</div>
      <div class="cal-pie"><button type="button" class="btn-link" data-hoy ${fuera(hoy) ? 'disabled' : ''}>Hoy</button>${inp.required ? '' : '<button type="button" class="btn-link muted" data-borrar>Borrar</button>'}</div>`;
    $$('.cal-nav', pop).forEach(b => b.onclick = () => { ver = new Date(ver.getFullYear(), ver.getMonth() + Number(b.dataset.n), 1, 12); pintar(); });
    $$('[data-d]', pop).forEach(b => b.onclick = () => elegir(b.dataset.d));
    const bh = $('[data-hoy]', pop); if (bh) bh.onclick = () => elegir(hoy);
    const bb = $('[data-borrar]', pop); if (bb) bb.onclick = () => elegir('');
  };
  pintar();
  const r = inp.getBoundingClientRect(), alto = pop.offsetHeight, ancho = pop.offsetWidth;
  const arriba = r.bottom + alto + 8 > window.innerHeight && r.top - alto - 8 > 0;
  pop.style.top = `${arriba ? r.top - alto - 6 : r.bottom + 6}px`;
  pop.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - ancho - 8))}px`;
  setTimeout(() => { document.addEventListener('mousedown', calFuera, true); window.addEventListener('scroll', cerrarCalendario, true); window.addEventListener('resize', cerrarCalendario); }, 0);
}
const CAL_PROPIO = window.matchMedia?.('(pointer: fine)').matches;
document.addEventListener('click', (e) => {
  if (!CAL_PROPIO) return;
  const inp = e.target.closest?.('input[type="date"]');
  if (!inp || inp.disabled || inp.readOnly) return;
  e.preventDefault();
  if ($('#cal-pop')) cerrarCalendario(); else abrirCalendario(inp);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && $('#cal-pop')) { cerrarCalendario(); return; }
  if (CAL_PROPIO && e.target.matches?.('input[type="date"]') && (e.key === 'F4' || (e.altKey && e.key === 'ArrowDown'))) { e.preventDefault(); abrirCalendario(e.target); }
}, true);

// ---- App instalable (celular) ----
const esStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const esIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); S.instalar = e; $$('[data-instalar]').forEach(x => pintarInstalar(x)); });
window.addEventListener('appinstalled', () => { S.instalar = null; toast('Listo: la app quedó en tu pantalla de inicio'); });
function pintarInstalar(el) {
  if (esStandalone()) { el.innerHTML = `<p class="muted">${ICO.check} Ya la estás usando como app instalada.</p>`; return; }
  if (S.instalar) {
    el.innerHTML = `<p class="muted">Queda con el logo de Lucciano's en tu pantalla de inicio y abre directo, sin el navegador.</p><button class="btn btn-acento" data-btn-instalar>${ICO.phone}Instalar la app</button>`;
    $('[data-btn-instalar]', el).onclick = async () => { const p = S.instalar; S.instalar = null; p.prompt(); await p.userChoice.catch(() => null); pintarInstalar(el); };
    return;
  }
  el.innerHTML = esIOS()
    ? `<p class="muted">En el iPhone, abrí la app en <b>Safari</b>, tocá el botón <b>Compartir</b> (el cuadrado con la flecha para arriba) y elegí <b>“Agregar a inicio”</b>.</p>`
    : `<p class="muted">Abrí la app en <b>Chrome</b> desde el celular, tocá el menú <b>⋮</b> y elegí <b>“Instalar app”</b> o <b>“Agregar a la pantalla principal”</b>.</p>`;
}
async function vistaMiCuenta(el) {
  const u = S.user || {};
  el.innerHTML = `<div class="encabezado"><div><h1>Mi cuenta</h1><p>${u.nombre && !String(u.nombre).includes('@') ? esc(u.nombre) + ' · ' : ''}${esc(u.email || '')} · ${esc(nombreRol())}</p></div></div>
    <div class="panel panel-pad" style="max-width:560px;margin-bottom:16px"><h2 style="margin-bottom:8px">Instalar en el celular</h2><div data-instalar></div></div>
    <div class="panel panel-pad" style="max-width:560px"><h2 style="margin-bottom:12px">Usuario y contraseña</h2>
      <p class="muted">Usás el mismo usuario en todas las herramientas de Lucciano's. La contraseña y los permisos se manejan desde el portal.</p>
      <a class="btn btn-negro" href="${PORTAL}" style="text-decoration:none">Ir al portal</a></div>`;
  $$('[data-instalar]', el).forEach(x => pintarInstalar(x));
}

// ===========================================================================
//  Configuración → Salud — BLOQUE COMÚN (igual en todas las apps; copiado de Asientos)
// ===========================================================================
function cfgEstilos() {
  if (document.getElementById('cfg-comun')) return;
  document.head.insertAdjacentHTML('beforeend', `<style id="cfg-comun">
  .cfg { --c-line: var(--line, #e5e3de); --c-mut: var(--muted, var(--mute, var(--ink-soft, #6c6a62))); --c-txt: var(--text, var(--ink, #1c1b16));
    --c-ok: var(--pos, #1f7a45); --c-okbg: var(--pos-bg, #e6f2ea); --c-neg: var(--neg, #b42318);
    --c-warn: var(--warn, #a15c07); --c-warnbg: var(--warn-bg, #fdf1dc); --c-s2: var(--surface-2, var(--paper-2, #f0efeb)); --c-s: var(--surface, var(--white, #fff));
    color: var(--c-txt); }
  .cfg-t { font-size: 11.5px; font-weight: 700; letter-spacing: .6px; text-transform: uppercase; color: var(--c-mut); margin: 22px 0 6px; }
  .cfg-t:first-child { margin-top: 2px; }
  .cfg-f { display: grid; grid-template-columns: 88px minmax(0, 1fr) auto; gap: 14px; align-items: center; padding: 11px 4px; border-top: 1px solid var(--c-line); }
  .cfg-f:first-of-type { border-top: 0; }
  .cfg-f b { font-weight: 600; }
  .cfg-d { font-size: 12.5px; color: var(--c-mut); margin-top: 1px; }
  .cfg-e { font-size: 12.5px; color: var(--c-neg); margin-top: 3px; }
  .cfg-a { display: flex; gap: 6px; justify-content: flex-end; flex-wrap: wrap; }
  .cfg-b { display: inline-flex; align-items: center; gap: 5px; padding: 2px 9px; border-radius: 999px; font-size: 12px; font-weight: 600; justify-self: start; white-space: nowrap; }
  .cfg-b::before { content: ''; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
  .cfg-b.ok { color: var(--c-ok); background: var(--c-okbg); }
  .cfg-b.no { color: var(--c-warn); background: var(--c-warnbg); }
  .cfg-pie { font-size: 12px; color: var(--c-mut); margin-top: 14px; }
  .cfg-k { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 10px; }
  .cfg-k > div { border: 1px solid var(--c-line); border-radius: 12px; padding: 12px 14px; background: var(--c-s); }
  .cfg-k small { display: block; font-size: 11px; font-weight: 700; letter-spacing: .5px; text-transform: uppercase; color: var(--c-mut); }
  .cfg-k strong { display: block; font-size: 22px; font-weight: 700; margin: 4px 0 2px; font-variant-numeric: tabular-nums; }
  .cfg-k span { font-size: 12px; color: var(--c-mut); }
  .cfg-tw { overflow-x: auto; border: 1px solid var(--c-line); border-radius: 12px; }
  .cfg-tb { width: 100%; border-collapse: collapse; font-size: 13px; }
  .cfg-tb th { text-align: left; font-size: 11px; font-weight: 700; letter-spacing: .4px; text-transform: uppercase; color: var(--c-mut); background: var(--c-s2); padding: 8px 10px; white-space: nowrap; }
  .cfg-tb td { padding: 9px 10px; border-top: 1px solid var(--c-line); vertical-align: top; }
  .cfg-tb .n { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .cfg-tb tr.esta td { background: color-mix(in srgb, var(--c-okbg) 55%, transparent); }
  .cfg-tb tr.tot td { font-weight: 700; }
  .cfg-tb small { display: block; color: var(--c-mut); font-size: 11.5px; }
  .cfg-mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; }
  .cfg-tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--line, #e5e3de); margin: 0 0 16px; }
  .cfg-tabs button { border: 0; background: none; padding: 9px 12px; font: inherit; font-weight: 600; font-size: 14px; color: var(--muted, var(--ink-soft, #6c6a62)); cursor: pointer; border-bottom: 2px solid transparent; margin-bottom: -1px; }
  .cfg-tabs button.on { color: var(--text, var(--ink, #1c1b16)); border-bottom-color: var(--accent, #4f7a28); }
  @media (max-width: 640px) { .cfg-f { grid-template-columns: 80px minmax(0, 1fr); } .cfg-a { grid-column: 2; justify-content: flex-start; } }
  </style>`);
}
const cfgEsc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Salud: bloques cortos, una línea por conexión o dato. det/err pueden traer HTML armado por la app (ya escapado).
function saludHtml(bloques, pie = '') {
  cfgEstilos();
  return `<div class="cfg">${bloques.filter(b => b && b.filas.some(Boolean)).map(b => `<div class="cfg-t">${cfgEsc(b.titulo)}</div>
    ${b.filas.filter(Boolean).map(f => `<div class="cfg-f"><span class="cfg-b ${f.ok ? 'ok' : 'no'}">${f.ok ? 'OK' : (f.txtNo || 'Falta')}</span>
      <div><b>${cfgEsc(f.t)}</b>${f.det ? `<div class="cfg-d">${f.det}</div>` : ''}${f.err ? `<div class="cfg-e">${f.err}</div>` : ''}</div><div class="cfg-a">${f.accion || ''}</div></div>`).join('')}`).join('')}
    ${pie ? `<div class="cfg-pie">${pie}</div>` : ''}</div>`;
}

if ('serviceWorker' in navigator) window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => null));

/* Marco común de Herramientas: botón negro "‹ Herramientas" arriba de la barra lateral y la ruta
   "Herramientas / Temperatura de tinas / …" en la barra de arriba. No aparece para quien usa una sola app (operativos). */
(function marcoHerramientas() {
  try { if (localStorage.getItem('herr_portal') === '0') return; } catch (e) { /* sin storage */ }
  document.head.insertAdjacentHTML('beforeend', `<style id="herr-marco">
    .herr-volver { display: flex !important; align-items: center; gap: 9px; margin: 0 0 14px; padding: 10px 12px !important; border-radius: 12px !important; background: #15140f !important; color: #fff !important; text-decoration: none !important; font: 600 14px/1.1 'Instrument Sans', system-ui, sans-serif !important; box-shadow: none !important; }
    .herr-volver:hover { background: #2c2a22 !important; }
    .herr-volver svg { width: 16px !important; height: 16px !important; flex: none; color: #fff !important; }
    .herr-volver b { flex: 1; font-weight: 600; }
    .herr-ruta { display: inline-flex; align-items: center; gap: 8px; font-weight: 500; }
    .herr-ruta a { color: inherit; opacity: .6; text-decoration: none; }
    .herr-ruta a:hover { opacity: 1; text-decoration: underline; }
    .herr-ruta i { font-style: normal; opacity: .45; }
  </style>`);
  const FLECHA = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>';
  const GRILLA = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>';
  const poner = () => {
    document.querySelectorAll('aside.side').forEach(s => {
      if (s.querySelector('.herr-volver')) return;
      const br = s.querySelector(':scope > .brand');
      (br || s).insertAdjacentHTML(br ? 'afterend' : 'afterbegin', `<a class="herr-volver" href="https://herramientas.luccianos.com.ar" title="Volver a Herramientas">${FLECHA}<b>Herramientas</b>${GRILLA}</a>`);
    });
    document.querySelectorAll('header.top .crumbs').forEach(c => {
      if (!c.querySelector('.herr-ruta')) c.insertAdjacentHTML('afterbegin', `<span class="herr-ruta"><a href="https://herramientas.luccianos.com.ar">Herramientas</a><i>/</i><span>Temperatura de tinas</span><i>/</i></span> `);
    });
  };
  new MutationObserver(poner).observe(document.documentElement, { childList: true, subtree: true });
  poner();
})();

/* ---- Aviso de versión nueva (igual en todas las herramientas): si mientras la app está abierta se publica una
   versión nueva, aparece abajo "Hay una versión nueva" con el botón Actualizar. Se revisa cada 3 minutos y al volver a la pestaña (pidiendo index.html con una marca, para saltear la copia guardada de GitHub Pages). ---- */
(function avisoVersionNueva() {
  const APP = 'Temperatura de tinas', MODO = 'v', BUILD = '';   // BUILD = nombre de la versión de esta copia (el mismo que CACHE en sw.js)
  let mostrado = false, base = null;
  // 2026-12-17: se saca la marca "act" de la dirección después de actualizar (queda prolija)
  try { const u = new URL(location.href); if (u.searchParams.has('act')) { u.searchParams.delete('act'); history.replaceState(history.state, '', u.pathname + u.search + u.hash); } } catch (e) { /* nada */ }
  async function hayNueva() {
    if (MODO === 'v') {
      const s = document.querySelector('script[src*="app.js"]');
      const actual = s && (s.getAttribute('src').match(/[?&]v=([^&]+)/) || [])[1];
      if (!actual) return false;
      const html = await (await fetch('index.html?_v=' + Date.now(), { cache: 'no-store' })).text();
      const nueva = (html.match(/app\.js\?v=([^"'&]+)/) || [])[1];
      return !!nueva && nueva !== actual;
    }
    if (MODO === 'sw') {
      const txt = await (await fetch('sw.js?_v=' + Date.now(), { cache: 'no-store' })).text();
      const nombre = (txt.match(/CACHE\s*=\s*["']([^"']+)["']/) || [])[1];
      // si ya se intentó actualizar a esa versión en esta pestaña, no se insiste (evita avisos repetidos)
      let ya = null; try { ya = sessionStorage.getItem('herr_v_intento'); } catch (e) { /* sin storage */ }
      return !!nombre && nombre !== BUILD && nombre !== ya;
    }
    const html = await (await fetch(location.pathname + '?_v=' + Date.now(), { cache: 'no-store' })).text();
    if (base === null) { base = html; return false; }
    return html !== base;
  }
  async function actualizar(b) {
    b.disabled = true; b.textContent = 'Actualizando…';
    if (MODO === 'sw') { try { const t = await (await fetch('sw.js?_v=' + Date.now(), { cache: 'no-store' })).text(); sessionStorage.setItem('herr_v_intento', (t.match(/CACHE\s*=\s*["']([^"']+)["']/) || [])[1] || ''); } catch (e) { /* nada */ } }
    try {
      if (navigator.serviceWorker) for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister();
      if ('caches' in window) for (const k of await caches.keys()) await caches.delete(k);
    } catch (e) { /* igual se recarga */ }
    // 2026-12-17: se recarga con una marca en la dirección para que GitHub Pages no devuelva la copia vieja que guarda hasta 10 min
    try { const u = new URL(location.href); u.searchParams.set('act', Date.now()); location.replace(u.toString()); } catch (e) { location.reload(); }
  }
  function mostrar() {
    if (mostrado) return; mostrado = true;
    document.head.insertAdjacentHTML('beforeend', `<style id="herr-version">
      .herr-version { position: fixed; left: 50%; bottom: calc(18px + env(safe-area-inset-bottom, 0px)); transform: translateX(-50%); z-index: 9999;
        display: flex; align-items: center; gap: 14px; padding: 10px 10px 10px 18px; border-radius: 999px; background: #15140f; color: #fff;
        font: 500 14px/1.2 'Instrument Sans', system-ui, sans-serif; box-shadow: 0 14px 34px rgba(21,20,15,.25); animation: herr-v-in .35s cubic-bezier(.16,1,.3,1); max-width: calc(100vw - 24px); }
      .herr-version b { font-weight: 600; }
      .herr-version button { border: 0; border-radius: 999px; padding: 9px 16px; background: #A8C686; color: #1d2f0d; font: 700 13.5px 'Instrument Sans', system-ui, sans-serif; cursor: pointer; white-space: nowrap; }
      .herr-version button:hover { background: #b9d59a; }
      @keyframes herr-v-in { from { opacity: 0; transform: translate(-50%, 12px); } }
      @media (max-width: 860px) { .herr-version { bottom: calc(86px + env(safe-area-inset-bottom, 0px)); } }
    </style>`);
    const d = document.createElement('div');
    d.className = 'herr-version'; d.setAttribute('role', 'status');
    d.innerHTML = `<span><b>Hay una versión nueva</b> de ${APP}</span><button type="button">Actualizar</button>`;
    d.querySelector('button').onclick = (e) => actualizar(e.currentTarget);
    document.body.appendChild(d);
  }
  // El botón de actualizar de arriba también trae la versión nueva si la hay (nadie tiene que saber Ctrl+F5)
  document.addEventListener('click', (e) => {
    const b = e.target && e.target.closest && e.target.closest('#b-actualizar, #v-refrescar');
    if (b) hayNueva().then(n => { if (n) actualizar(document.createElement('button')); }).catch(() => null);
  }, true);
  const revisar = () => { if (!mostrado && navigator.onLine !== false) hayNueva().then(n => { if (n) mostrar(); }).catch(() => null); };
  setTimeout(revisar, 4000);
  setInterval(revisar, 3 * 60e3);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') revisar(); });
})();

/* ==== Celular (2026-12-09, igual en todas las apps): en el celu cada tabla pasa a tarjetas. Esto le pone a cada
   celda el nombre de su columna (data-l) para que se lea "Columna ... valor". En la compu no cambia nada. ==== */
(function () {
  const celu = window.matchMedia('(max-width: 700px)');
  function etiquetar() {
    if (!celu.matches) return;
    document.querySelectorAll('table:not(.no-tarjeta):not(.tcelu)').forEach(t => {
      if (t.closest('.no-tarjeta, svg')) return;
      if (!t.tBodies.length || !t.offsetWidth) return;
      // Solo las que no entran: una tabla angosta que ya cabe en el celu queda como tabla
      const caja = t.parentElement;
      if (t.offsetWidth <= Math.min(caja ? caja.clientWidth : innerWidth, document.documentElement.clientWidth) + 2) return;
      t.classList.add('tcelu');
    });
    document.querySelectorAll('table.tcelu').forEach(t => {
      const cab = t.tHead && t.tHead.rows.length ? t.tHead.rows[t.tHead.rows.length - 1] : null;
      if (!cab) { t.querySelectorAll('td:not([data-l])').forEach(td => td.setAttribute('data-l', '')); return; }   // sin encabezado: cada celda en su renglón, sin nombre
      const nombres = [];
      for (const th of cab.cells) { const n = (th.textContent || '').replace(/[↑↓↕▲▼]/g, '').trim(); for (let i = 0; i < (th.colSpan || 1); i++) nombres.push(n); }
      for (const tb of [...t.tBodies, ...(t.tFoot ? [t.tFoot] : [])]) for (const tr of tb.rows) {
        let i = 0;
        for (const td of tr.cells) { if (!td.hasAttribute('data-l')) td.setAttribute('data-l', td.colSpan > 1 ? '' : (nombres[i] || '')); i += td.colSpan || 1; }
      }
    });
  }
  let pend = 0;
  const mo = new MutationObserver(() => { if (!pend) pend = requestAnimationFrame(() => { pend = 0; etiquetar(); }); });
  const arrancar = () => { etiquetar(); mo.observe(document.body, { childList: true, subtree: true }); };
  if (document.body) arrancar(); else document.addEventListener('DOMContentLoaded', arrancar);
  celu.addEventListener?.('change', etiquetar);
})();
