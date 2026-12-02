# TECbox

Sistema IoT para usar mejor la energía en casa, alineado al **ODS 7 (Energía asequible y no contaminante)**.

Una estación **NodeMCU (ESP8266)** en la habitación mide temperatura, luz y presencia, y decide sola cuándo encender o apagar el **foco** y el **ventilador**. Lo hace de forma local, así que sigue funcionando aunque se caiga el Wi-Fi. Además envía los datos a un servidor en la laptop, y una **app web** en el teléfono permite verlos y controlar los aparatos. Los botones físicos funcionan siempre: la app complementa, no reemplaza.

Reto de **Implementación de Internet de las Cosas**, Tecnológico de Monterrey, Grupo 509.

---

## Arquitectura

```
[ NodeMCU + sensores ] --HTTP (Wi-Fi)--> [ Servidor Node.js ] --SQL--> [ MySQL ]
        firmware                              backend                      BD
                                                 ^
                                                 | HTTP (polling cada 2 s)
                                          [ App web en el teléfono ]
```

- **El NodeMCU nunca escribe directo en la base de datos**: todo pasa por el backend.
- **La automatización vive en la placa**, con `millis()` e histéresis. El servidor guarda, calcula y reparte órdenes.
- **Comunicación HTTP con polling**: la placa manda lecturas cada 5 s y pregunta por órdenes cada 2 s. Se eligió así por simplicidad; MQTT queda como mejora futura.
- **Todo corre en una laptop dentro de la red local**, sin nube.

## Qué hace

| Función | Detalle |
|---|---|
| Automatización local | Oscuro + hay alguien → foco. Calor + hay alguien → ventilador (con histéresis). Nadie durante N minutos → apaga todo |
| Botones físicos | Prenden y apagan cada aparato; una orden manual manda 5 minutos sobre la automatización |
| App web | Habitación animada, control de aparatos, aviso "¿Sigues ahí?" antes de apagar, tema día/noche según la hora, tamaño de letra ajustable |
| Usuarios con PIN | Administrador (todo), Miembro (usa aparatos y ve la actividad) e Invitado (solo ve) |
| Rutinas | Por horario, por ejemplo "Lunes a viernes a las 23:00, apagar todo" |
| Energía | Horas encendido × potencia → **kWh** y costo estimado en pesos |
| Registro | Cada acción se guarda con origen **AUTO** o **MANUAL**, quién la hizo y por qué |
| Diagnóstico | Indica si algún sensor dejó de responder |

## Estructura del repositorio

```
backend/
  server.js               API REST (Express + mysql2)
  public/                 App web (HTML, CSS y JS sin dependencias externas)
  simulador.js            Simula la placa para probar sin hardware
  prueba.js               Prueba de punta a punta de la API
  migracion_v1_3.sql      Usuarios, rutinas y tipo de habitación
  ajustes_hardware.sql    MAC y potencias reales del hardware
  .env.example            Plantilla de configuración (el .env real no se sube)
firmware/
  tecbox/tecbox.ino       Programa del NodeMCU
  tecbox/secrets.h.example  Plantilla de Wi-Fi e IP del servidor (secrets.h no se sube)
docs/                     Documentación, contrato de la API y esquema de la BD
```

## Requisitos

- Node.js 18 o superior
- MySQL 8 o MariaDB 10.2 o superior (por ejemplo, con XAMPP)
- Arduino IDE con la placa **NodeMCU 1.0 (ESP-12E)** y las librerías **ArduinoJson 7**, **DHT sensor library** y **Adafruit Unified Sensor**
- Hardware: NodeMCU, DHT11, LDR, sensor de distancia HC-SR04, relevadores, foco, 2 ventiladores de 5 V y 2 botones

## Cómo correrlo

**1. Base de datos.** En phpMyAdmin, ejecuta en este orden `docs/schema.sql`, `backend/migracion_v1_3.sql` y `backend/ajustes_hardware.sql` (este último con la MAC y los watts reales).

**2. Servidor**
```bash
cd backend
npm install
cp .env.example .env      # en Windows: copy .env.example .env
npm start
```
Al arrancar, muestra la IP de la red local, por ejemplo `http://192.168.1.50:3000`.

**3. Probar sin hardware** (en otra terminal)
```bash
npm run prueba     # prueba toda la API
npm run simular    # simula la placa enviando datos
```

**4. Firmware.** Copia `secrets.h.example` como `secrets.h`, escribe el Wi-Fi (2.4 GHz) y la IP del servidor, y sube `tecbox.ino` al NodeMCU.

**5. App.** Desde el teléfono, conectado al mismo Wi-Fi, abre `http://IP-DE-LA-LAPTOP:3000`.

Usuarios de la demo (cambia los PINs desde la app): **Carmen** 1234 (Administradora), **Mariana** 2222 (Miembro), **Don José** 3333 (Invitado).

## API (resumen)

| Quién la usa | Endpoint | Para qué |
|---|---|---|
| NodeMCU | `POST /api/lecturas` | Enviar temperatura, luz y presencia |
| NodeMCU | `POST /api/acciones` | Reportar un cambio de un aparato (AUTO o MANUAL) |
| NodeMCU | `GET /api/comando-pendiente?mac=` | Recoger órdenes de la app |
| NodeMCU / App | `GET /api/config` | Leer los umbrales |
| App | `GET /api/estado` | Estado actual de la habitación |
| App | `POST /api/comando` | Orden manual (requiere sesión) |
| App | `GET /api/energia` · `GET /api/lecturas` | Energía (kWh) e historial |
| App | `POST /api/login` · `/api/rutinas` · `/api/bitacora` · `/api/diagnostico` | Sesión, rutinas, registro y estado de los sensores |

El contrato completo está en `docs/`.

## Seguridad

- Las credenciales (`.env` y `secrets.h`) no están en el repositorio.
- Los PINs se guardan con hash **scrypt**, nunca en claro.
- Los permisos se revisan en el servidor según el rol de cada usuario.
- Todas las fechas se guardan en **UTC**.

## Mejoras futuras

MQTT o WebSocket en lugar de polling · token por dispositivo para el NodeMCU · HTTPS · app instalable (PWA) y notificaciones · skill de Alexa con servidor en la nube · más habitaciones y más tipos de sensores.

## Equipo

Ander · Oscar Rodrigo · [tu nombre]