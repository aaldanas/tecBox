// =====================================================================
// TECbox - Simulador de la caja (Recámara)
// Hace exactamente lo que hará el firmware del NodeMCU:
//   - manda lecturas cada 5 s                     (A1)
//   - aplica la automatización y reporta cambios  (A2, origen AUTO)
//   - pregunta por órdenes manuales cada 2 s      (A3 -> A2, origen MANUAL)
//   - relee los umbrales cada 30 s                (A4)
// Sirve para desarrollar la app sin hardware y como PLAN B de la demo.
// Uso (con el servidor corriendo en otra terminal):  npm run simular
// Ctrl + C para detenerlo.
// =====================================================================
const BASE = process.env.BASE || 'http://localhost:3000';
const MANUAL_MS = 5 * 60 * 1000;   // una orden manual manda 5 min antes de que AUTO vuelva a actuar

const CAJAS = [
  // Una sola habitación. Para simular otra, agrega una línea con su MAC (debe existir en la tabla estacion).
  { mac: 'AA:BB:CC:11:22:33', nombre: 'Recámara', temp: 27.2, fase: 0 },
].map((c) => ({
  ...c,
  luz: 500,
  presencia: true,
  ultimaPresencia: Date.now(),
  act: { led: false, ventilador: false },
  manualHasta: { led: 0, ventilador: 0 },
  cfg: { temp_max_c: 28, histeresis_c: 1.5, luz_min: 300, minutos_sin_mov: 1 },
  registrada: true,
}));

async function api(metodo, ruta, cuerpo) {
  const r = await fetch(BASE + ruta, {
    method: metodo,
    headers: { 'Content-Type': 'application/json' },
    body: cuerpo ? JSON.stringify(cuerpo) : undefined,
  });
  const texto = await r.text();
  return { status: r.status, datos: texto ? JSON.parse(texto) : null };
}

const hora = () => new Date().toLocaleTimeString('es-MX');

async function reportar(c, actuador, encender, origen, motivo, idComando = null) {
  c.act[actuador] = encender;
  await api('POST', '/api/acciones', {
    mac: c.mac, actuador, accion: encender ? 'ON' : 'OFF', valor: encender ? 100 : 0,
    origen, motivo, id_comando: idComando,
  });
  console.log(`${hora()} [${c.nombre}] ${actuador} -> ${encender ? 'ON' : 'OFF'} (${origen}: ${motivo})`);
}

function simularSensores(c) {
  const t = Date.now() / 1000;
  // Presencia: cambia de vez en cuando
  if (Math.random() < 0.08) c.presencia = !c.presencia;
  if (c.presencia) c.ultimaPresencia = Date.now();
  // Luz: sube y baja lento (cruza el umbral cada ~1-2 min) + ruido
  c.luz = Math.round(Math.min(1023, Math.max(0, 380 + 250 * Math.sin(t / 45 + c.fase) + (Math.random() - 0.5) * 40)));
  // Temperatura: sube sola; baja si el ventilador está encendido
  c.temp += c.act.ventilador ? -0.15 : 0.07;
  c.temp += (Math.random() - 0.5) * 0.1;
  c.temp = Math.min(33, Math.max(22, c.temp));
}

// Las mismas reglas que la tabla de contrato-api.md
async function automatizar(c) {
  const ahora = Date.now();
  const cfg = c.cfg;
  const sinPresencia = ahora - c.ultimaPresencia >= cfg.minutos_sin_mov * 60 * 1000;
  const libre = (a) => ahora >= c.manualHasta[a];

  if (libre('led')) {
    if (!c.act.led && c.presencia && c.luz < cfg.luz_min) {
      await reportar(c, 'led', true, 'AUTO', 'poca luz y movimiento');
    } else if (c.act.led && sinPresencia) {
      await reportar(c, 'led', false, 'AUTO', 'sin movimiento');
    }
  }

  if (libre('ventilador')) {
    if (!c.act.ventilador && c.presencia && c.temp >= cfg.temp_max_c) {
      await reportar(c, 'ventilador', true, 'AUTO', 'temp>max y movimiento');
    } else if (c.act.ventilador && sinPresencia) {
      await reportar(c, 'ventilador', false, 'AUTO', 'sin movimiento');
    } else if (c.act.ventilador && c.temp <= cfg.temp_max_c - cfg.histeresis_c) {
      await reportar(c, 'ventilador', false, 'AUTO', 'temperatura normal (histéresis)');
    }
  }
}

async function cicloLecturas() {
  for (const c of CAJAS) {
    simularSensores(c);
    const r = await api('POST', '/api/lecturas', {
      mac: c.mac, temperatura: Number(c.temp.toFixed(1)), luz: c.luz, movimiento: c.presencia, firmware: 'simulador',
    });
    if (r.status === 404) {
      if (c.registrada) console.log(`[${c.nombre}] La MAC ${c.mac} no está en la BD. Revisa la tabla 'estacion' (o ajustes_hardware.sql).`);
      c.registrada = false;
      continue;
    }
    c.registrada = true;
    await automatizar(c);
  }
}

async function cicloComandos() {
  for (const c of CAJAS) {
    if (!c.registrada) continue;
    const r = await api('GET', `/api/comando-pendiente?mac=${c.mac}`);
    if (r.status !== 200) continue;
    const { id_comando: idComando, actuador, accion } = r.datos;
    const motivo = r.datos.motivo || 'orden desde la app';   // el firmware lo devuelve tal cual
    if (accion === 'AUTO') {
      // La app pidió volver a automático: se libera el modo manual y se confirma
      c.manualHasta[actuador] = 0;
      await reportar(c, actuador, c.act[actuador], 'AUTO', 'regresó a automático', idComando);
    } else {
      c.manualHasta[actuador] = Date.now() + MANUAL_MS;
      await reportar(c, actuador, accion !== 'OFF', 'MANUAL', motivo, idComando);
    }
  }
}

async function cicloConfig() {
  for (const c of CAJAS) {
    const r = await api('GET', `/api/config?mac=${c.mac}`);
    if (r.status === 200) c.cfg = r.datos;
  }
}

// Repite fn cada ms sin que dos vueltas se encimen
function cada(ms, fn) {
  const vuelta = async () => {
    try {
      await fn();
    } catch (err) {
      console.log(`${hora()} Servidor no disponible (${err.message}). ¿Está corriendo "npm start"?`);
    }
    setTimeout(vuelta, ms);
  };
  vuelta();
}

console.log(`Simulador TECbox -> ${BASE}  (Ctrl + C para detener)`);
cada(30000, cicloConfig);
cada(5000, cicloLecturas);
cada(2000, cicloComandos);
