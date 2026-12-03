// =====================================================================
// TECbox - Lógica de la app web
// Pantallas: Inicio · Actividad (miembro) · Rutinas (admin) · Perfil
// Roles: invitado (solo ve) < miembro (usa aparatos) < admin (todo)
// =====================================================================
'use strict';

// ---------------------------------------------------------------------
// Configuración
// ---------------------------------------------------------------------
const API = '';                       // vacío = el mismo servidor que sirve esta página
const NOMBRES = { led: 'Luz', foco: 'Foco', ventilador: 'Ventilador' };
const ARTICULOS = { led: 'la luz', foco: 'el foco', ventilador: 'el ventilador' };
const ROLES = { admin: 'Administrador', miembro: 'Miembro', invitado: 'Invitado' };
const QUE_PUEDE = { admin: 'Puedes hacer todo', miembro: 'Puedes usar los aparatos', invitado: 'Solo puedes ver' };
const DIAS = [[1, 'L', 'lunes'], [2, 'M', 'martes'], [3, 'Mi', 'miércoles'], [4, 'J', 'jueves'], [5, 'V', 'viernes'], [6, 'S', 'sábado'], [0, 'D', 'domingo']];
const PENDIENTE_MAX_MS = 60000;       // igual que COMANDO_TTL del backend
const MANUAL_MIN = 5;                 // el firmware respeta una orden manual 5 min
const AVISO_SEG = 30;                 // avisar 30 s antes de apagar por ausencia
const HORA_DIA = 7, HORA_NOCHE = 19;  // tema día entre 7:00 y 18:59
const PERMISO_TAB = { inicio: 0, actividad: 1, rutinas: 2, perfil: 0 };

const ICONO = {
  foco: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18h6M10 22h4"/><path d="M12 2a7 7 0 0 0-4 12.7c.6.5 1 1.2 1 2V17h6v-.3c0-.8.4-1.5 1-2A7 7 0 0 0 12 2z"/></svg>',
  vent: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="1.8"/><path d="M12 10.2C12 6 13 3 15.8 3c1.9 0 2.8 1.9 1.8 3.6-1 1.6-3 2.7-5.6 3.6z"/><path d="M13.8 12c4.2 0 7.2 1 7.2 3.8 0 1.9-1.9 2.8-3.6 1.8-1.6-1-2.7-3-3.6-5.6z"/><path d="M12 13.8c0 4.2-1 7.2-3.8 7.2-1.9 0-2.8-1.9-1.8-3.6 1-1.6 3-2.7 5.6-3.6z"/><path d="M10.2 12C6 12 3 11 3 8.2c0-1.9 1.9-2.8 3.6-1.8 1.6 1 2.7 3 3.6 5.6z"/></svg>',
};

const $ = (sel) => document.querySelector(sel);
const nivel = (rol) => ({ invitado: 0, miembro: 1, admin: 2 }[rol] ?? 0);
const tipoDe = (nombre) => (nombre === 'ventilador' ? 'vent' : 'foco');
const estadoTexto = (nombre, on) => (on ? 'Encendid' : 'Apagad') + (nombre === 'led' ? 'a' : 'o');

// ---------------------------------------------------------------------
// Estado de la app
// ---------------------------------------------------------------------
const app = {
  token: '',
  usuario: { id: null, nombre: 'Invitado', rol: 'invitado' },
  estaciones: [],
  actual: null,
  datos: null,
  config: null,
  desfase: 0,
  sinServidor: false,
  pendientes: {},
  anteriores: {},
  avisoVisible: false,
  escenaClave: '',
  elegido: null,
  tab: 'inicio',
};

const prefs = { tema: 'auto', texto: 1 };
function leerPref(clave) { try { return localStorage.getItem(clave); } catch { return null; } }
function guardarPref(clave, valor) {
  try { if (valor === null) localStorage.removeItem(clave); else localStorage.setItem(clave, String(valor)); } catch { /* nada */ }
}
prefs.tema = leerPref('tecbox_tema') || 'auto';
prefs.texto = Number(leerPref('tecbox_texto')) || 1;
app.token = leerPref('tecbox_token') || '';

async function api(ruta, opciones = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (app.token) headers.Authorization = `Bearer ${app.token}`;
  const r = await fetch(API + ruta, { ...opciones, headers });
  const texto = await r.text();
  let datos = null;
  try { datos = texto ? JSON.parse(texto) : null; } catch { datos = null; }
  if (r.status === 401 && app.token) cambiarUsuario(null, '');   // la sesión expiró
  if (!r.ok) {
    const err = new Error((datos && datos.error) || `Error ${r.status}`);
    err.status = r.status;
    throw err;
  }
  return datos;
}

const ahoraServidor = () => Date.now() - app.desfase;
const vibrar = (patron) => { try { if (navigator.vibrate) navigator.vibrate(patron); } catch { /* nada */ } };
const anunciar = (texto) => { $('#anuncio').textContent = ''; setTimeout(() => { $('#anuncio').textContent = texto; }, 50); };
const mayuscula = (t) => t.charAt(0).toUpperCase() + t.slice(1);
const horaLocal = (iso) => new Date(iso).toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit', hour12: false });
const inicial = (nombre) => (nombre || '?').trim().charAt(0).toUpperCase();

function hace(segundos) {
  if (segundos < 5) return 'justo ahora';
  if (segundos < 60) return `hace ${Math.round(segundos)} s`;
  const min = Math.floor(segundos / 60);
  if (min < 60) return `hace ${min} min`;
  return `hace ${Math.floor(min / 60)} h`;
}
function energia(kwh) {
  const wh = kwh * 1000;
  if (wh < 10) return `${wh.toFixed(2)} Wh`;
  if (wh < 1000) return `${wh.toFixed(1)} Wh`;
  return `${kwh.toFixed(3)} kWh`;
}
function mensaje(sel, texto, error = false, segundos = 0) {
  const el = $(sel);
  el.textContent = texto;
  el.className = 'mensaje' + (error ? ' error' : '');
  if (segundos) setTimeout(() => { if (el.textContent === texto) el.textContent = ''; }, segundos * 1000);
}

