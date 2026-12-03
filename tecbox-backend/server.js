// =====================================================================
// TECbox - Backend (Node.js + Express + mysql2)
// Implementa contrato-api.md v1.3 (usuarios con PIN, rutinas, bitácora, diagnóstico)
// Ejecutar:  npm install   y luego   node server.js
// Fechas: todo en UTC. La app convierte a hora local al mostrar.
// =====================================================================
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const mysql = require('mysql2/promise');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const ONLINE_SEGUNDOS = 30;        // estación "en línea" si reportó hace menos de esto
const COMANDO_TTL_SEGUNDOS = 60;   // órdenes manuales más viejas se ignoran
const WATCHDOG_MS = 10000;         // cada cuánto se revisan estaciones caídas
const RUTINAS_MS = 15000;          // cada cuánto se revisan las rutinas por horario
const CASA_ID = 1;                 // versión de una sola casa
const SESION_HORAS = 12;
const MAX_FALLOS_PIN = 5;          // después, el usuario se bloquea 1 minuto

// ---------------------------------------------------------------------
// Conexión a MySQL (pool = varias conexiones reutilizables)
// timezone 'Z' => mysql2 lee y escribe los DATETIME como UTC
// ---------------------------------------------------------------------
const pool = mysql.createPool({
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT) || 3306,
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'casa_inteligente',
  timezone: 'Z',
  connectionLimit: 10,
});

// ---------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------
class HttpError extends Error {
  constructor(status, mensaje) { super(mensaje); this.status = status; }
}

// Express 4 no atrapa errores de funciones async; este envoltorio sí.
const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Date -> "2026-12-01T18:30:00Z"
const iso = (d) => (d ? new Date(d).toISOString().replace('.000Z', 'Z') : null);
// "2026-12-01 18:30:00" (texto UTC de MySQL) -> "2026-12-01T18:30:00Z"
const isoDesdeTexto = (s) => (s ? s.replace(' ', 'T') + 'Z' : null);

const redondear = (n, dec) => Number(Number(n).toFixed(dec));

function parseFecha(texto, campo) {
  const d = new Date(texto);
  if (!texto || Number.isNaN(d.getTime())) throw new HttpError(400, `${campo} debe ser fecha ISO 8601`);
  return d;
}

// ---------------------------------------------------------------------
// Usuarios, PIN y permisos
// El PIN se guarda con scrypt (usuario.password_hash), nunca en claro.
// Las sesiones viven en memoria: si reinicias el servidor, hay que volver a entrar.
// ---------------------------------------------------------------------
const NIVEL = { invitado: 0, miembro: 1, admin: 2 };
const ROLES = Object.keys(NIVEL);
const INVITADO = Object.freeze({ id: null, nombre: 'Invitado', rol: 'invitado' });
const sesiones = new Map();   // token -> { id, nombre, rol, expira }
const fallos = new Map();     // id_usuario -> { cuenta, bloqueadoHasta }

function hashPin(pin) {
  const sal = crypto.randomBytes(16).toString('hex');
  return `scrypt$${sal}$${crypto.scryptSync(String(pin), sal, 32).toString('hex')}`;
}

function pinCorrecto(pin, guardado) {
  const [alg, sal, hash] = String(guardado || '').split('$');
  if (alg !== 'scrypt' || !sal || !hash) return false;
  const calculado = crypto.scryptSync(String(pin), sal, 32);
  const esperado = Buffer.from(hash, 'hex');
  return esperado.length === calculado.length && crypto.timingSafeEqual(calculado, esperado);
}

const validarPin = (pin) => {
  if (!/^\d{4}$/.test(String(pin || ''))) throw new HttpError(400, 'el PIN debe tener 4 dígitos');
};

