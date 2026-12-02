# TECbox - Cambios del contrato de API: v1.2 y v1.3

Se suman a `contrato-api.md` v1.1. **Rompe el contrato en un punto:** `POST /api/comando` y `PUT /api/config` ahora requieren sesión.

## Sesión y roles

- Roles: `invitado` (solo ve) < `miembro` (usa apagadores, apaga la casa, ve consumo, bitácora y diagnóstico) < `admin` (todo, más ajustes, rutinas y usuarios).
- La app manda `Authorization: Bearer <token>`. Sin token = invitado.
- El PIN (4 dígitos) se guarda con scrypt en `usuario.password_hash`. Las sesiones viven en memoria del servidor (12 h); si se reinicia, hay que volver a entrar.
- 5 PIN incorrectos seguidos bloquean a esa persona 1 minuto.
- **Endpoints del ESP (A1 a A4) no cambian y no piden token** (mejora futura: token por dispositivo).

| Endpoint | Rol mínimo | Qué hace |
|---|---|---|
| `GET /api/usuarios/lista` | ninguno | `[{id, nombre}]` para el selector de "Entrar" |
| `POST /api/login` `{id_usuario, pin}` | ninguno | `{token, usuario:{id,nombre,rol}}` · 401 PIN incorrecto · 429 bloqueado |
| `GET /api/sesion` | ninguno | quién soy (`rol: "invitado"` si no hay sesión) |
| `POST /api/logout` | ninguno | cierra la sesión del token |
| `GET /api/usuarios` | admin | lista con rol y activo |
| `POST /api/usuarios` `{nombre, rol, pin}` | admin | crea persona |
| `PUT /api/usuarios/:id` `{rol?, pin?, activo?}` | admin | no puedes quitarte tu propio rol de admin |

## Cambios en endpoints existentes

- **B1 `GET /api/estado`**: cada actuador agrega `motivo` y `usuario` (nombre de quien hizo el último cambio); `sensores` agrega `ultima_presencia`.
- **B0 `GET /api/estaciones`** (nuevo en v1.2): `[{id, nombre, habitacion, tipo, online}]`. `tipo`: `recamara | sala | cocina`.
- **B2 `POST /api/comando`**: requiere **miembro**. Acepta `accion: "AUTO"` (volver a modo automático). Guarda `id_usuario` y `motivo: "orden desde la app"`.
- **B3 `PUT /api/config`**: requiere **admin**.
- **B5 `GET /api/energia`**: requiere **miembro**.
- **A3 `GET /api/comando-pendiente`**: agrega `motivo` (`"orden desde la app"`, `"rutina: <nombre>"`, `"apagar toda la casa"`). **El firmware debe devolverlo tal cual en A2** para que la bitácora diga quién o qué lo pidió. Si `accion` es `"AUTO"`, el firmware libera el modo manual y confirma con A2 (`origen: "AUTO"`, estado actual, mismo `id_comando`).
- **A2 `POST /api/acciones`**: `id_comando` se confirma con cualquier `origen` (antes solo MANUAL).
- **Motivos que la app reconoce** (en A2): `poca luz y movimiento`, `temp>max y movimiento`, `sin movimiento`, `temperatura normal (histéresis)`, `orden desde la app`, `botón` (botón físico), `Alexa`, `regresó a automático`.

## Nuevos endpoints de la casa

| Endpoint | Rol | Respuesta |
|---|---|---|
| `POST /api/apagar-todo` | miembro | `202 {ordenes, sin_conexion}` |
| `GET /api/bitacora?estacion=1&limite=15` | miembro | `[{ts, actuador, accion, origen, motivo, usuario}]` |
| `GET /api/diagnostico?estacion=1` | miembro | `{estacion:{mac, firmware, online, ultima_conexion}, sensores:[{nombre, modelo, pin, estado, ultima_lectura, valor}]}`; `estado`: `ok`, `no_responde` (>30 s sin lectura), `sin_datos`, `sin_conexion` |
| `GET /api/rutinas` | admin | lista |
| `POST /api/rutinas` `{nombre, estacion, id_actuador (null = todos), accion: ON/OFF, hora: "23:00", dias: [0-6]}` | admin | `201 {id}`; 0 = domingo |
| `PUT /api/rutinas/:id` `{activa}` | admin | activa o pausa |
| `DELETE /api/rutinas/:id` | admin | borra |

Las rutinas las ejecuta el servidor cada 15 s con la **hora local de la laptop**, como órdenes manuales (`motivo: "rutina: <nombre>"`). Si se cae el Wi-Fi no llegan, pero la automatización local del NodeMCU sigue.

## Base de datos (`migracion_v1_3.sql`)

- `comando_pendiente.accion` agrega `AUTO`; nueva columna `comando_pendiente.motivo`.
- `habitacion.tipo` ENUM(`recamara`, `sala`, `cocina`).
- `habita.rol` agrega `invitado`.
- Nueva tabla `rutina`.
- Usuarios de la demo: Carmen (admin, PIN 1234), Mariana (miembro, 2222), Don José (invitado, 3333).