// ---------------------------------------------------------------------
// Frases: quién o qué cambió un aparato y por qué
// ---------------------------------------------------------------------
function frase(e) {   // completa, para lectores de pantalla
  const objeto = ARTICULOS[e.actuador] || e.actuador;
  const m = (e.motivo || '').toLowerCase();
  if (m.includes('automático')) return `${mayuscula(objeto)} volvió a modo automático.`;
  const verbo = e.accion === 'OFF' ? 'apagó' : 'encendió';
  if (m.startsWith('rutina:')) return `La rutina «${e.motivo.slice(7).trim()}» ${verbo} ${objeto}.`;
  if (m.includes('sin conexión')) return `${mayuscula(objeto)} se marcó apagado porque la caja perdió la conexión.`;
  const persona = e.usuario || (e.origen === 'AUTO' ? 'El sistema' : 'Alguien');
  return `${persona} ${verbo} ${objeto}. ${razonCorta(e)}.`;
}

function razonCorta(e) {   // corta, para la pantalla
  const m = (e.motivo || '').toLowerCase();
  if (!e.origen) return 'Sin usar todavía';
  if (m.startsWith('rutina:')) return `Rutina «${e.motivo.slice(7).trim()}»`;
  if (m.includes('apagar toda')) return 'Apagar casa';
  if (m.includes('alexa')) return 'Con Alexa';
  if (m.includes('botón') || m.includes('boton')) return 'Botón de pared';
  if (m.includes('app')) return e.usuario ? `${e.usuario}, desde la app` : 'Desde la app';
  if (m.startsWith('poca luz')) return 'Automático: está oscuro';
  if (m.startsWith('temp>')) return 'Automático: hace calor';
  if (m.startsWith('sin movimiento')) return 'Automático: no había nadie';
  if (m.startsWith('temperatura normal')) return 'Automático: ya refrescó';
  if (m.includes('sin conexión')) return 'Sin conexión';
  if (m.includes('automático')) return 'Automático';
  return e.origen === 'AUTO' ? 'Automático' : 'Manual';
}

function minutosManualRestantes(a) {
  if (a.origen !== 'MANUAL' || !a.ultimo_cambio) return 0;
  const pasados = (ahoraServidor() - Date.parse(a.ultimo_cambio)) / 60000;
  return Math.max(0, Math.ceil(MANUAL_MIN - pasados));
}

// ---------------------------------------------------------------------
// Pantallas (barra inferior)
// ---------------------------------------------------------------------
function mostrarTab(tab) {
  if (!(tab in PERMISO_TAB) || nivel(app.usuario.rol) < PERMISO_TAB[tab]) tab = 'inicio';
  app.tab = tab;
  const ids = { inicio: '#pInicio', actividad: '#pActividad', rutinas: '#pRutinas', perfil: '#pPerfil' };
  for (const [nombre, sel] of Object.entries(ids)) $(sel).hidden = nombre !== tab;
  document.querySelectorAll('.barra-inferior a').forEach((a) => {
    if (a.dataset.tab === tab) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  if (location.hash !== `#${tab}`) history.replaceState(null, '', `#${tab}`);
  window.scrollTo(0, 0);
  if (tab === 'actividad') { cargarEnergia(); cargarHistorial(); cargarBitacora(); }
  if (tab === 'rutinas') cargarRutinas();
  if (tab === 'perfil') { cargarDiagnostico(); cargarUsuarios(); pintarPerfil(); }
}
window.addEventListener('hashchange', () => mostrarTab(location.hash.slice(1)));
$('#btnAvatar').addEventListener('click', () => mostrarTab('perfil'));

// ---------------------------------------------------------------------
// Tema según la hora y tamaño de letra
// ---------------------------------------------------------------------
function temaActual() {
  const h = new Date().getHours();
  const porHora = h >= HORA_DIA && h < HORA_NOCHE ? 'dia' : 'noche';
  return prefs.tema === 'auto' ? porHora : prefs.tema;
}

function aplicarTema() {
  const tema = temaActual();
  document.documentElement.dataset.tema = tema;
  document.querySelector('meta[name="theme-color"]').content = tema === 'dia' ? '#EDF0F5' : '#0E131A';
  document.querySelectorAll('#segTema button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.valor === prefs.tema)));
  pintarEscena();
}

function aplicarTexto() {
  document.documentElement.dataset.texto = String(prefs.texto);
  document.querySelectorAll('#segTexto button').forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.valor) === prefs.texto)));
}

$('#segTema').addEventListener('click', (ev) => {
  const b = ev.target.closest('button');
  if (!b) return;
  prefs.tema = b.dataset.valor;
  guardarPref('tecbox_tema', prefs.tema);
  aplicarTema();
});
$('#segTexto').addEventListener('click', (ev) => {
  const b = ev.target.closest('button');
  if (!b) return;
  prefs.texto = Number(b.dataset.valor);
  guardarPref('tecbox_texto', prefs.texto);
  aplicarTexto();
});

// ---------------------------------------------------------------------
// Sesión: entrar con PIN, salir
// ---------------------------------------------------------------------
function cambiarUsuario(usuario, token) {
  app.usuario = usuario || { id: null, nombre: 'Invitado', rol: 'invitado' };
  app.token = token || '';
  guardarPref('tecbox_token', app.token || null);
  document.documentElement.dataset.rol = app.usuario.rol;
  $('#saludo').textContent = app.usuario.id ? `Hola, ${app.usuario.nombre}` : 'Hola';
  const avatar = $('#btnAvatar');
  if (app.usuario.id) { avatar.textContent = inicial(app.usuario.nombre); avatar.setAttribute('aria-label', `Perfil de ${app.usuario.nombre}`); }
  pintarPerfil();
  if (app.datos) pintarAparatos();
  if (nivel(app.usuario.rol) < PERMISO_TAB[app.tab]) mostrarTab('inicio');
}

function pintarPerfil() {
  const u = app.usuario;
  $('#perfilInicial').textContent = u.id ? inicial(u.nombre) : '?';
  $('#perfilNombre').textContent = u.nombre;
  $('#perfilRol').textContent = u.id ? `${ROLES[u.rol]}. ${QUE_PUEDE[u.rol]}` : QUE_PUEDE.invitado;
  $('#btnSesion').textContent = u.id ? 'Salir' : 'Entrar';
  const e = estacionActual();
  const cuarto = e ? e.habitacion || e.nombre : '';
  $('#tituloSensores').textContent = `Sensores de ${cuarto}`;
  $('#tituloAjustes').textContent = `Automatización de ${cuarto}`;
}