function quien(req) {
  const token = (req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  const s = token && sesiones.get(token);
  if (!s) return INVITADO;
  if (s.expira < Date.now()) { sesiones.delete(token); return INVITADO; }
  return s;
}

// Middleware: deja pasar solo a partir de cierto rol
const requiere = (rol) => (req, res, next) => {
  req.usuario = quien(req);
  if (NIVEL[req.usuario.rol] >= NIVEL[rol]) return next();
  next(req.usuario.id
    ? new HttpError(403, 'tu perfil no tiene permiso para hacer esto')
    : new HttpError(401, 'entra con tu PIN para hacer esto'));
};

const SQL_USUARIOS = `
  SELECT u.id_usuario, u.nombre, u.password_hash, u.activo, COALESCE(h.rol, 'invitado') AS rol
    FROM usuario u
    LEFT JOIN habita h ON h.id_usuario = u.id_usuario AND h.id_casa = ${CASA_ID}`;

const ACCIONES = ['ON', 'OFF', 'REGULAR'];
const ORIGENES = ['AUTO', 'MANUAL'];
const ACCIONES_COMANDO = [...ACCIONES, 'AUTO'];   // AUTO = "vuelve a modo automático" (v1.2)
const SENSORES = ['temperatura', 'luz', 'movimiento'];
const REGEX_MAC = /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/;

// Columna calculada: ¿la estación reportó hace menos de ONLINE_SEGUNDOS?
const SQL_EN_LINEA = `(e.ultima_conexion IS NOT NULL AND
  TIMESTAMPDIFF(SECOND, e.ultima_conexion, UTC_TIMESTAMP()) < ${ONLINE_SEGUNDOS})`;

async function estacionPorMac(macCruda) {
  const mac = String(macCruda || '').trim().toUpperCase();
  if (!REGEX_MAC.test(mac)) throw new HttpError(400, 'mac inválida (formato AA:BB:CC:11:22:33)');
  const [[e]] = await pool.query(
    `SELECT e.*, ${SQL_EN_LINEA} AS en_linea FROM estacion e WHERE e.mac_address = ?`, [mac]);
  if (!e) throw new HttpError(404, 'estación desconocida');
  return e;
}

async function estacionPorId(idCrudo) {
  const id = Number(idCrudo ?? 1);
  if (!Number.isInteger(id) || id < 1) throw new HttpError(400, 'estacion debe ser un id entero');
  const [[e]] = await pool.query(
    `SELECT e.*, ${SQL_EN_LINEA} AS en_linea FROM estacion e WHERE e.id_estacion = ?`, [id]);
  if (!e) throw new HttpError(404, 'estación desconocida');
  return e;
}

// El ESP32 usa ?mac=..., la app usa ?estacion=... (por defecto 1)
const resolverEstacion = (req) =>
  req.query.mac ? estacionPorMac(req.query.mac) : estacionPorId(req.query.estacion);

// Cualquier contacto del ESP32 cuenta como "sigo vivo"
async function marcarVivo(idEstacion, firmware = null) {
  await pool.query(
    `UPDATE estacion
        SET ultima_conexion = UTC_TIMESTAMP(), estado = 'online',
            firmware_version = COALESCE(?, firmware_version)
      WHERE id_estacion = ?`, [firmware, idEstacion]);
}

async function leerConfig(idEstacion) {
  const [[c]] = await pool.query('SELECT * FROM configuracion_estacion WHERE id_estacion = ?', [idEstacion]);
  if (!c) throw new HttpError(404, 'la estación no tiene configuración');
  return {
    temp_max_c: Number(c.temp_max_c),
    histeresis_c: Number(c.histeresis_c),
    luz_min: Number(c.luz_min),
    minutos_sin_mov: Number(c.minutos_sin_mov),
    minutos_sin_mov_vent: Number(c.minutos_sin_mov_vent ?? c.minutos_sin_mov),
    actualizado_en: iso(c.actualizado_en),
  };
}

// ---------------------------------------------------------------------
// App
// ---------------------------------------------------------------------
const app = express();
app.use(cors());                               // permite que la app (Vite) llame desde otro puerto
app.use(express.json({ limit: '10kb' }));
app.use(express.static(path.join(__dirname, 'public')));  // aquí irá la app web (paso 10)

// Log corto de cada petición: muy útil para depurar el ESP32
app.use((req, res, next) => {
  const t0 = Date.now();
  res.on('finish', () => console.log(`${req.method} ${req.originalUrl} -> ${res.statusCode} (${Date.now() - t0} ms)`));
  next();
});

app.get('/api/salud', ah(async (req, res) => {
  await pool.query('SELECT 1');
  res.json({ ok: true, ahora: iso(new Date()) });
}));

// =====================================================================
// Parte A. Endpoints del ESP32
// =====================================================================

// A1. POST /api/lecturas  { mac, temperatura, luz, movimiento, firmware? }
app.post('/api/lecturas', ah(async (req, res) => {
  const { mac, temperatura, luz, movimiento, firmware } = req.body || {};

  const tempValida = temperatura === null || temperatura === undefined || Number.isFinite(temperatura);
  if (!tempValida) throw new HttpError(400, 'temperatura debe ser número o null');
  if (!Number.isFinite(luz) || luz < 0 || luz > 4095) throw new HttpError(400, 'luz debe ser número 0-4095');
  if (![true, false, 0, 1].includes(movimiento)) throw new HttpError(400, 'movimiento debe ser booleano');

  const e = await estacionPorMac(mac);

  const [sensores] = await pool.query(
    'SELECT id_sensor, nombre FROM sensor WHERE id_estacion = ? AND activo = 1', [e.id_estacion]);
  const idDe = Object.fromEntries(sensores.map((s) => [s.nombre, s.id_sensor]));

  const valores = { temperatura, luz, movimiento: movimiento ? 1 : 0 };
  const filas = Object.entries(valores)
    .filter(([nombre, v]) => v !== null && v !== undefined && idDe[nombre])
    .map(([nombre, v]) => [v, idDe[nombre]]);

  if (filas.length) await pool.query('INSERT INTO lectura (valor, id_sensor) VALUES ?', [filas]);
  await marcarVivo(e.id_estacion, typeof firmware === 'string' ? firmware.slice(0, 20) : null);

  res.status(201).json({ ok: true, guardadas: filas.length });
}));

// A2. POST /api/acciones  { mac, actuador, accion, valor, origen, motivo, id_comando }
app.post('/api/acciones', ah(async (req, res) => {
  const { mac, actuador, accion, origen, motivo, id_comando } = req.body || {};
  if (!ACCIONES.includes(accion)) throw new HttpError(400, 'accion debe ser ON, OFF o REGULAR');
  if (!ORIGENES.includes(origen)) throw new HttpError(400, 'origen debe ser AUTO o MANUAL');
  const valor = req.body.valor ?? (accion === 'OFF' ? 0 : 100);
  if (!Number.isFinite(valor) || valor < 0 || valor > 100) throw new HttpError(400, 'valor debe ser 0-100');

  const e = await estacionPorMac(mac);
  const [[act]] = await pool.query(
    'SELECT id_actuador FROM actuador WHERE id_estacion = ? AND nombre = ?', [e.id_estacion, actuador]);
  if (!act) throw new HttpError(404, `actuador desconocido: ${actuador}`);

  // Transacción: o se guarda todo (acción + estado + confirmación) o nada
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    let idUsuario = null;
    // Confirma la orden recibida por A3 (MANUAL, o AUTO cuando la app pidió volver a automático)
    if (id_comando != null) {
      const [[cmd]] = await conn.query(
        'SELECT id_usuario FROM comando_pendiente WHERE id_comando = ? AND id_actuador = ?',
        [id_comando, act.id_actuador]);
      if (!cmd) throw new HttpError(404, 'comando desconocido para ese actuador');
      idUsuario = cmd.id_usuario;
      await conn.query(
        `UPDATE comando_pendiente
            SET confirmado_en = UTC_TIMESTAMP(), entregado_en = COALESCE(entregado_en, UTC_TIMESTAMP())
          WHERE id_comando = ?`, [id_comando]);
    }

    await conn.query(
      `INSERT INTO accion (tipo_accion, valor, origen, motivo, id_usuario, id_actuador)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [accion, valor, origen, motivo ? String(motivo).slice(0, 100) : null, idUsuario, act.id_actuador]);

    await conn.query(
      `UPDATE actuador SET estado_actual = ?, valor_actual = ?, ultimo_cambio = UTC_TIMESTAMP()
        WHERE id_actuador = ?`,
      [accion === 'OFF' ? 'OFF' : 'ON', valor, act.id_actuador]);

    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }

  await marcarVivo(e.id_estacion);
  res.status(201).json({ ok: true });
}));

// A3. GET /api/comando-pendiente?mac=...
app.get('/api/comando-pendiente', ah(async (req, res) => {
  const e = await estacionPorMac(req.query.mac);
  await marcarVivo(e.id_estacion);

  const [[cmd]] = await pool.query(
    `SELECT c.id_comando, a.nombre AS actuador, c.accion, c.valor, c.motivo
       FROM comando_pendiente c
       JOIN actuador a ON a.id_actuador = c.id_actuador
      WHERE a.id_estacion = ?
        AND c.entregado_en IS NULL
        AND c.creado_en >= UTC_TIMESTAMP() - INTERVAL ? SECOND
      ORDER BY c.creado_en, c.id_comando
      LIMIT 1`, [e.id_estacion, COMANDO_TTL_SEGUNDOS]);

  if (!cmd) return res.status(204).end();

  await pool.query('UPDATE comando_pendiente SET entregado_en = UTC_TIMESTAMP() WHERE id_comando = ?', [cmd.id_comando]);
  // motivo: el firmware lo devuelve tal cual en A2 para que la bitácora diga quién o qué lo pidió
  res.json({
    id_comando: cmd.id_comando, actuador: cmd.actuador, accion: cmd.accion, valor: Number(cmd.valor),
    motivo: cmd.motivo || 'orden desde la app',
  });
}));

// A4 / B3. GET /api/config?mac=...  o  ?estacion=1
app.get('/api/config', ah(async (req, res) => {
  const e = await resolverEstacion(req);
  res.json(await leerConfig(e.id_estacion));
}));

// =====================================================================
// Parte B. Endpoints de la app
// =====================================================================

// B0. GET /api/estaciones  (la app arma las pestañas de habitaciones; si hay una sola, no las muestra)
app.get('/api/estaciones', ah(async (req, res) => {
  const [filas] = await pool.query(
    `SELECT e.id_estacion, e.nombre, h.nombre AS habitacion, h.tipo, ${SQL_EN_LINEA} AS en_linea
       FROM estacion e
       LEFT JOIN habitacion h ON h.id_habitacion = e.id_habitacion
      ORDER BY e.id_estacion`);
  res.json(filas.map((f) => ({
    id: f.id_estacion,
    nombre: f.nombre,
    habitacion: f.habitacion,
    tipo: f.tipo || 'recamara',
    online: Boolean(f.en_linea),
  })));
}));

// B1. GET /api/estado?estacion=1
app.get('/api/estado', ah(async (req, res) => {
  const e = await estacionPorId(req.query.estacion);

  // Última lectura de cada sensor
  const [filasSensores] = await pool.query(
    `SELECT s.nombre, l.valor, l.fecha_hora
       FROM sensor s
       LEFT JOIN lectura l ON l.id_lectura = (
         SELECT l2.id_lectura FROM lectura l2
          WHERE l2.id_sensor = s.id_sensor
          ORDER BY l2.fecha_hora DESC, l2.id_lectura DESC LIMIT 1)
      WHERE s.id_estacion = ?`, [e.id_estacion]);

  const sensores = { temperatura: null, luz: null, movimiento: null, ts: null };
  let ultimoTs = null;
  for (const s of filasSensores) {
    if (s.valor === null) continue;
    sensores[s.nombre] = s.nombre === 'movimiento' ? Number(s.valor) === 1 : Number(s.valor);
    if (!ultimoTs || s.fecha_hora > ultimoTs) ultimoTs = s.fecha_hora;
  }
  sensores.ts = iso(ultimoTs);

  // Última vez que se detectó a alguien (para el aviso "se apagará en N s")
  const [[pres]] = await pool.query(
    `SELECT MAX(l.fecha_hora) AS ts FROM lectura l
       JOIN sensor s ON s.id_sensor = l.id_sensor
      WHERE s.id_estacion = ? AND s.nombre = 'movimiento' AND l.valor = 1
        AND l.fecha_hora >= UTC_TIMESTAMP() - INTERVAL 1 DAY`, [e.id_estacion]);
  sensores.ultima_presencia = iso(pres && pres.ts);

  const [filasAct] = await pool.query(
    `SELECT a.id_actuador, a.nombre, a.estado_actual, a.valor_actual, a.ultimo_cambio,
            (SELECT ac.origen FROM accion ac WHERE ac.id_actuador = a.id_actuador
              ORDER BY ac.fecha_hora DESC, ac.id_accion DESC LIMIT 1) AS origen,
            (SELECT ac.motivo FROM accion ac WHERE ac.id_actuador = a.id_actuador
              ORDER BY ac.fecha_hora DESC, ac.id_accion DESC LIMIT 1) AS motivo,
            (SELECT u.nombre FROM accion ac LEFT JOIN usuario u ON u.id_usuario = ac.id_usuario
              WHERE ac.id_actuador = a.id_actuador
              ORDER BY ac.fecha_hora DESC, ac.id_accion DESC LIMIT 1) AS usuario,
            EXISTS (SELECT 1 FROM comando_pendiente c
                     WHERE c.id_actuador = a.id_actuador AND c.confirmado_en IS NULL
                       AND c.creado_en >= UTC_TIMESTAMP() - INTERVAL ? SECOND) AS pendiente
       FROM actuador a
      WHERE a.id_estacion = ?
      ORDER BY a.id_actuador`, [COMANDO_TTL_SEGUNDOS, e.id_estacion]);

  res.json({
    ahora: iso(new Date()),
    estacion: {
      id: e.id_estacion,
      nombre: e.nombre,
      online: Boolean(e.en_linea),
      ultima_conexion: iso(e.ultima_conexion),
    },
    sensores,
    actuadores: filasAct.map((a) => ({
      id: a.id_actuador,
      nombre: a.nombre,
      encendido: a.estado_actual === 'ON',
      valor: Number(a.valor_actual),
      origen: a.origen,
      motivo: a.motivo,
      usuario: a.usuario,
      ultimo_cambio: iso(a.ultimo_cambio),
      comando_pendiente: Boolean(a.pendiente),
    })),
  });
}));

// B2. POST /api/comando  { actuador: id, accion, valor? }
app.post('/api/comando', requiere('miembro'), ah(async (req, res) => {
  const { actuador, accion } = req.body || {};
  if (!Number.isInteger(actuador)) throw new HttpError(400, 'actuador debe ser el id numérico');
  if (!ACCIONES_COMANDO.includes(accion)) throw new HttpError(400, 'accion debe ser ON, OFF, REGULAR o AUTO');
  const valor = req.body.valor ?? (accion === 'OFF' ? 0 : 100);
  if (!Number.isFinite(valor) || valor < 0 || valor > 100) throw new HttpError(400, 'valor debe ser 0-100');

  const [[a]] = await pool.query(
    `SELECT a.id_actuador, ${SQL_EN_LINEA} AS en_linea
       FROM actuador a JOIN estacion e ON e.id_estacion = a.id_estacion
      WHERE a.id_actuador = ?`, [actuador]);
  if (!a) throw new HttpError(404, 'actuador desconocido');
  if (!a.en_linea) throw new HttpError(409, 'estación sin conexión');

  const [r] = await pool.query(
    `INSERT INTO comando_pendiente (id_actuador, accion, valor, id_usuario, motivo)
     VALUES (?, ?, ?, ?, 'orden desde la app')`,
    [actuador, accion, valor, req.usuario.id]);
  res.status(202).json({ id_comando: r.insertId });
}));

// B3. PUT /api/config?estacion=1  (solo se actualizan los campos enviados)
const REGLAS_CONFIG = {
  temp_max_c: { min: 15, max: 45, entero: false },
  histeresis_c: { min: 0.5, max: 5, entero: false },
  luz_min: { min: 0, max: 4095, entero: true },
  minutos_sin_mov: { min: 1, max: 120, entero: true },
  minutos_sin_mov_vent: { min: 1, max: 120, entero: true },
};

app.put('/api/config', requiere('admin'), ah(async (req, res) => {
  const e = await estacionPorId(req.query.estacion);
  const cuerpo = req.body || {};
  const sets = [];
  const params = [];

  for (const [campo, r] of Object.entries(REGLAS_CONFIG)) {
    if (cuerpo[campo] === undefined) continue;
    const v = cuerpo[campo];
    const ok = Number.isFinite(v) && v >= r.min && v <= r.max && (!r.entero || Number.isInteger(v));
    if (!ok) throw new HttpError(400, `${campo} debe estar entre ${r.min} y ${r.max}${r.entero ? ' (entero)' : ''}`);
    sets.push(`${campo} = ?`);
    params.push(v);
  }
  if (!sets.length) throw new HttpError(400, 'no se envió ningún campo válido');

  await pool.query(
    `UPDATE configuracion_estacion SET ${sets.join(', ')}, actualizado_en = UTC_TIMESTAMP()
      WHERE id_estacion = ?`, [...params, e.id_estacion]);
  res.json(await leerConfig(e.id_estacion));
}));

// B4. GET /api/lecturas?sensor=temperatura&desde=...&hasta=...&estacion=1&agregado=minuto|hora
app.get('/api/lecturas', ah(async (req, res) => {
  const sensor = req.query.sensor || 'temperatura';
  if (!SENSORES.includes(sensor)) throw new HttpError(400, 'sensor debe ser temperatura, luz o movimiento');
  const desde = parseFecha(req.query.desde, 'desde');
  const hasta = req.query.hasta ? parseFecha(req.query.hasta, 'hasta') : new Date();
  const agregado = req.query.agregado;
  if (agregado && !['minuto', 'hora'].includes(agregado)) throw new HttpError(400, 'agregado debe ser minuto u hora');

  const e = await estacionPorId(req.query.estacion);
  const [[s]] = await pool.query(
    'SELECT id_sensor FROM sensor WHERE id_estacion = ? AND nombre = ?', [e.id_estacion, sensor]);
  if (!s) throw new HttpError(404, 'sensor no encontrado en la estación');

  let datos;
  if (agregado) {
    // Promedio por minuto u hora: la gráfica queda ligera (60 puntos por hora)
    const formato = agregado === 'minuto' ? '%Y-%m-%d %H:%i:00' : '%Y-%m-%d %H:00:00';
    const [filas] = await pool.query(
      `SELECT DATE_FORMAT(fecha_hora, ?) AS t, ROUND(AVG(valor), 2) AS v
         FROM lectura
        WHERE id_sensor = ? AND fecha_hora BETWEEN ? AND ?
        GROUP BY t ORDER BY t`, [formato, s.id_sensor, desde, hasta]);
    datos = filas.map((f) => ({ ts: isoDesdeTexto(f.t), valor: Number(f.v) }));
  } else {
    const [filas] = await pool.query(
      `SELECT fecha_hora, valor FROM lectura
        WHERE id_sensor = ? AND fecha_hora BETWEEN ? AND ?
        ORDER BY fecha_hora LIMIT 5000`, [s.id_sensor, desde, hasta]);
    datos = filas.map((f) => ({ ts: iso(f.fecha_hora), valor: Number(f.valor) }));
  }
  res.json(datos);
}));

// B5. GET /api/energia?estacion=1&desde=...
// Misma lógica que la vista v_energia, pero recortando los intervalos al periodo pedido
// (una vista no recibe parámetros). Cada acción abre un intervalo hasta la siguiente.
app.get('/api/energia', requiere('miembro'), ah(async (req, res) => {
  const e = await estacionPorId(req.query.estacion);
  const ahora = new Date();
  let desde;
  if (req.query.desde) {
    desde = parseFecha(req.query.desde, 'desde');
  } else {
    desde = new Date(ahora);
    desde.setUTCHours(0, 0, 0, 0);  // hoy 00:00 UTC
  }

  const [actuadores] = await pool.query(
    'SELECT id_actuador, nombre, potencia_w FROM actuador WHERE id_estacion = ? ORDER BY id_actuador',
    [e.id_estacion]);

  const [[tarifaFila]] = await pool.query(
    `SELECT c.tarifa_kwh_mxn FROM estacion e
       LEFT JOIN habitacion h ON h.id_habitacion = e.id_habitacion
       LEFT JOIN casa c ON c.id_casa = h.id_casa
      WHERE e.id_estacion = ?`, [e.id_estacion]);
  const tarifa = Number(tarifaFila?.tarifa_kwh_mxn ?? 1.5);

  let acciones = [];
  if (actuadores.length) {
    [acciones] = await pool.query(
      `SELECT id_actuador, tipo_accion, valor, fecha_hora FROM accion
        WHERE id_actuador IN (?) AND fecha_hora <= ?
        ORDER BY id_actuador, fecha_hora, id_accion`,
      [actuadores.map((a) => a.id_actuador), ahora]);
  }

  const resultado = actuadores.map((a) => {
    const lista = acciones.filter((x) => x.id_actuador === a.id_actuador);
    const potencia = Number(a.potencia_w);
    let segundos = 0;
    let kwh = 0;
    lista.forEach((acc, i) => {
      if (acc.tipo_accion === 'OFF') return;
      const inicio = new Date(Math.max(acc.fecha_hora.getTime(), desde.getTime()));
      const finReal = lista[i + 1] ? lista[i + 1].fecha_hora : ahora;
      const fin = new Date(Math.min(finReal.getTime(), ahora.getTime()));
      const seg = (fin - inicio) / 1000;
      if (seg <= 0) return;
      segundos += seg;
      kwh += (seg / 3600) * potencia * (Number(acc.valor) / 100) / 1000;
    });
    return {
      nombre: a.nombre,
      horas_encendido: redondear(segundos / 3600, 4),
      potencia_w: potencia,
      kwh: redondear(kwh, 6),
    };
  });

  const total = resultado.reduce((s, a) => s + a.kwh, 0);
  res.json({
    desde: iso(desde),
    actuadores: resultado,
    total_kwh: redondear(total, 6),
    tarifa_kwh_mxn: tarifa,
    costo_estimado_mxn: redondear(total * tarifa, 4),
  });
}));

// =====================================================================
// Parte C. Usuarios y sesión (v1.3)
// =====================================================================

// C1. GET /api/usuarios/lista  -> nombres para el selector de "Entrar" (sin datos sensibles)
app.get('/api/usuarios/lista', ah(async (req, res) => {
  const [filas] = await pool.query(`${SQL_USUARIOS} WHERE u.activo = 1 ORDER BY u.id_usuario`);
  res.json(filas.map((u) => ({ id: u.id_usuario, nombre: u.nombre })));
}));

// C2. POST /api/login  { id_usuario, pin }  -> { token, usuario }
app.post('/api/login', ah(async (req, res) => {
  const id = Number((req.body || {}).id_usuario);
  const { pin } = req.body || {};
  validarPin(pin);

  const f = fallos.get(id);
  if (f && f.bloqueadoHasta > Date.now()) {
    throw new HttpError(429, 'demasiados intentos; espera un minuto');
  }

  const [[u]] = await pool.query(`${SQL_USUARIOS} WHERE u.id_usuario = ? AND u.activo = 1`, [id]);
  if (!u || !pinCorrecto(pin, u.password_hash)) {
    const cuenta = (f ? f.cuenta : 0) + 1;
    fallos.set(id, { cuenta, bloqueadoHasta: cuenta >= MAX_FALLOS_PIN ? Date.now() + 60000 : 0 });
    throw new HttpError(401, 'PIN incorrecto');
  }
  fallos.delete(id);

  const token = crypto.randomBytes(24).toString('hex');
  const sesion = { id: u.id_usuario, nombre: u.nombre, rol: u.rol, expira: Date.now() + SESION_HORAS * 3600 * 1000 };
  sesiones.set(token, sesion);
  res.json({ token, usuario: { id: sesion.id, nombre: sesion.nombre, rol: sesion.rol } });
}));

// C3. GET /api/sesion -> quién soy (Invitado si no hay token válido)
app.get('/api/sesion', (req, res) => {
  const u = quien(req);
  res.json({ id: u.id, nombre: u.nombre, rol: u.rol });
});

// C4. POST /api/logout
app.post('/api/logout', (req, res) => {
  const token = (req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  sesiones.delete(token);
  res.json({ ok: true });
});

// C5. GET /api/usuarios (admin)
app.get('/api/usuarios', requiere('admin'), ah(async (req, res) => {
  const [filas] = await pool.query(`${SQL_USUARIOS} ORDER BY u.id_usuario`);
  res.json(filas.map((u) => ({ id: u.id_usuario, nombre: u.nombre, rol: u.rol, activo: Boolean(u.activo) })));
}));

// C6. POST /api/usuarios (admin)  { nombre, rol, pin }
app.post('/api/usuarios', requiere('admin'), ah(async (req, res) => {
  const nombre = String((req.body || {}).nombre || '').trim().slice(0, 100);
  const { rol, pin } = req.body || {};
  if (!nombre) throw new HttpError(400, 'escribe un nombre');
  if (!ROLES.includes(rol)) throw new HttpError(400, 'rol debe ser admin, miembro o invitado');
  validarPin(pin);

  const correo = `usuario-${crypto.randomBytes(4).toString('hex')}@tecbox.local`;  // la BD exige correo único
  const [r] = await pool.query(
    'INSERT INTO usuario (nombre, correo, password_hash) VALUES (?, ?, ?)', [nombre, correo, hashPin(pin)]);
  await pool.query('INSERT INTO habita (id_casa, id_usuario, rol) VALUES (?, ?, ?)', [CASA_ID, r.insertId, rol]);
  res.status(201).json({ id: r.insertId, nombre, rol, activo: true });
}));

// C7. PUT /api/usuarios/:id (admin)  { rol?, pin?, activo? }
app.put('/api/usuarios/:id', requiere('admin'), ah(async (req, res) => {
  const id = Number(req.params.id);
  const { rol, pin, activo } = req.body || {};
  const esYo = id === req.usuario.id;
  if (esYo && ((rol && rol !== 'admin') || activo === false)) {
    throw new HttpError(400, 'no puedes quitarte a ti mismo el rol de administrador');
  }
  const [[u]] = await pool.query('SELECT id_usuario FROM usuario WHERE id_usuario = ?', [id]);
  if (!u) throw new HttpError(404, 'usuario no encontrado');

  if (rol !== undefined) {
    if (!ROLES.includes(rol)) throw new HttpError(400, 'rol debe ser admin, miembro o invitado');
    await pool.query(
      `INSERT INTO habita (id_casa, id_usuario, rol) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE rol = VALUES(rol)`, [CASA_ID, id, rol]);
  }
  if (pin !== undefined) {
    validarPin(pin);
    await pool.query('UPDATE usuario SET password_hash = ? WHERE id_usuario = ?', [hashPin(pin), id]);
  }
  if (activo !== undefined) {
    await pool.query('UPDATE usuario SET activo = ? WHERE id_usuario = ?', [activo ? 1 : 0, id]);
  }
  // Si cambió su rol o se desactivó, cerramos sus sesiones abiertas
  if (rol !== undefined || activo === false) {
    for (const [t, s] of sesiones) if (s.id === id) sesiones.delete(t);
  }
  const [[actual]] = await pool.query(`${SQL_USUARIOS} WHERE u.id_usuario = ?`, [id]);
  res.json({ id, nombre: actual.nombre, rol: actual.rol, activo: Boolean(actual.activo) });
}));

// =====================================================================
// Parte D. Casa: apagar todo, bitácora, diagnóstico (v1.3)
// =====================================================================

// D1. POST /api/apagar-todo (miembro)
app.post('/api/apagar-todo', requiere('miembro'), ah(async (req, res) => {
  const [encendidos] = await pool.query(
    `SELECT a.id_actuador, ${SQL_EN_LINEA} AS en_linea
       FROM actuador a JOIN estacion e ON e.id_estacion = a.id_estacion
      WHERE a.estado_actual = 'ON'`);
  const conLinea = encendidos.filter((a) => a.en_linea);
  for (const a of conLinea) {
    await pool.query(
      `INSERT INTO comando_pendiente (id_actuador, accion, valor, id_usuario, motivo)
       VALUES (?, 'OFF', 0, ?, 'apagar toda la casa')`, [a.id_actuador, req.usuario.id]);
  }
  res.status(202).json({ ordenes: conLinea.length, sin_conexion: encendidos.length - conLinea.length });
}));

// D2. GET /api/bitacora?estacion=1&limite=15 (miembro)
app.get('/api/bitacora', requiere('miembro'), ah(async (req, res) => {
  const e = await estacionPorId(req.query.estacion);
  const limite = Math.min(50, Math.max(1, Number(req.query.limite) || 15));
  const [filas] = await pool.query(
    `SELECT ac.fecha_hora, ac.tipo_accion, ac.origen, ac.motivo, a.nombre AS actuador, u.nombre AS usuario
       FROM accion ac
       JOIN actuador a ON a.id_actuador = ac.id_actuador
       LEFT JOIN usuario u ON u.id_usuario = ac.id_usuario
      WHERE a.id_estacion = ?
      ORDER BY ac.fecha_hora DESC, ac.id_accion DESC
      LIMIT ?`, [e.id_estacion, limite]);
  res.json(filas.map((f) => ({
    ts: iso(f.fecha_hora), actuador: f.actuador, accion: f.tipo_accion,
    origen: f.origen, motivo: f.motivo, usuario: f.usuario,
  })));
}));

// D3. GET /api/diagnostico?estacion=1 (miembro) - historia de usuario de Luis (instalador)
app.get('/api/diagnostico', requiere('miembro'), ah(async (req, res) => {
  const e = await estacionPorId(req.query.estacion);
  const [sensores] = await pool.query(
    `SELECT s.nombre, s.pin, t.modelo, l.valor, l.fecha_hora,
            TIMESTAMPDIFF(SECOND, l.fecha_hora, UTC_TIMESTAMP()) AS segundos
       FROM sensor s
       JOIN tipo_sensor t ON t.id_tipo_sensor = s.id_tipo_sensor
       LEFT JOIN lectura l ON l.id_lectura = (
         SELECT l2.id_lectura FROM lectura l2 WHERE l2.id_sensor = s.id_sensor
          ORDER BY l2.fecha_hora DESC, l2.id_lectura DESC LIMIT 1)
      WHERE s.id_estacion = ?
      ORDER BY s.id_sensor`, [e.id_estacion]);

  const estadoSensor = (s) => {
    if (!e.en_linea) return 'sin_conexion';
    if (s.fecha_hora === null) return 'sin_datos';
    return s.segundos > ONLINE_SEGUNDOS ? 'no_responde' : 'ok';
  };
  res.json({
    estacion: {
      id: e.id_estacion, nombre: e.nombre, mac: e.mac_address, firmware: e.firmware_version,
      online: Boolean(e.en_linea), ultima_conexion: iso(e.ultima_conexion),
    },
    sensores: sensores.map((s) => ({
      nombre: s.nombre, modelo: s.modelo, pin: s.pin, estado: estadoSensor(s),
      ultima_lectura: iso(s.fecha_hora), valor: s.valor === null ? null : Number(s.valor),
    })),
  });
}));

// =====================================================================
// Parte E. Rutinas por horario (v1.3, solo administradores)
// Las ejecuta el servidor con la hora local de la laptop. Si el Wi-Fi
// se cae, la rutina no llega, pero la automatización local sigue.
// =====================================================================
const REGEX_HORA = /^([01]\d|2[0-3]):[0-5]\d$/;

app.get('/api/rutinas', requiere('admin'), ah(async (req, res) => {
  const [filas] = await pool.query(
    `SELECT r.id_rutina, r.nombre, r.id_estacion, h.nombre AS habitacion, r.id_actuador, a.nombre AS actuador,
            r.accion, TIME_FORMAT(r.hora, '%H:%i') AS hora, r.dias, r.activa, r.ultima_ejecucion
       FROM rutina r
       JOIN estacion e ON e.id_estacion = r.id_estacion
       LEFT JOIN habitacion h ON h.id_habitacion = e.id_habitacion
       LEFT JOIN actuador a ON a.id_actuador = r.id_actuador
      ORDER BY r.hora, r.id_rutina`);
  res.json(filas.map((r) => ({
    id: r.id_rutina, nombre: r.nombre, estacion: r.id_estacion, habitacion: r.habitacion,
    id_actuador: r.id_actuador, actuador: r.actuador, accion: r.accion, hora: r.hora,
    dias: r.dias.split(',').map(Number), activa: Boolean(r.activa), ultima_ejecucion: iso(r.ultima_ejecucion),
  })));
}));

// { nombre, estacion, id_actuador (null = todos), accion: ON|OFF, hora: "23:00", dias: [0..6] (0 = domingo) }
app.post('/api/rutinas', requiere('admin'), ah(async (req, res) => {
  const b = req.body || {};
  const nombre = String(b.nombre || '').trim().slice(0, 60);
  if (!nombre) throw new HttpError(400, 'escribe un nombre para la rutina');
  if (!['ON', 'OFF'].includes(b.accion)) throw new HttpError(400, 'accion debe ser ON u OFF');
  if (!REGEX_HORA.test(String(b.hora))) throw new HttpError(400, 'hora debe tener formato HH:MM');
  const dias = Array.isArray(b.dias) ? [...new Set(b.dias.map(Number))].filter((d) => d >= 0 && d <= 6) : [];
  if (!dias.length) throw new HttpError(400, 'elige al menos un día');
  const e = await estacionPorId(b.estacion);
  let idActuador = null;
  if (b.id_actuador != null) {
    const [[a]] = await pool.query(
      'SELECT id_actuador FROM actuador WHERE id_actuador = ? AND id_estacion = ?', [b.id_actuador, e.id_estacion]);
    if (!a) throw new HttpError(404, 'ese aparato no está en la habitación elegida');
    idActuador = a.id_actuador;
  }
  const [r] = await pool.query(
    `INSERT INTO rutina (nombre, id_estacion, id_actuador, accion, hora, dias, creado_por)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [nombre, e.id_estacion, idActuador, b.accion, b.hora, dias.sort().join(','), req.usuario.id]);
  res.status(201).json({ id: r.insertId });
}));

app.put('/api/rutinas/:id', requiere('admin'), ah(async (req, res) => {
  const activa = (req.body || {}).activa;
  if (typeof activa !== 'boolean') throw new HttpError(400, 'activa debe ser true o false');
  const [r] = await pool.query('UPDATE rutina SET activa = ? WHERE id_rutina = ?', [activa ? 1 : 0, req.params.id]);
  if (!r.affectedRows) throw new HttpError(404, 'rutina no encontrada');
  res.json({ ok: true });
}));

app.delete('/api/rutinas/:id', requiere('admin'), ah(async (req, res) => {
  const [r] = await pool.query('DELETE FROM rutina WHERE id_rutina = ?', [req.params.id]);
  if (!r.affectedRows) throw new HttpError(404, 'rutina no encontrada');
  res.json({ ok: true });
}));

const dosDigitos = (n) => String(n).padStart(2, '0');

async function ejecutarRutinas() {
  const ahora = new Date();   // hora local de la laptop
  const hhmm = `${dosDigitos(ahora.getHours())}:${dosDigitos(ahora.getMinutes())}`;
  const [rutinas] = await pool.query(
    `SELECT * FROM rutina
      WHERE activa = 1 AND TIME_FORMAT(hora, '%H:%i') = ?
        AND (ultima_ejecucion IS NULL OR ultima_ejecucion < UTC_TIMESTAMP() - INTERVAL 90 SECOND)`, [hhmm]);

  for (const r of rutinas) {
    if (!r.dias.split(',').map(Number).includes(ahora.getDay())) continue;
    const [aparatos] = await pool.query(
      `SELECT id_actuador FROM actuador
        WHERE id_estacion = ? AND (? IS NULL OR id_actuador = ?) AND estado_actual <> ?`,
      [r.id_estacion, r.id_actuador, r.id_actuador, r.accion]);
    for (const a of aparatos) {
      await pool.query(
        `INSERT INTO comando_pendiente (id_actuador, accion, valor, id_usuario, motivo)
         VALUES (?, ?, ?, ?, ?)`,
        [a.id_actuador, r.accion, r.accion === 'OFF' ? 0 : 100, r.creado_por, `rutina: ${r.nombre}`.slice(0, 100)]);
    }
    await pool.query('UPDATE rutina SET ultima_ejecucion = UTC_TIMESTAMP() WHERE id_rutina = ?', [r.id_rutina]);
    console.log(`[rutina] "${r.nombre}" ejecutada: ${aparatos.length} orden(es)`);
  }
}

// ---------------------------------------------------------------------
// Errores
// ---------------------------------------------------------------------
app.use('/api', (req, res) => res.status(404).json({ error: 'ruta no encontrada' }));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'JSON inválido' });
  if (err.status) return res.status(err.status).json({ error: err.message });
  console.error(err);
  res.status(500).json({ error: 'error interno del servidor' });
});

