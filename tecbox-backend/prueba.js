// Prueba de punta a punta del backend (simula al ESP32 y a la app).
// Uso: con el servidor corriendo en otra terminal ->  npm run prueba
// Funciona igual en Windows, Mac y Linux (Node 18+ trae fetch).
const BASE = process.env.BASE || 'http://localhost:3000';
const MAC = 'AA:BB:CC:11:22:33';   // la del seed de schema.sql

let token = '';   // se llena al entrar como Carmen (Administradora)

async function llamar(metodo, ruta, cuerpo) {
  const r = await fetch(BASE + ruta, {
    method: metodo,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: cuerpo ? JSON.stringify(cuerpo) : undefined,
  });
  const texto = await r.text();
  let datos = null;
  try { datos = texto ? JSON.parse(texto) : null; } catch { datos = texto; }
  console.log(`\n${metodo} ${ruta} -> ${r.status}`);
  if (datos) console.log(JSON.stringify(datos, null, 2));
  return { status: r.status, datos };
}

(async () => {
  console.log('--- Sin PIN (Invitado): mandar una orden debe dar 401 ---');
  await llamar('POST', '/api/comando', { actuador: 2, accion: 'ON' });

  console.log('\n--- Entrar como Carmen, PIN 1234 (C2) ---');
  const login = await llamar('POST', '/api/login', { id_usuario: 1, pin: '1234' });
  token = login.datos && login.datos.token;

  console.log('\n--- ESP32: envía lectura (A1) ---');
  await llamar('POST', '/api/lecturas', { mac: MAC, temperatura: 29.5, luz: 340, movimiento: true });

  console.log('\n--- ESP32: reporta LED encendido por automatización (A2, AUTO) ---');
  await llamar('POST', '/api/acciones', {
    mac: MAC, actuador: 'led', accion: 'ON', valor: 100, origen: 'AUTO', motivo: 'poca luz y movimiento',
  });

  console.log('\n--- App: manda encender el ventilador (B2) ---');
  await llamar('POST', '/api/comando', { actuador: 2, accion: 'ON' });

  console.log('\n--- App: estado mientras la orden está pendiente (B1, ventilador debe decir comando_pendiente: true) ---');
  await llamar('GET', '/api/estado?estacion=1');

  console.log('\n--- ESP32: recoge la orden (A3) y la confirma (A2, MANUAL) ---');
  const p = await llamar('GET', `/api/comando-pendiente?mac=${MAC}`);
  if (p.status === 200) {
    await llamar('POST', '/api/acciones', {
      mac: MAC, actuador: p.datos.actuador, accion: p.datos.accion, valor: p.datos.valor,
      origen: 'MANUAL', id_comando: p.datos.id_comando,
    });
  }

  console.log('\n--- App: estado final (B1) ---');
  await llamar('GET', '/api/estado?estacion=1');

  console.log('\n--- Umbrales (A4/B3) ---');
  await llamar('GET', `/api/config?mac=${MAC}`);
  await llamar('PUT', '/api/config?estacion=1', { minutos_sin_mov: 1 });

  console.log('\n--- Historial y energía (B4, B5) ---');
  const desde = new Date(Date.now() - 3600 * 1000).toISOString();
  await llamar('GET', `/api/lecturas?sensor=temperatura&desde=${desde}&estacion=1&agregado=minuto`);
  await llamar('GET', '/api/energia?estacion=1');

  console.log('\n--- Bitácora y diagnóstico (D2, D3) ---');
  await llamar('GET', '/api/bitacora?estacion=1&limite=5');
  await llamar('GET', '/api/diagnostico?estacion=1');

  console.log('\n--- Error esperado: MAC desconocida (404) ---');
  await llamar('POST', '/api/lecturas', { mac: '00:00:00:00:00:00', temperatura: 20, luz: 100, movimiento: false });
})().catch((err) => {
  console.error('\nNo se pudo conectar. ¿Está corriendo "node server.js" en otra terminal?', err.message);
  process.exit(1);
});