async function abrirEntrar() {
  app.elegido = null;
  $('#pin').value = '';
  mensaje('#mensajeEntrar', '');
  const cont = $('#personas');
  cont.innerHTML = '';
  try {
    const lista = await api('/api/usuarios/lista');
    for (const u of lista) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'persona-opcion';
      b.setAttribute('aria-pressed', 'false');
      const av = document.createElement('span'); av.className = 'avatar'; av.textContent = inicial(u.nombre); av.setAttribute('aria-hidden', 'true');
      const n = document.createElement('span'); n.textContent = u.nombre;
      b.append(av, n);
      b.onclick = () => {
        app.elegido = u.id;
        cont.querySelectorAll('.persona-opcion').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
        $('#pin').focus();
      };
      cont.append(b);
    }
  } catch {
    mensaje('#mensajeEntrar', 'Sin conexión con la laptop', true);
  }
  $('#dlgEntrar').showModal();
}

$('#btnSesion').addEventListener('click', async () => {
  if (!app.usuario.id) { abrirEntrar(); return; }
  try { await api('/api/logout', { method: 'POST' }); } catch { /* da igual */ }
  cambiarUsuario(null, '');
  $('#btnAvatar').innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/></svg>';
  anunciar('Saliste.');
});
$('#btnEntrarNota').addEventListener('click', abrirEntrar);
$('#btnCancelar').addEventListener('click', () => $('#dlgEntrar').close());

$('#formEntrar').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const pin = $('#pin').value.trim();
  if (!app.elegido) { mensaje('#mensajeEntrar', 'Toca tu nombre', true); return; }
  if (!/^\d{4}$/.test(pin)) { mensaje('#mensajeEntrar', 'El PIN tiene 4 números', true); $('#pin').focus(); return; }
  $('#btnEntrar').disabled = true;
  try {
    const r = await api('/api/login', { method: 'POST', body: JSON.stringify({ id_usuario: app.elegido, pin }) });
    cambiarUsuario(r.usuario, r.token);
    $('#dlgEntrar').close();
    anunciar(`Hola, ${r.usuario.nombre}.`);
    vibrar(40);
    if (app.tab === 'perfil') mostrarTab('perfil');
  } catch (err) {
    mensaje('#mensajeEntrar', err.status === 429 ? 'Espera un minuto' : 'PIN incorrecto', true);
    $('#pin').value = '';
    $('#pin').focus();
  } finally {
    $('#btnEntrar').disabled = false;
  }
});

// ---------------------------------------------------------------------
// Habitaciones
// ---------------------------------------------------------------------
function estacionActual() { return app.estaciones.find((e) => e.id === app.actual); }

function pintarChips() {
  const nav = $('#chips');
  nav.innerHTML = '';
  nav.hidden = app.estaciones.length <= 1;   // con una sola habitación no hace falta elegir
  for (const e of app.estaciones) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip';
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(e.id === app.actual));
    const s = document.createElement('span');
    s.className = 'senal' + (e.online ? ' ok' : '');
    s.setAttribute('aria-hidden', 'true');
    const sr = document.createElement('span');
    sr.className = 'sr';
    sr.textContent = e.online ? ', en línea' : ', sin conexión';
    b.append(document.createTextNode(e.habitacion || e.nombre), s, sr);
    b.onclick = () => { if (e.id !== app.actual) seleccionar(e.id); };
    nav.append(b);
  }
}

function seleccionar(id) {
  Object.assign(app, { actual: id, datos: null, config: null, pendientes: {}, anteriores: {} });
  guardarPref('tecbox_estacion', id);
  $('#aparatos').innerHTML = '';
  $('#filaVolver').innerHTML = '';
  pintarChips();
  pintarEscena();
  pintarPerfil();
  cargarEstado();
  cargarConfig();
  if (app.tab === 'actividad') { cargarHistorial(); cargarBitacora(); }
  if (app.tab === 'perfil') cargarDiagnostico();
}

// ---------------------------------------------------------------------
// Habitación animada + pastillas de sensores
// ---------------------------------------------------------------------
function pintarEscena() {
  const svg = $('#escena');
  const e = estacionActual();
  if (!e || !window.Escena) return;
  const clave = `${e.tipo}-${temaActual()}`;
  if (clave !== app.escenaClave) { Escena.dibujar(svg, e.tipo, temaActual()); app.escenaClave = clave; }
  const d = app.datos;
  if (!d) return;
  const s = d.sensores;
  const luz = d.actuadores.find((a) => a.nombre !== 'ventilador');
  const vent = d.actuadores.find((a) => a.nombre === 'ventilador');
  const umbral = app.config ? app.config.luz_min : 300;
  const estado = {
    luzEncendida: Boolean(luz && luz.encendido),
    ventiladorEncendido: Boolean(vent && vent.encendido),
    presencia: s.movimiento === true,
    oscuro: s.luz != null && s.luz < umbral,
  };
  Escena.actualizar(svg, estado);
  $('#cuarto').classList.toggle('oscuro', estado.oscuro);
  $('#cuarto').classList.toggle('luz-on', estado.luzEncendida);

  const calor = app.config && s.temperatura != null && s.temperatura >= app.config.temp_max_c;
  $('#pTemp span').textContent = s.temperatura == null ? 'Sin dato' : `${s.temperatura.toFixed(1)}°`;
  $('#pTemp').classList.toggle('calor', Boolean(calor));
  $('#pLuz span').textContent = s.luz == null ? 'Sin dato' : (estado.oscuro ? 'Oscuro' : 'Con luz');
  $('#pPres span').textContent = s.movimiento == null ? 'Sin dato' : (estado.presencia ? 'Hay alguien' : 'Vacía');

  const temp = s.temperatura == null ? 'sin dato de temperatura' : `${s.temperatura.toFixed(1)} grados${calor ? ', hace calor' : ''}`;
  $('#descEscena').textContent = `${e.habitacion || e.nombre}: ${temp}; ${estado.oscuro ? 'está oscuro' : 'hay luz'}; `
    + `${estado.presencia ? 'hay alguien' : 'no hay nadie'}; la luz está ${estado.luzEncendida ? 'encendida' : 'apagada'} `
    + `y el ventilador ${estado.ventiladorEncendido ? 'encendido' : 'apagado'}.`;
}