// ---------------------------------------------------------------------
// Watchdog: si una estación deja de reportar, se marca offline y se
// registra OFF en sus actuadores encendidos (con la hora de su última
// conexión) para que el cálculo de kWh no cuente horas fantasma.
// ---------------------------------------------------------------------
async function watchdog() {
  const [caidas] = await pool.query(
    `SELECT id_estacion, ultima_conexion FROM estacion
      WHERE estado = 'online'
        AND (ultima_conexion IS NULL
             OR TIMESTAMPDIFF(SECOND, ultima_conexion, UTC_TIMESTAMP()) >= ?)`, [ONLINE_SEGUNDOS]);

  for (const est of caidas) {
    const momento = est.ultima_conexion || new Date();
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [encendidos] = await conn.query(
        "SELECT id_actuador FROM actuador WHERE id_estacion = ? AND estado_actual = 'ON'", [est.id_estacion]);
      for (const a of encendidos) {
        await conn.query(
          `INSERT INTO accion (tipo_accion, valor, origen, motivo, fecha_hora, id_actuador)
           VALUES ('OFF', 0, 'AUTO', 'estación sin conexión', ?, ?)`, [momento, a.id_actuador]);
      }
      await conn.query(
        `UPDATE actuador SET estado_actual = 'OFF', valor_actual = 0, ultimo_cambio = ?
          WHERE id_estacion = ? AND estado_actual = 'ON'`, [momento, est.id_estacion]);
      await conn.query("UPDATE estacion SET estado = 'offline' WHERE id_estacion = ?", [est.id_estacion]);
      await conn.commit();
      console.log(`[watchdog] estación ${est.id_estacion} offline; ${encendidos.length} actuador(es) marcados OFF`);
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }
}

