// =====================================================================
// TECbox - Habitación isométrica animada (SVG, sin librerías)
// Escena.dibujar(svg, tipo, tema)   -> arma la habitación (recamara | sala | cocina)
// Escena.actualizar(svg, estado)    -> prende/apaga foco y ventilador, oscuridad y presencia
// La animación la hace CSS (clases en el <svg>): luz-on, vent-on, presente, oscuro.
// =====================================================================
(function () {
  'use strict';

  // Proyección isométrica: (x, y, z) en "unidades de habitación" -> pixeles
  // El piso mide 10 x 10 y las paredes 7 de alto.
  const S = 17, CX = 175, CY = 128;
  const P = (x, y, z) => [CX + (x - y) * 0.866 * S, CY + (x + y) * 0.5 * S - z * S];
  const puntos = (...ps) => ps.map((p) => P(...p).map((n) => n.toFixed(1)).join(',')).join(' ');

  // Colores pastel, estilo app de casa inteligente
  const PALETAS = {
    dia: {
      paredI: '#F3F5F9', paredD: '#E6EBF2', canto: '#FFFFFF', piso: '#EBDDC8', losa: '#D9C7AC',
      madera: '#DDA56C', tela: '#93B6EA', cama: '#FFFFFF', blanco: '#FFFFFF', metal: '#B9C3D0',
      planta: '#6CC59B', acento: '#FFC53D', tapete: '#CDEBDD', pantalla: '#3B4656',
      cieloClaro: '#BFE3FF', cieloOscuro: '#3A4C78', persona: '#5B6B80',
    },
    noche: {
      paredI: '#2B3546', paredD: '#242D3C', canto: '#3A4659', piso: '#3B3630', losa: '#2E2A25',
      madera: '#7C5C40', tela: '#4A6894', cama: '#8D96A5', blanco: '#8D96A5', metal: '#6D7889',
      planta: '#3F8A68', acento: '#C99A2E', tapete: '#2F4A42', pantalla: '#10151C',
      cieloClaro: '#4F6FA3', cieloOscuro: '#141C30', persona: '#D0DAE6',
    },
  };

  function oscurecer(hex, k) {
    const n = parseInt(hex.slice(1), 16);
    const f = (v) => Math.round(v * (1 - k)).toString(16).padStart(2, '0');
    return `#${f((n >> 16) & 255)}${f((n >> 8) & 255)}${f(n & 255)}`;
  }

  // Caja isométrica: se ven la tapa, la cara frontal izquierda (y+d) y la frontal derecha (x+w)
  function caja(x, y, z, w, d, h, color, caras) {
    const [tapa, izq, der] = caras || [color, oscurecer(color, 0.12), oscurecer(color, 0.24)];
    return `<polygon points="${puntos([x, y + d, z], [x + w, y + d, z], [x + w, y + d, z + h], [x, y + d, z + h])}" fill="${izq}"/>`
      + `<polygon points="${puntos([x + w, y, z], [x + w, y + d, z], [x + w, y + d, z + h], [x + w, y, z + h])}" fill="${der}"/>`
      + `<polygon points="${puntos([x, y, z + h], [x + w, y, z + h], [x + w, y + d, z + h], [x, y + d, z + h])}" fill="${tapa}"/>`;
  }

  // ---------------- Muebles por tipo de habitación ----------------
  const MUEBLES = {
    recamara: (c) =>
      caja(2.2, 6.6, 0, 4.2, 3.0, 0.05, c.tapete)
      + caja(0.4, 0.15, 0, 4.4, 0.35, 3.0, c.madera)                     // cabecera
      + caja(0.4, 0.5, 0, 4.4, 5.8, 0.9, c.madera)                       // base
      + caja(0.5, 0.6, 0.9, 4.2, 5.6, 0.6, c.cama)                       // colchón
      + caja(0.9, 0.8, 1.5, 3.4, 1.1, 0.35, c.blanco)                    // almohada
      + caja(0.5, 3.0, 1.5, 4.2, 3.2, 0.14, c.tela)                      // cobija
      + caja(5.4, 0.3, 0, 1.6, 1.4, 1.8, c.madera)                       // buró
      + caja(5.8, 0.6, 1.8, 0.8, 0.6, 0.25, c.acento)                    // libro
      + `<polygon points="${puntos([7.2, 0, 3.4], [9.4, 0, 3.4], [9.4, 0, 5.4], [7.2, 0, 5.4])}" fill="${c.acento}" stroke="${c.canto}" stroke-width="3"/>`,

    sala: (c) =>
      caja(2.6, 3.2, 0, 5.4, 4.6, 0.05, c.tapete)
      + caja(4.0, 0.3, 0, 4.8, 1.2, 1.2, c.madera)                       // mueble TV
      + caja(4.6, 0.4, 1.2, 3.6, 0.25, 2.1, c.pantalla)                  // TV
      + caja(8.9, 0.6, 0, 0.9, 0.9, 1.0, c.blanco)                       // maceta
      + caja(0.3, 1.7, 0, 2.5, 0.5, 1.7, c.tela)                         // brazo
      + caja(0.3, 2.2, 0, 2.5, 5.2, 1.0, c.tela)                         // asiento
      + caja(0.3, 2.2, 1.0, 0.7, 5.2, 1.6, oscurecer(c.tela, 0.06))      // respaldo
      + caja(0.3, 7.4, 0, 2.5, 0.5, 1.7, c.tela)                         // brazo
      + caja(4.0, 4.4, 0, 2.4, 2.4, 0.9, c.madera)                       // mesa de centro
      + (() => { // hojas de la planta
        const [px, py] = P(9.35, 1.05, 1.0);
        return `<g fill="${c.planta}"><circle cx="${px}" cy="${py - 10}" r="11"/><circle cx="${px - 9}" cy="${py - 4}" r="8"/>`
          + `<circle cx="${px + 9}" cy="${py - 5}" r="8"/><circle cx="${px + 1}" cy="${py - 22}" r="8"/></g>`;
      })(),

    cocina: (c) =>
      caja(1.0, 0.2, 4.6, 6.2, 1.0, 1.6, c.blanco)                       // alacenas
      + caja(0.3, 0.3, 0, 8.2, 1.6, 2.4, c.blanco)                       // cajones
      + caja(0.3, 0.3, 2.4, 8.2, 1.7, 0.15, c.madera)                    // cubierta
      + caja(3.6, 0.5, 2.55, 1.6, 1.0, 0.12, c.metal)                    // tarja
      + caja(0.3, 2.3, 0, 1.9, 1.9, 5.2, c.metal)                        // refri
      + caja(4.0, 4.6, 0, 3.2, 1.8, 2.0, c.madera)                       // isla
      + caja(4.4, 6.9, 0, 0.7, 0.7, 1.4, c.metal)                        // banco
      + caja(6.2, 6.9, 0, 0.7, 0.7, 1.4, c.metal),                       // banco
  };

  // ---------------- Escena completa ----------------
  function dibujar(svg, tipo, tema) {
    const c = PALETAS[tema] || PALETAS.dia;
    const muebles = MUEBLES[tipo] || MUEBLES.recamara;
    svg.style.setProperty('--cielo-claro', c.cieloClaro);
    svg.style.setProperty('--cielo-oscuro', c.cieloOscuro);

    // Foco colgante sobre el centro
    const [ax, ay] = P(5, 5, 7);
    const [bx, by] = P(5, 5, 5.4);
    const [fx, fy] = P(5, 5, 0);
    const rx = 3.4 * S * 1.225, ry = 3.4 * S * 0.707;   // círculo de radio 3.4 visto en isométrico

    // Ventilador de pie
    const [vx, vy] = P(8.3, 6.6, 0);
    const [hx, hy] = P(8.3, 6.6, 2.7);

    // Persona (aparece si el sensor detecta a alguien)
    const [px, py] = P(2.8, 8.6, 0);

    // Silueta completa de la habitación (para la capa de oscuridad)
    const silueta = puntos([-0.4, 10, 7], [-0.4, -0.4, 7], [10, -0.4, 7], [10, -0.4, -0.4], [10, 10, -0.4], [-0.4, 10, -0.4]);

    svg.innerHTML = `
      <defs>
        <linearGradient id="gCono" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stop-color="#FFD978" stop-opacity=".55"/>
          <stop offset="1" stop-color="#FFD978" stop-opacity="0"/>
        </linearGradient>
        <radialGradient id="gHalo">
          <stop offset="0" stop-color="#FFE7A3" stop-opacity=".95"/>
          <stop offset="1" stop-color="#FFE7A3" stop-opacity="0"/>
        </radialGradient>
        <radialGradient id="gCharco">
          <stop offset="0" stop-color="#FFE29A" stop-opacity=".45"/>
          <stop offset="1" stop-color="#FFE29A" stop-opacity="0"/>
        </radialGradient>
      </defs>

      <!-- Paredes con grosor y piso -->
      ${caja(0, -0.4, 0, 10, 0.4, 7, c.paredD, [c.canto, c.paredD, oscurecer(c.paredD, 0.2)])}
      ${caja(-0.4, 0, 0, 0.4, 10, 7, c.paredI, [c.canto, oscurecer(c.paredI, 0.2), c.paredI])}
      ${caja(-0.4, -0.4, -0.4, 10.4, 10.4, 0.4, c.piso, [c.piso, c.losa, oscurecer(c.losa, 0.12)])}

      <!-- Ventana: el cielo cambia con la lectura de la LDR -->
      <polygon class="cielo" points="${puntos([0, 2.4, 2.8], [0, 5.6, 2.8], [0, 5.6, 5.5], [0, 2.4, 5.5])}"
               stroke="${c.canto}" stroke-width="4" stroke-linejoin="round"/>
      <polyline points="${puntos([0, 4, 2.8], [0, 4, 5.5])}" stroke="${c.canto}" stroke-width="3" fill="none"/>

      ${muebles(c)}

      <!-- Ventilador -->
      <g class="ventilador">
        <ellipse cx="${vx}" cy="${vy}" rx="15" ry="6" fill="${oscurecer(c.metal, 0.25)}"/>
        <line x1="${vx}" y1="${vy}" x2="${hx}" y2="${hy}" stroke="${oscurecer(c.metal, 0.2)}" stroke-width="4" stroke-linecap="round"/>
        <circle cx="${hx}" cy="${hy}" r="19" fill="${c.blanco}" fill-opacity=".35" stroke="${c.metal}" stroke-width="2.5"/>
        <g class="aspas" fill="${c.metal}" style="transform-origin:${hx.toFixed(1)}px ${hy.toFixed(1)}px">
          <ellipse cx="${hx}" cy="${hy - 9}" rx="5" ry="9"/>
          <ellipse cx="${hx}" cy="${hy - 9}" rx="5" ry="9" transform="rotate(120 ${hx} ${hy})"/>
          <ellipse cx="${hx}" cy="${hy - 9}" rx="5" ry="9" transform="rotate(240 ${hx} ${hy})"/>
        </g>
        <circle cx="${hx}" cy="${hy}" r="4" fill="${oscurecer(c.metal, 0.3)}"/>
        <g class="aire" stroke="${c.metal}" stroke-width="2" stroke-linecap="round" fill="none">
          <path d="M${hx - 26} ${hy - 8} q-10 -4 -22 0"/>
          <path d="M${hx - 28} ${hy + 2} q-12 -4 -26 0"/>
          <path d="M${hx - 26} ${hy + 12} q-10 -4 -22 0"/>
        </g>
      </g>

      <!-- Persona -->
      <g class="persona" fill="${c.persona}">
        <circle cx="${px}" cy="${py - 58}" r="7.5"/>
        <rect x="${px - 8}" y="${py - 48}" width="16" height="26" rx="7"/>
        <rect x="${px - 7}" y="${py - 26}" width="6" height="24" rx="3"/>
        <rect x="${px + 1}" y="${py - 26}" width="6" height="24" rx="3"/>
      </g>

      <!-- Oscuridad de la habitación (según la LDR) -->
      <polygon class="sombra" points="${silueta}" fill="#0B1426"/>

      <!-- Luz del foco: cono, charco en el piso y halo -->
      <g class="luz">
        <polygon points="${bx - 9},${by + 6} ${bx + 9},${by + 6} ${fx + rx},${fy} ${fx - rx},${fy}" fill="url(#gCono)"/>
        <ellipse cx="${fx}" cy="${fy}" rx="${rx}" ry="${ry}" fill="url(#gCharco)"/>
        <circle cx="${bx}" cy="${by + 8}" r="30" fill="url(#gHalo)"/>
      </g>

      <!-- Foco colgante -->
      <line x1="${ax}" y1="${ay}" x2="${bx}" y2="${by}" stroke="${oscurecer(c.metal, 0.35)}" stroke-width="1.5"/>
      <polygon points="${bx - 4},${by} ${bx + 4},${by} ${bx + 10},${by + 9} ${bx - 10},${by + 9}" fill="${oscurecer(c.metal, 0.3)}"/>
      <circle class="bulbo" cx="${bx}" cy="${by + 11}" r="4.5"/>`;
  }

  function actualizar(svg, e) {
    svg.classList.toggle('luz-on', Boolean(e.luzEncendida));
    svg.classList.toggle('vent-on', Boolean(e.ventiladorEncendido));
    svg.classList.toggle('presente', Boolean(e.presencia));
    svg.classList.toggle('oscuro', Boolean(e.oscuro));
  }

  window.Escena = { dibujar, actualizar };
}());