// ---------------------------------------------------------------------
// Estado (cada 2 s)
// ---------------------------------------------------------------------
async function cargarEstado() {
  const id = app.actual;
  if (!id) return;
  try {
    const d = await api(`/api/estado?estacion=${id}`);
    if (id !== app.actual) return;
    app.datos = d;
    app.desfase = Date.now() - Date.parse(d.ahora);
    app.sinServidor = false;
    const e = estacionActual();
    if (e && e.online !== d.estacion.online) { e.online = d.estacion.online; pintarChips(); }
    pintarAparatos();
    pintarEscena();
  } catch {
    app.sinServidor = true;
  }
  pintarConexion();
  revisarAviso();
}

function pintarConexion() {
  const senal = $('#senal');
  const texto = $('#textoConexion');
  const d = app.datos;
  if (app.sinServidor) { senal.className = 'senal'; texto.textContent = 'Sin conexión con la laptop'; return; }
  if (!d) return;
  senal.className = 'senal' + (d.estacion.online ? ' ok' : '');
  const ts = d.sensores.ts ? Date.parse(d.sensores.ts) : null;
  const viejo = ts && (ahoraServidor() - ts) > 15000;
  const cuarto = (estacionActual() || {}).habitacion || '';
  if (d.estacion.online) texto.textContent = viejo ? `${cuarto} en línea, dato ${hace((ahoraServidor() - ts) / 1000)}` : `${cuarto} en línea`;
  else texto.textContent = ts ? `${cuarto} sin conexión ${hace((ahoraServidor() - ts) / 1000)}` : `${cuarto} sin conexión`;
}

// ---------------------------------------------------------------------
// Aparatos (tarjetas que se iluminan)
// ---------------------------------------------------------------------
function crearAparato(a) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = `aparato ${tipoDe(a.nombre)}`;
  b.dataset.id = a.id;
  b.innerHTML = `<span class="icono">${ICONO[tipoDe(a.nombre)]}</span>
    <span><span class="nombre"></span><span class="estado"></span><span class="porque"></span></span>`;
  b.querySelector('.nombre').textContent = NOMBRES[a.nombre] || a.nombre;
  b.querySelector('.nombre').style.display = 'block';
  b.querySelector('.porque').style.display = 'block';
  b.onclick = () => alternar(a.id);
  return b;
}

function pintarAparatos() {
  const cont = $('#aparatos');
  const d = app.datos;
  const online = d.estacion.online;
  const puede = nivel(app.usuario.rol) >= 1;
  const volver = $('#filaVolver');
  volver.innerHTML = '';

  for (const a of d.actuadores) {
    let b = cont.querySelector(`[data-id="${a.id}"]`);
    if (!b) { b = crearAparato(a); cont.append(b); }

    const p = app.pendientes[a.id];
    if (p) {
      const hecha = p.accion === 'AUTO'
        ? !a.comando_pendiente && a.origen === 'AUTO'
        : !a.comando_pendiente && a.encendido === (p.accion === 'ON');
      if (hecha) { delete app.pendientes[a.id]; vibrar(40); }
      else if (Date.now() > p.hasta) delete app.pendientes[a.id];
    }
    const enviando = Boolean(app.pendientes[a.id]) || a.comando_pendiente;
    const nombre = NOMBRES[a.nombre] || a.nombre;

    const antes = app.anteriores[a.id];
    if (antes !== undefined && antes !== a.encendido) anunciar(`${nombre} ${estadoTexto(a.nombre, a.encendido).toLowerCase()}. ${razonCorta({ ...a, actuador: a.nombre })}`);
    app.anteriores[a.id] = a.encendido;

    b.setAttribute('aria-pressed', String(a.encendido));
    b.setAttribute('aria-busy', String(enviando));
    b.disabled = !online || !puede;
    b.setAttribute('aria-label', `${nombre}, ${estadoTexto(a.nombre, a.encendido).toLowerCase()}. ${razonCorta({ ...a, actuador: a.nombre })}`);

    const estado = b.querySelector('.estado');
    if (enviando) estado.innerHTML = '<span class="giro" aria-hidden="true"></span> Enviando…';
    else estado.textContent = !online ? 'Sin conexión' : estadoTexto(a.nombre, a.encendido);
    b.querySelector('.porque').textContent = online ? razonCorta({ ...a, actuador: a.nombre }) : '';

    const restantes = minutosManualRestantes(a);
    if (restantes > 0 && online && !enviando && puede) {
      const v = document.createElement('button');
      v.type = 'button';
      v.className = 'volver';
      v.textContent = `${nombre} a automático (${restantes} min)`;
      v.onclick = () => mandar(a.id, 'AUTO');
      volver.append(v);
    }
  }
}

async function mandar(id, accion) {
  app.pendientes[id] = { accion, hasta: Date.now() + PENDIENTE_MAX_MS };
  pintarAparatos();
  try {
    await api('/api/comando', { method: 'POST', body: JSON.stringify({ actuador: id, accion }) });
  } catch (err) {
    delete app.pendientes[id];
    const msg = err.status === 409 ? 'Sin conexión: usa el botón de la pared'
      : err.status === 401 ? 'Entra de nuevo con tu PIN'
        : `No se pudo: ${err.message}`;
    mensaje('#errorOrden', msg, true, 6);
    pintarAparatos();
  }
}

function alternar(id) {
  const a = app.datos && app.datos.actuadores.find((x) => x.id === id);
  if (!a || app.pendientes[id] || a.comando_pendiente) return;
  mandar(id, a.encendido ? 'OFF' : 'ON');
}

// ---------------------------------------------------------------------
// Aviso antes de apagar (historia de usuario de Mariana)
// ---------------------------------------------------------------------
function revisarAviso() {
  const caja = $('#aviso');
  const d = app.datos;
  const cfg = app.config;
  let restante = null;
  if (d && cfg && d.estacion.online && !d.sensores.movimiento && d.sensores.ultima_presencia) {
    const algoEncendido = d.actuadores.some((a) => a.encendido && minutosManualRestantes(a) === 0);
    const segundos = cfg.minutos_sin_mov * 60 - (ahoraServidor() - Date.parse(d.sensores.ultima_presencia)) / 1000;
    if (algoEncendido && segundos > 0 && segundos <= AVISO_SEG) restante = Math.ceil(segundos);
  }
  if (restante === null) { caja.hidden = true; app.avisoVisible = false; return; }
  $('#textoAviso').textContent = `¿Sigues ahí? Se apaga en ${restante} s`;
  if (!app.avisoVisible) { vibrar([200, 100, 200]); app.avisoVisible = true; }
  caja.hidden = false;
}