// ---------------------------------------------------------------------
// Arranque
// ---------------------------------------------------------------------
async function iniciar() {
  try {
    await pool.query('SELECT 1');
    console.log(`MySQL conectado (base de datos: ${process.env.DB_NAME || 'casa_inteligente'})`);
  } catch (err) {
    console.error('No se pudo conectar a MySQL. ¿Está encendido en XAMPP? ¿Son correctos los datos de .env?');
    console.error(err.message);
    process.exit(1);
  }

  setInterval(() => watchdog().catch((err) => console.error('[watchdog]', err.message)), WATCHDOG_MS);
  setInterval(() => ejecutarRutinas().catch((err) => console.error('[rutinas]', err.message)), RUTINAS_MS);

  // 0.0.0.0 = escucha en todas las interfaces, para que el ESP32 y el teléfono lleguen por Wi-Fi
  app.listen(PORT, '0.0.0.0', () => {
    const ips = Object.values(os.networkInterfaces()).flat()
      .filter((i) => i && (i.family === 'IPv4' || i.family === 4) && !i.internal)
      .map((i) => i.address);
    console.log(`TECbox backend escuchando en http://localhost:${PORT}`);
    ips.forEach((ip) => console.log(`  En la red local (ESP32 / teléfono): http://${ip}:${PORT}`));
  });
}

iniciar();