$('#btnSigo').addEventListener('click', () => {
  if (!app.datos) return;
  app.datos.actuadores.filter((a) => a.encendido).forEach((a) => mandar(a.id, 'ON'));
  $('#aviso').hidden = true;
  anunciar(`Listo, se queda encendido ${MANUAL_MIN} minutos más.`);
});

// ---------------------------------------------------------------------
// Apagar toda la casa (miembro)
// ---------------------------------------------------------------------
$('#btnCasa').addEventListener('click', async () => {
  const boton = $('#btnCasa');
  boton.disabled = true;
  try {
    const r = await api('/api/apagar-todo', { method: 'POST' });
    let texto = r.ordenes ? `Apagando ${r.ordenes} aparato${r.ordenes === 1 ? '' : 's'}` : 'Ya estaba todo apagado';
    if (r.sin_conexion) texto += `. ${r.sin_conexion} sin conexión`;
    mensaje('#mensajeCasa', texto, false, 8);
    vibrar(40);
  } catch (err) {
    mensaje('#mensajeCasa', `No se pudo: ${err.message}`, true, 8);
  } finally {
    boton.disabled = false;
  }
});

// ---------------------------------------------------------------------
// Actividad: energía, gráfica, bitácora (miembro)
// ---------------------------------------------------------------------
async function cargarEnergia() {
  if (!app.estaciones.length || nivel(app.usuario.rol) < 1) return;
  try {
    const todas = await Promise.all(app.estaciones.map((e) =>
      api(`/api/energia?estacion=${e.id}`).then((r) => ({ e, r }))));
    const casa = todas.reduce((s, x) => s + x.r.total_kwh, 0);
    const pesos = todas.reduce((s, x) => s + x.r.costo_estimado_mxn, 0);
    $('#eCasa').textContent = energia(casa);
    $('#eCosto').textContent = pesos < 0.01 ? 'Menos de 1 centavo' : `Unos $${pesos.toFixed(2)} pesos`;
    const max = Math.max(...todas.map((x) => x.r.total_kwh), 1e-9);
    const cont = $('#eBarras');
    cont.innerHTML = '';
    for (const { e, r } of todas) {
      const fila = document.createElement('div');
      fila.className = 'barra-fila';
      const arriba = document.createElement('div'); arriba.className = 'arriba';
      const n = document.createElement('span'); n.textContent = e.habitacion || e.nombre;
      const v = document.createElement('b'); v.textContent = energia(r.total_kwh);
      arriba.append(n, v);
      const pista = document.createElement('div'); pista.className = 'pista';
      const i = document.createElement('i'); i.style.width = `${Math.max(2, (r.total_kwh / max) * 100)}%`;
      pista.append(i);
      const det = document.createElement('div'); det.className = 'detalle';
      det.textContent = r.actuadores.map((a) => `${NOMBRES[a.nombre] || a.nombre} ${energia(a.kwh)}`).join(', ');
      fila.append(arriba, pista, det);
      cont.append(fila);
    }
  } catch { /* se reintenta */ }
}

async function cargarHistorial() {
  const id = app.actual;
  if (!id || nivel(app.usuario.rol) < 1) return;
  const e = estacionActual();
  $('#tituloGrafica').textContent = `${e ? e.habitacion || e.nombre : ''}, última hora`;
  const desde = new Date(ahoraServidor() - 3600 * 1000).toISOString();
  try {
    const puntos = await api(`/api/lecturas?sensor=temperatura&estacion=${id}&agregado=minuto&desde=${encodeURIComponent(desde)}`);
    if (id === app.actual) pintarGrafica(puntos);
  } catch { /* se reintenta */ }
}

function pintarGrafica(puntos) {
  const svg = $('#grafica');
  const W = 360, H = 180, m = { l: 30, r: 6, t: 14, b: 24 };
  const fin = ahoraServidor();
  const inicio = fin - 3600 * 1000;
  const limite = app.config ? app.config.temp_max_c : null;

  if (!puntos.length) {
    svg.innerHTML = `<text class="g-texto" x="${W / 2}" y="${H / 2}" text-anchor="middle">Todavía no hay lecturas</text>`;
    $('#resumenGrafica').textContent = 'Sin datos todavía.';
    return;
  }
  const valores = puntos.map((p) => p.valor);
  const extremos = limite != null ? [...valores, limite] : valores;
  const min = Math.floor(Math.min(...extremos) - 1);
  const paso = Math.max(1, Math.ceil((Math.max(...extremos) + 1 - min) / 3));
  const max = min + paso * 3;
  const x = (t) => m.l + ((t - inicio) / (fin - inicio)) * (W - m.l - m.r);
  const y = (v) => m.t + ((max - v) / (max - min)) * (H - m.t - m.b);

  let s = '';
  let etiquetaMax = '';
  for (let i = 0; i <= 3; i++) {
    const v = min + paso * i;
    const yy = y(v);
    s += `<line class="g-rejilla" x1="${m.l}" x2="${W - m.r}" y1="${yy.toFixed(1)}" y2="${yy.toFixed(1)}"/>`;
    s += `<text class="g-texto" x="${m.l - 6}" y="${(yy + 3.5).toFixed(1)}" text-anchor="end">${v}°</text>`;
  }
  [['hace 1 h', inicio, 'start'], ['hace 30 min', inicio + 1800000, 'middle'], ['ahora', fin, 'end']].forEach(([txt, t, ancla]) => {
    s += `<text class="g-texto" x="${x(t).toFixed(1)}" y="${H - 6}" text-anchor="${ancla}">${txt}</text>`;
  });
  if (limite != null) {
    const yy = y(limite);
    s += `<line class="g-max" x1="${m.l}" x2="${W - m.r}" y1="${yy.toFixed(1)}" y2="${yy.toFixed(1)}"/>`;
    etiquetaMax = `<text class="g-max-t" x="${m.l + 4}" y="${(yy - 6).toFixed(1)}">ventilador desde ${limite}°</text>`;
  }
  const pts = puntos.map((p) => [Math.max(m.l, x(Date.parse(p.ts))), y(p.valor)]);
  const linea = pts.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(' ');
  const base = H - m.b;
  const u = pts[pts.length - 1];
  s += `<path class="g-area" d="${linea} L${u[0].toFixed(1)} ${base} L${pts[0][0].toFixed(1)} ${base} Z"/>`;
  s += `<path class="g-linea" d="${linea}"/>`;
  s += etiquetaMax;
  s += `<circle class="g-punto" cx="${u[0].toFixed(1)}" cy="${u[1].toFixed(1)}" r="4.5"/>`;
  svg.innerHTML = s;

  const prom = valores.reduce((a, b) => a + b, 0) / valores.length;
  $('#resumenGrafica').textContent =
    `Entre ${Math.min(...valores).toFixed(1)} y ${Math.max(...valores).toFixed(1)} grados, promedio ${prom.toFixed(1)}.`;
}

async function cargarBitacora() {
  const id = app.actual;
  if (!id || nivel(app.usuario.rol) < 1) return;
  try {
    const filas = await api(`/api/bitacora?estacion=${id}&limite=6`);
    if (id !== app.actual) return;
    const ul = $('#bitacora');
    ul.innerHTML = '';
    if (!filas.length) { ul.innerHTML = '<li class="vacio">Sin cambios todavía</li>'; return; }
    for (const f of filas) {
      const li = document.createElement('li');
      li.className = 'evento';
      li.setAttribute('aria-label', `${horaLocal(f.ts)}. ${frase(f)}`);
      const tipo = tipoDe(f.actuador);
      const ic = document.createElement('span');
      ic.className = `punto-icono ${tipo}${f.accion !== 'OFF' ? ' on' : ''}`;
      ic.innerHTML = ICONO[tipo];
      const txt = document.createElement('span');
      const que = document.createElement('span'); que.className = 'que'; que.style.display = 'block';
      que.textContent = `${NOMBRES[f.actuador] || f.actuador} ${estadoTexto(f.actuador, f.accion !== 'OFF').toLowerCase()}`;
      const por = document.createElement('span'); por.className = 'por'; por.textContent = razonCorta(f);
      txt.append(que, por);
      const t = document.createElement('time'); t.dateTime = f.ts; t.textContent = horaLocal(f.ts);
      li.append(ic, txt, t);
      ul.append(li);
    }
  } catch { /* se reintenta */ }
}

// ---------------------------------------------------------------------
// Rutinas (admin)
// ---------------------------------------------------------------------
(function prepararDias() {
  const fs = $('#rDias');
  for (const [valor, corto, largo] of DIAS) {
    const l = document.createElement('label');
    l.innerHTML = `<input type="checkbox" value="${valor}" checked><span aria-hidden="true">${corto}</span>`;
    l.querySelector('input').setAttribute('aria-label', largo);
    fs.append(l);
  }
}());

function textoDias(dias) {
  if (dias.length === 7) return 'Todos los días';
  const set = new Set(dias);
  if (set.size === 5 && [1, 2, 3, 4, 5].every((d) => set.has(d))) return 'Lunes a viernes';
  if (set.size === 2 && set.has(0) && set.has(6)) return 'Fines de semana';
  return DIAS.filter(([v]) => set.has(v)).map(([, corto]) => corto).join(' ');
}

async function cargarRutinas() {
  if (nivel(app.usuario.rol) < 2) return;
  try {
    const lista = await api('/api/rutinas');
    const ul = $('#listaRutinas');
    ul.innerHTML = '';
    if (!lista.length) { ul.innerHTML = '<li class="vacio">Aún no hay rutinas. Toca «+ Nueva».</li>'; return; }
    for (const r of lista) {
      const li = document.createElement('li');
      li.className = 'rutina' + (r.activa ? '' : ' pausada');
      const info = document.createElement('div');
      const hora = document.createElement('p'); hora.className = 'hora'; hora.textContent = r.hora;
      const que = document.createElement('p'); que.className = 'que'; que.textContent = r.nombre;
      const cuando = document.createElement('p'); cuando.className = 'cuando';
      const aparato = r.actuador ? ARTICULOS[r.actuador] || r.actuador : 'todo';
      cuando.textContent = `${r.accion === 'OFF' ? 'Apaga' : 'Enciende'} ${aparato}, ${r.habitacion}. ${textoDias(r.dias)}`;
      info.append(hora, que, cuando);
      const sw = document.createElement('label'); sw.className = 'switch';
      sw.innerHTML = '<input type="checkbox" role="switch"><span></span>';
      const chk = sw.querySelector('input');
      chk.checked = r.activa;
      chk.setAttribute('aria-label', `Rutina ${r.nombre} activa`);
      chk.onchange = async () => {
        try {
          await api(`/api/rutinas/${r.id}`, { method: 'PUT', body: JSON.stringify({ activa: chk.checked }) });
          li.classList.toggle('pausada', !chk.checked);
        } catch (err) { chk.checked = !chk.checked; mensaje('#mensajeRutinas', err.message, true, 6); }
      };
      const borrar = document.createElement('button');
      borrar.type = 'button'; borrar.className = 'borrar'; borrar.textContent = 'Borrar';
      borrar.setAttribute('aria-label', `Borrar la rutina ${r.nombre}`);
      borrar.onclick = async () => {
        try { await api(`/api/rutinas/${r.id}`, { method: 'DELETE' }); mensaje('#mensajeRutinas', 'Rutina borrada', false, 4); cargarRutinas(); }
        catch (err) { mensaje('#mensajeRutinas', err.message, true, 6); }
      };
      li.append(info, sw, borrar);
      ul.append(li);
    }
  } catch { /* se reintenta */ }
}

async function llenarAparatosRutina() {
  const sel = $('#rAparato');
  sel.innerHTML = '<option value="">Todos</option>';
  try {
    const d = await api(`/api/estado?estacion=${$('#rCuarto').value}`);
    for (const a of d.actuadores) {
      const o = document.createElement('option'); o.value = a.id; o.textContent = NOMBRES[a.nombre] || a.nombre; sel.append(o);
    }
  } catch { /* solo "Todos" */ }
}

$('#btnNuevaRutina').addEventListener('click', () => {
  const sel = $('#rCuarto');
  sel.innerHTML = '';
  for (const e of app.estaciones) {
    const o = document.createElement('option'); o.value = e.id; o.textContent = e.habitacion || e.nombre; sel.append(o);
  }
  sel.value = app.actual;
  llenarAparatosRutina();
  mensaje('#mensajeRutina', '');
  $('#dlgRutina').showModal();
});
$('#rCuarto').addEventListener('change', llenarAparatosRutina);
$('#btnCancelarRutina').addEventListener('click', () => $('#dlgRutina').close());

$('#formRutina').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const dias = [...document.querySelectorAll('#rDias input:checked')].map((i) => Number(i.value));
  const cuerpo = {
    nombre: $('#rNombre').value.trim(),
    estacion: Number($('#rCuarto').value),
    id_actuador: $('#rAparato').value ? Number($('#rAparato').value) : null,
    accion: $('#rAccion').value,
    hora: $('#rHora').value,
    dias,
  };
  if (!cuerpo.nombre) { mensaje('#mensajeRutina', 'Ponle un nombre', true); $('#rNombre').focus(); return; }
  if (!dias.length) { mensaje('#mensajeRutina', 'Elige al menos un día', true); return; }
  try {
    await api('/api/rutinas', { method: 'POST', body: JSON.stringify(cuerpo) });
    $('#dlgRutina').close();
    $('#rNombre').value = '';
    mensaje('#mensajeRutinas', 'Rutina creada', false, 4);
    cargarRutinas();
  } catch (err) {
    mensaje('#mensajeRutina', err.message, true);
  }
});

// ---------------------------------------------------------------------
// Perfil: sensores (miembro), automatización y personas (admin)
// ---------------------------------------------------------------------
const NOMBRE_SENSOR = { temperatura: 'Temperatura', luz: 'Luz', movimiento: 'Presencia' };
const ESTADO_SENSOR = {
  ok: ['Bien', true], no_responde: ['Revisa el cable', false],
  sin_datos: ['Sin datos', false], sin_conexion: ['Sin conexión', false],
};

async function cargarDiagnostico() {
  const id = app.actual;
  if (!id || nivel(app.usuario.rol) < 1) return;
  try {
    const d = await api(`/api/diagnostico?estacion=${id}`);
    if (id !== app.actual) return;
    const ul = $('#sensores');
    ul.innerHTML = '';
    for (const s of d.sensores) {
      const [texto, bien] = ESTADO_SENSOR[s.estado] || ['Desconocido', false];
      const li = document.createElement('li');
      li.className = 'sensor';
      const n = document.createElement('span');
      n.textContent = `${NOMBRE_SENSOR[s.nombre] || s.nombre}`;
      const mod = document.createElement('span'); mod.className = 'suave'; mod.textContent = ` ${s.modelo}`;
      n.append(mod);
      const e = document.createElement('span');
      e.className = `estado-sensor ${bien ? 'ok' : 'mal'}`;
      e.textContent = texto;
      li.append(n, e);
      ul.append(li);
    }
  } catch { /* se reintenta */ }
}

// --- Helpers de slider ---
function sliderFill(input) {
  const min = Number(input.min), max = Number(input.max), val = Number(input.value);
  const pct = ((val - min) / (max - min)) * 100;
  if (!input.classList.contains('slider-temp') && !input.classList.contains('slider-luz')) {
    input.style.setProperty('--slider-pct', `${pct}%`);
  }
  // Para slider-luz: mueve el icono sol
  if (input.id === 'cLuz') {
    const wrap = input.closest('.campo-slider');
    if (wrap) {
      wrap.classList.toggle('sol-oscuro', pct < 30);
      wrap.classList.toggle('sol-claro', pct >= 60);
    }
  }
  // Para slider-temp: actualiza el color del thumb según calor
  if (input.id === 'cTemp') {
    const calor = pct > 60;
    input.style.setProperty('--slider-fill', calor ? 'var(--rojo)' : 'var(--azul)');
    input.style.backgroundImage = `linear-gradient(to right, ${calor ? 'var(--rojo)' : 'var(--azul)'} 0%, ${calor ? 'var(--rojo)' : 'var(--azul)'} ${pct}%, var(--tarjeta-2) ${pct}%, var(--tarjeta-2) 100%)`;
  }
}

function actualizarSlider(id, valor) {
  const input = $(`#${id}`);
  if (!input) return;
  input.value = valor;
  sliderFill(input);
}

function sliderOutput(inputId, outputId, formato) {
  const input = $(`#${inputId}`);
  const out = $(`#${outputId}`);
  if (!input || !out) return;
  const actualizar = () => {
    out.textContent = formato(Number(input.value));
    sliderFill(input);
  };
  input.addEventListener('input', () => {
    actualizar();
    // Pulso solo al soltar
  });
  input.addEventListener('change', () => {
    input.classList.remove('pulso');
    void input.offsetWidth; // fuerza reflow para reiniciar la animación
    input.classList.add('pulso');
    setTimeout(() => input.classList.remove('pulso'), 400);
  });
  actualizar();
}

(function iniciarSliders() {
  sliderOutput('cTemp', 'cTempVal', (v) => `${v.toFixed(1)} °C`);
  sliderOutput('cLuz', 'cLuzVal', (v) => String(Math.round(v)));
  sliderOutput('cMin', 'cMinVal', (v) => v >= 60 ? `${(v / 60).toFixed(1).replace('.0', '')} h` : `${Math.round(v)} min`);
  sliderOutput('cMinVent', 'cMinVentVal', (v) => v >= 60 ? `${(v / 60).toFixed(1).replace('.0', '')} h` : `${Math.round(v)} min`);
}());

async function cargarConfig() {
  const id = app.actual;
  if (!id) return;
  try {
    const cfg = await api(`/api/config?estacion=${id}`);
    if (id !== app.actual) return;
    app.config = cfg;
    if (!$('#formConfig').contains(document.activeElement)) {
      actualizarSlider('cTemp', cfg.temp_max_c);
      actualizarSlider('cLuz', cfg.luz_min);
      actualizarSlider('cMin', cfg.minutos_sin_mov);
      actualizarSlider('cMinVent', cfg.minutos_sin_mov_vent ?? cfg.minutos_sin_mov);
      // Forzar actualización de outputs
      ['cTemp', 'cLuz', 'cMin', 'cMinVent'].forEach((id2) => {
        $(`#${id2}`)?.dispatchEvent(new Event('input'));
      });
    }
    if (app.datos) pintarEscena();
  } catch { /* se reintenta */ }
}

$('#formConfig').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const cuerpo = {
    temp_max_c: Number($('#cTemp').value),
    luz_min: Number($('#cLuz').value),
    minutos_sin_mov: Number($('#cMin').value),
    minutos_sin_mov_vent: Number($('#cMinVent').value),
  };
  const boton = $('#btnGuardar');
  boton.disabled = true;
  try {
    app.config = await api(`/api/config?estacion=${app.actual}`, { method: 'PUT', body: JSON.stringify(cuerpo) });
    mensaje('#mensajeConfig', 'Guardado', false, 4);
  } catch (err) {
    mensaje('#mensajeConfig', err.message, true);
  } finally {
    boton.disabled = false;
  }
});

async function cargarUsuarios() {
  if (nivel(app.usuario.rol) < 2) return;
  try {
    const lista = await api('/api/usuarios');
    const ul = $('#listaUsuarios');
    const selPin = $('#pUsuario');
    ul.innerHTML = '';
    selPin.innerHTML = '';
    for (const u of lista) {
      const li = document.createElement('li');
      li.className = 'usuario-fila';
      const av = document.createElement('span'); av.className = 'avatar'; av.textContent = inicial(u.nombre); av.setAttribute('aria-hidden', 'true');
      const n = document.createElement('span'); n.className = 'nombre';
      n.textContent = u.id === app.usuario.id ? `${u.nombre} (tú)` : u.nombre;
      if (!u.activo) n.classList.add('suave');
      const rol = document.createElement('select');
      rol.setAttribute('aria-label', `Permisos de ${u.nombre}`);
      for (const [valor, texto] of Object.entries({ admin: 'Admin', miembro: 'Miembro', invitado: 'Invitado' })) {
        const o = document.createElement('option'); o.value = valor; o.textContent = texto; rol.append(o);
      }
      rol.value = u.rol;
      rol.disabled = u.id === app.usuario.id;
      rol.onchange = () => actualizarUsuario(u.id, { rol: rol.value }, `${u.nombre}: ${ROLES[rol.value]}`);
      const sw = document.createElement('label'); sw.className = 'switch';
      sw.innerHTML = '<input type="checkbox" role="switch"><span></span>';
      const chk = sw.querySelector('input');
      chk.checked = u.activo;
      chk.disabled = u.id === app.usuario.id;
      chk.setAttribute('aria-label', `${u.nombre} puede entrar`);
      chk.onchange = () => actualizarUsuario(u.id, { activo: chk.checked }, `${u.nombre} ${chk.checked ? 'activado' : 'desactivado'}`);
      li.append(av, n, rol, sw);
      ul.append(li);
      const o = document.createElement('option'); o.value = u.id; o.textContent = u.nombre; selPin.append(o);
    }
  } catch { /* se reintenta */ }
}

async function actualizarUsuario(id, cambios, exito) {
  try {
    await api(`/api/usuarios/${id}`, { method: 'PUT', body: JSON.stringify(cambios) });
    mensaje('#mensajeUsuarios', exito, false, 5);
  } catch (err) {
    mensaje('#mensajeUsuarios', err.message, true, 6);
  }
  cargarUsuarios();
}

$('#formPin').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const pin = $('#pNuevo').value.trim();
  if (!/^\d{4}$/.test(pin)) { mensaje('#mensajeUsuarios', 'El PIN tiene 4 números', true); return; }
  const nombre = $('#pUsuario').selectedOptions[0]?.textContent || '';
  actualizarUsuario(Number($('#pUsuario').value), { pin }, `PIN de ${nombre} cambiado`);
  $('#pNuevo').value = '';
});

$('#formUsuario').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const cuerpo = { nombre: $('#uNombre').value.trim(), rol: $('#uRol').value, pin: $('#uPin').value.trim() };
  if (!cuerpo.nombre) { mensaje('#mensajeUsuarios', 'Escribe el nombre', true); return; }
  if (!/^\d{4}$/.test(cuerpo.pin)) { mensaje('#mensajeUsuarios', 'El PIN tiene 4 números', true); return; }
  try {
    await api('/api/usuarios', { method: 'POST', body: JSON.stringify(cuerpo) });
    mensaje('#mensajeUsuarios', `${cuerpo.nombre} agregado`, false, 5);
    $('#uNombre').value = ''; $('#uPin').value = '';
    cargarUsuarios();
  } catch (err) {
    mensaje('#mensajeUsuarios', err.message, true);
  }
});

// ---------------------------------------------------------------------
// Arranque y consultas periódicas
// ---------------------------------------------------------------------
async function cargarEstaciones() {
  try {
    app.estaciones = await api('/api/estaciones');
    pintarChips();
  } catch { /* se reintenta */ }
}

async function iniciar() {
  aplicarTexto();
  let usuario = null;
  if (app.token) {
    try { const s = await api('/api/sesion'); if (s.id) usuario = s; } catch { /* sin servidor */ }
  }
  cambiarUsuario(usuario, usuario ? app.token : '');

  await cargarEstaciones();
  if (!app.estaciones.length) {
    app.sinServidor = true;
    pintarConexion();
    setTimeout(iniciar, 3000);
    return;
  }
  aplicarTema();
  const guardada = Number(leerPref('tecbox_estacion'));
  seleccionar(app.estaciones.some((e) => e.id === guardada) ? guardada : app.estaciones[0].id);
  mostrarTab(location.hash.slice(1) || 'inicio');

  setInterval(cargarEstado, 2000);
  setInterval(() => { pintarConexion(); revisarAviso(); }, 1000);
  setInterval(() => {
    cargarEstaciones();
    if (app.tab === 'actividad') { cargarEnergia(); cargarBitacora(); }
    if (app.tab === 'perfil') cargarDiagnostico();
  }, 10000);
  setInterval(() => { cargarConfig(); if (app.tab === 'actividad') cargarHistorial(); }, 30000);
  setInterval(aplicarTema, 60000);   // cambia solo al pasar las 7:00 o las 19:00
}

iniciar();
