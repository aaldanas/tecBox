/*
  =====================================================================
  TECbox - Firmware 1.8 (movimiento + condicion + temporizador)
  Placa: NodeMCU 1.0 (ESP-12E Module) - ESP8266 - Arduino IDE
  ---------------------------------------------------------------------
  FUNCIONAMIENTO:
  1) PRESENCIA: cada vez que el PIR detecta movimiento, la habitacion
     queda OCUPADA y se reinicia un temporizador de minutos_sin_mov
     (el valor que se configura en la app).
  2) FOCO: si la habitacion esta ocupada y esta oscuro (luz < luz_min),
     se enciende. Se apaga cuando pasan minutos_sin_mov sin movimiento o,
     si FOCO_APAGA_POR_LUZ = 1, cuando la luz supera luz_min + LDR_HISTERESIS.
  3) VENTILADORES: si la habitacion esta ocupada y temperatura >= temp_max_c,
     se encienden. Se apagan cuando pasan minutos_sin_mov sin movimiento o,
     si VENT_APAGA_POR_TEMP = 1, cuando la temperatura baja a
     temp_max_c - histeresis_c (ahorro de energia, ODS 7).
  4) Sin movimiento durante minutos_sin_mov -> se apaga todo.
  5) APP / ALEXA: ON/OFF tienen prioridad manual durante MANUAL_MS.
     AUTO desde la pagina libera el control manual.
  6) Sin Wi-Fi, la automatizacion local sigue funcionando.

  MONITOR SERIE (115200 baudios). Formato de cada linea:
     [segundos.ms] ETIQUETA  mensaje
  Etiquetas: INICIO, WIFI, HTTP, LECTURA, COMANDO, CONFIG, ACCION,
             COLA, PIR, DHT11, LDR, ALEXA, ESTADO.
  "AVISO:" = algo raro pero el programa sigue.  "ERROR:" = algo fallo.
  Cada CADA_RESUMEN_MS se imprime un RESUMEN con todo el estado.

  PINES:
     DHT11 DATA -> D5      LDR -> A0        PIR OUT -> D2
     Rele foco -> D1       Rele vent1 -> D7 Rele vent2 -> D6

  LIBRERIAS:
     DHT sensor library (Adafruit) + Adafruit Unified Sensor
     ArduinoJson 7.x (minimo 7.0.3)
     SinricPro + WebSockets (Markus Sattler, minimo 2.4.0) si USAR_ALEXA = 1
  Conserva secrets.h en la misma carpeta de este archivo.
  =====================================================================
*/

#include <ESP8266WiFi.h>
#include <ESP8266HTTPClient.h>
#include <WiFiClient.h>
#include <ArduinoJson.h>
#include <DHT.h>
#include "secrets.h"

// =====================================================================
// AJUSTES
// =====================================================================
#define FIRMWARE_VERSION "1.8"
#define USAR_ALEXA 1

// ---- Depuracion ----
#define MOSTRAR_RESUMEN  1          // 1 = imprimir el bloque RESUMEN periodicamente
#define CADA_RESUMEN_MS  10000UL    // cada cuanto se imprime el RESUMEN
#define DEBUG_HTTP       0          // 1 = imprimir TODAS las peticiones HTTP (mucho texto)
#define DEBUG_SENSORES   0          // 1 = imprimir cada lectura del DHT11 y la LDR (cada 2.5 s)

// Deben coincidir exactamente con los nombres de la tabla "actuador".
#define NOMBRE_LUZ  "led"
#define NOMBRE_VENT "ventilador"

// Pines del NodeMCU ESP8266.
#define PIN_DHT        D5
#define PIN_LDR        A0
#define PIN_PIR        D2
#define PIN_RELE_FOCO  D1
#define PIN_RELE_VENT1 D7
#define PIN_RELE_VENT2 D6

#define LDR_INVERTIDA  false   // true si MAS luz da una lectura MENOR
// 1 = el foco se apaga si vuelve a haber luz (luz > luz_min + LDR_HISTERESIS).
//     Usalo si la LDR NO recibe la luz del propio foco (p. ej. LDR fuera de la maqueta).
// 0 = ya encendido, el foco solo se apaga por falta de movimiento.
#define FOCO_APAGA_POR_LUZ 1
#define LDR_HISTERESIS     100   // margen para no prender/apagar sin parar cerca del umbral

#define PIR_NIVEL_ACTIVO     HIGH
#define PIR_CALENTAMIENTO_MS (30UL * 1000UL)  // se ignoran detecciones al arrancar

// 1 = el ventilador tambien se apaga cuando la temperatura baja (histeresis).
// 0 = el ventilador solo se apaga por falta de movimiento.
#define VENT_APAGA_POR_TEMP 1

#define DHT_FALLOS_MAX 3       // lecturas fallidas seguidas antes de reportar null

#define MANUAL_MS (5UL * 60UL * 1000UL)

#define CADA_LECTURA_MS 5000UL
#define CADA_COMANDO_MS 2000UL
#define CADA_CONFIG_MS  30000UL
#define CADA_DHT_MS     2500UL
#define CADA_PIR_MS     50UL
#define HTTP_TIMEOUT_MS 1500

#if USAR_ALEXA
#include <SinricPro.h>
#include <SinricProSwitch.h>
// En secrets.h: SINRIC_APP_KEY, SINRIC_APP_SECRET, SINRIC_ID_FOCO, SINRIC_ID_VENT
#endif

// =====================================================================
// MACROS DE LOG
// Los textos se guardan en la memoria flash (PSTR) para no gastar RAM:
// en el ESP8266 los textos normales ocupan RAM.
// =====================================================================
#define LOG(tag, fmt, ...)  Serial.printf_P(PSTR("[%5lu.%03lu] %-8s " fmt "\n"), \
                              millis() / 1000UL, millis() % 1000UL, tag, ##__VA_ARGS__)
#define LOGW(tag, fmt, ...) LOG(tag, "AVISO: " fmt, ##__VA_ARGS__)
#define LOGE(tag, fmt, ...) LOG(tag, "ERROR: " fmt, ##__VA_ARGS__)

// =====================================================================
// SENSORES Y CONFIGURACION
// =====================================================================
DHT dht(PIN_DHT, DHT11);

float temp_max_c = 28.0;
float histeresis_c = 1.5;
int luz_min = 300;
int minutos_sin_mov = 1;   // tiempo que se mantiene todo encendido tras el ultimo movimiento

float temperatura = NAN;
int fallosDht = 0;
unsigned long totalFallosDht = 0;
int luz = 0;
bool lecturaLuzDisponible = false;
bool presente = false;

bool pirAnteriorActivo = false;
unsigned long ultimaPresenciaMs = 0;   // ultimo instante con el PIR en HIGH (0 = nunca)
unsigned long tPirSubio = 0;
unsigned long totalDeteccionesPir = 0;
bool avisoPirPegado = false;
unsigned long tLecturaDht = 0;
unsigned long tLecturaPir = 0;

// IMPORTANTE: no definir funciones antes de los struct (Aparato, Reporte).
// El Arduino IDE genera las declaraciones de TODAS las funciones antes de la
// primera funcion del archivo; si esa esta arriba de los struct, no compila.

// =====================================================================
// APARATOS
// =====================================================================
struct Aparato {
  const char* nombre;        // como en la BD
  const char* etiqueta;      // para el monitor serie
  const char* idSinric;
  bool encendido;
  unsigned long manualHasta;
};

#if USAR_ALEXA
Aparato foco = { NOMBRE_LUZ,  "foco (rele D1)",         SINRIC_ID_FOCO, false, 0 };
Aparato vent = { NOMBRE_VENT, "ventiladores (D7 + D6)", SINRIC_ID_VENT, false, 0 };
#else
Aparato foco = { NOMBRE_LUZ,  "foco (rele D1)",         "", false, 0 };
Aparato vent = { NOMBRE_VENT, "ventiladores (D7 + D6)", "", false, 0 };
#endif

// =====================================================================
// COLA DE REPORTES AL BACKEND
// =====================================================================
struct Reporte {
  char actuador[16];
  bool encender;
  char origen[8];
  char motivo[60];
  long idComando;
};
const int MAX_REPORTES = 12;
Reporte cola[MAX_REPORTES];
int colaInicio = 0;
int colaCantidad = 0;
unsigned long reportesDescartados = 0;

// =====================================================================
// RED, SERVIDOR Y ALEXA
// =====================================================================
unsigned long tLecturaServidor = 0;
unsigned long tComandoServidor = 0;
unsigned long tConfigServidor = 0;
unsigned long tResumen = 0;
bool estabaConectado = false;
String mac;

int wifiEstadoAnterior = -1;
unsigned long tAvisoWifi = 0;
unsigned long tInicioConexionWifi = 0;

bool servidorOk = false;
int fallosServidor = 0;
int ultimoHttp = 0;
unsigned long lecturasEnviadas = 0;

bool sinricIniciado = false;
bool sinricConectado = false;
bool cambioDesdeAlexa = false;
unsigned long tSinricIniciado = 0;
bool avisoSinricLento = false;

// =====================================================================
// PRESENCIA (primeras funciones del archivo: van despues de los struct)
// =====================================================================
unsigned long limiteSinMovMs() {
  return (unsigned long)minutos_sin_mov * 60UL * 1000UL;
}

// Ocupada = hubo movimiento hace menos de minutos_sin_mov
bool ocupado(unsigned long ahora) {
  return ultimaPresenciaMs != 0 && (ahora - ultimaPresenciaMs) < limiteSinMovMs();
}

// =====================================================================
// TEXTOS DE AYUDA
// =====================================================================
const char* textoWifi(int s) {
  switch (s) {
    case 0:   return "inactivo (iniciando)";
    case 1:   return "NO ENCUENTRA LA RED";
    case 2:   return "escaneo terminado";
    case 3:   return "CONECTADO";
    case 4:   return "FALLO LA CONEXION";
    case 5:   return "CONEXION PERDIDA";
    case 6:   return "CONTRASENA INCORRECTA";
    case 7:   return "desconectado (intentando conectar)";
    default:  return "estado desconocido";
  }
}

const char* calidadSenal(long rssi) {
  if (rssi >= -60) return "buena";
  if (rssi >= -75) return "regular";
  return "DEBIL: acerca la placa al router/hotspot";
}

const char* textoHttp(int c) {
  switch (c) {
    case 200: return "OK";
    case 201: return "guardado";
    case 204: return "sin contenido (nada pendiente)";
    case 400: return "peticion invalida: el backend rechazo el JSON";
    case 401:
    case 403: return "no autorizado";
    case 404: return "no encontrado (ruta inexistente o MAC no registrada)";
    case 409: return "conflicto con datos existentes";
    case 422: return "datos no validos";
    case 500: return "error interno del backend: mira la terminal de Node";
  }
  if (c >= 500) return "error del backend";
  if (c >= 400) return "rechazado por el backend";
  if (c > 0)    return "respuesta recibida";
  return "sin respuesta";
}

void textoTemperatura(char* buf, size_t n, float t) {
  if (isnan(t)) snprintf(buf, n, "sin dato");
  else          snprintf(buf, n, "%.1f C", t);
}

// =====================================================================
// RELEVADORES ACTIVOS EN LOW
// encender = OUTPUT + LOW; apagar = INPUT (alta impedancia)
// =====================================================================
void moverRele(uint8_t pin, bool encender) {
  if (encender) {
    pinMode(pin, OUTPUT);
    digitalWrite(pin, LOW);
  } else {
    pinMode(pin, INPUT);
  }
}

void aplicarSalidas() {
  moverRele(PIN_RELE_FOCO, foco.encendido);
  moverRele(PIN_RELE_VENT1, vent.encendido);
  moverRele(PIN_RELE_VENT2, vent.encendido);
}

// =====================================================================
// ESTADO MANUAL
// =====================================================================
bool enManual(const Aparato& a, unsigned long ahora) {
  return a.manualHasta != 0 && (long)(a.manualHasta - ahora) > 0;
}

// Avisa cuando termina el tiempo manual de un aparato
void revisarFinManual(Aparato& a, unsigned long ahora) {
  if (a.manualHasta != 0 && !enManual(a, ahora)) {
    a.manualHasta = 0;
    LOG("ACCION", "Termino el control manual de %s: vuelve a decidir la automatizacion.", a.etiqueta);
  }
}

// =====================================================================
// COLA DE REPORTES
// =====================================================================
void encolarReporte(const char* actuador, bool encender, const char* origen,
                    const char* motivo, long idComando) {
  if (colaCantidad == MAX_REPORTES) {
    Reporte& viejo = cola[colaInicio];
    reportesDescartados++;
    LOGW("COLA", "Cola llena (%d). Se pierde el reporte mas viejo: %s %s (%s). "
                 "Probablemente el servidor lleva rato sin responder.",
         MAX_REPORTES, viejo.actuador, viejo.encender ? "ON" : "OFF", viejo.motivo);
    colaInicio = (colaInicio + 1) % MAX_REPORTES;
    colaCantidad--;
  }
  Reporte& r = cola[(colaInicio + colaCantidad) % MAX_REPORTES];
  strncpy(r.actuador, actuador, sizeof(r.actuador) - 1);
  r.actuador[sizeof(r.actuador) - 1] = '\0';
  strncpy(r.origen, origen, sizeof(r.origen) - 1);
  r.origen[sizeof(r.origen) - 1] = '\0';
  strncpy(r.motivo, motivo, sizeof(r.motivo) - 1);
  r.motivo[sizeof(r.motivo) - 1] = '\0';
  r.encender = encender;
  r.idComando = idComando;
  colaCantidad++;
  if (WiFi.status() != WL_CONNECTED) {
    LOG("COLA", "Sin Wi-Fi: reporte guardado para enviarlo despues (en cola: %d/%d).",
        colaCantidad, MAX_REPORTES);
  }
}

// =====================================================================
// ALEXA: avisar el estado real de un aparato
// =====================================================================
void avisarAlexa(const Aparato& a) {
#if USAR_ALEXA
  if (!sinricIniciado || cambioDesdeAlexa) return;
  if (WiFi.status() != WL_CONNECTED) return;
  SinricProSwitch& dispositivo = SinricPro[a.idSinric];
  bool ok = dispositivo.sendPowerStateEvent(a.encendido);
  if (ok) {
    LOG("ALEXA", "Estado de %s enviado a Sinric: %s", a.etiqueta, a.encendido ? "ON" : "OFF");
  } else {
    LOGW("ALEXA", "No se pudo avisar a Sinric el estado de %s (sin conexion con Sinric "
                  "o demasiados eventos seguidos). La app de Alexa puede mostrar un estado viejo.",
         a.etiqueta);
  }
#endif
}

// =====================================================================
// CAMBIAR UN APARATO
// =====================================================================
void cambiar(Aparato& a, bool encender, const char* origen,
             const char* motivo, long idComando) {
  bool huboCambio = (a.encendido != encender);
  bool antes = a.encendido;
  a.encendido = encender;
  aplicarSalidas();

  if (huboCambio) {
    LOG("ACCION", "%s: %s -> %s | origen %s | motivo: %s%s",
        a.etiqueta, antes ? "ON" : "OFF", encender ? "ON" : "OFF", origen, motivo,
        idComando >= 0 ? " | confirma comando de la app" : "");
  } else {
    LOG("ACCION", "%s ya estaba %s (sin cambio) | origen %s | motivo: %s%s",
        a.etiqueta, encender ? "ON" : "OFF", origen, motivo,
        idComando >= 0 ? " | se confirma el comando igualmente" : "");
  }

  if (huboCambio || idComando >= 0) {
    encolarReporte(a.nombre, encender, origen, motivo, idComando);
  }
  if (huboCambio) {
    avisarAlexa(a);
  }
}

// =====================================================================
// PIR: solo registra presencia. Las decisiones las toma automatizar().
// =====================================================================
void leerPIR(unsigned long ahora) {
  if (ahora - tLecturaPir < CADA_PIR_MS) return;
  tLecturaPir = ahora;

  bool pirActivo = (digitalRead(PIN_PIR) == PIR_NIVEL_ACTIVO);
  presente = pirActivo;

  bool flancoSubida = pirActivo && !pirAnteriorActivo;
  bool flancoBajada = !pirActivo && pirAnteriorActivo;
  pirAnteriorActivo = pirActivo;

  // Al arrancar el HC-SR501 da lecturas falsas: no cuentan como presencia
  if (ahora < PIR_CALENTAMIENTO_MS) {
    if (flancoSubida) {
      LOG("PIR", "Movimiento ignorado: el sensor se esta estabilizando (faltan %lu s).",
          (PIR_CALENTAMIENTO_MS - ahora) / 1000UL);
    }
    return;
  }

  if (pirActivo) {
    bool estabaOcupado = ocupado(ahora);
    ultimaPresenciaMs = ahora;              // mientras siga en HIGH, el temporizador se renueva
    if (flancoSubida) {
      tPirSubio = ahora;
      totalDeteccionesPir++;
      if (estabaOcupado) {
        LOG("PIR", "MOVIMIENTO DETECTADO (#%lu). Se reinicia el temporizador: todo sigue "
                   "encendido %d min mas desde ahora.", totalDeteccionesPir, minutos_sin_mov);
      } else {
        LOG("PIR", "MOVIMIENTO DETECTADO (#%lu). Habitacion OCUPADA: se revisa si esta oscuro "
                   "(luz %d < %d) y si hace calor (temp >= %.1f C).",
            totalDeteccionesPir, luz, luz_min, temp_max_c);
      }
    }
    if (!avisoPirPegado && tPirSubio != 0 && ahora - tPirSubio > 60000UL) {
      avisoPirPegado = true;
      LOGW("PIR", "La salida del PIR lleva mas de 60 s en HIGH sin bajar. Mientras siga asi, la "
                  "habitacion nunca queda vacia. Revisa: perilla de tiempo (Tx) al minimo, "
                  "puente en L, VCC en VIN (5 V) y separar el PIR 10-15 cm del NodeMCU.");
    }
  }

  if (flancoBajada) {
    avisoPirPegado = false;
    unsigned long duracion = ahora - tPirSubio;
    LOG("PIR", "Salida del PIR volvio a LOW (estuvo en HIGH %lu.%lu s). Si no hay mas movimiento, "
               "todo se apaga en %d min.",
        duracion / 1000UL, (duracion % 1000UL) / 100UL, minutos_sin_mov);
    if (duracion > 10000UL) {
      LOGW("PIR", "El PIR tarda mucho en volver a LOW: gira la perilla de TIEMPO (Tx) al minimo "
                  "y pon el puente en modo L.");
    }
  }
}

// =====================================================================
// DHT11 Y LDR
// =====================================================================
void leerSensoresAnalogicos(unsigned long ahora) {
  if (ahora - tLecturaDht < CADA_DHT_MS) return;
  tLecturaDht = ahora;

  float t = dht.readTemperature();
  if (isnan(t)) {
    fallosDht++;
    totalFallosDht++;
    if (fallosDht == DHT_FALLOS_MAX) {
      temperatura = NAN;
      LOGE("DHT11", "%d lecturas fallidas seguidas: la temperatura se reporta como null y "
                    "los ventiladores conservan su estado.", fallosDht);
      LOG("DHT11", "  Revisa: DATA en D5, VCC en 3V3, GND comun; si es el sensor de 4 patas "
                   "necesita resistencia de 10k entre DATA y VCC; no le soples (la humedad lo satura).");
    } else if (fallosDht < DHT_FALLOS_MAX) {
      char tb[16];
      textoTemperatura(tb, sizeof(tb), temperatura);
      LOGW("DHT11", "Lectura fallida (%d/%d seguidas). Se conserva el ultimo valor: %s. "
                    "Un fallo suelto es normal en el DHT11.",
           fallosDht, DHT_FALLOS_MAX, tb);
    } else if (fallosDht % 12 == 0) {
      LOGE("DHT11", "Sigue sin responder (%d fallos seguidos, ~%d s). Revisa el cableado.",
           fallosDht, (int)(fallosDht * CADA_DHT_MS / 1000UL));
    }
  } else {
    if (fallosDht >= DHT_FALLOS_MAX) {
      LOG("DHT11", "Sensor recuperado tras %d fallos. Temperatura: %.1f C", fallosDht, t);
    }
    fallosDht = 0;
    temperatura = t;
    if (DEBUG_SENSORES) LOG("DHT11", "Temperatura: %.1f C", temperatura);
  }

  int lecturaCruda = analogRead(PIN_LDR);
  luz = LDR_INVERTIDA ? (1023 - lecturaCruda) : lecturaCruda;
  lecturaLuzDisponible = true;
  if (DEBUG_SENSORES) {
    LOG("LDR", "Lectura cruda %d -> luz %d/1023 (oscuro si < %d)", lecturaCruda, luz, luz_min);
  }
  if (lecturaCruda <= 2 || lecturaCruda >= 1021) {
    static unsigned long tAvisoLdr = 0;
    if (tAvisoLdr == 0 || ahora - tAvisoLdr > 30000UL) {
      tAvisoLdr = ahora;
      LOGW("LDR", "Lectura en el extremo (%d). Si no cambia al tapar/iluminar la LDR, "
                  "revisa el divisor de voltaje en A0.", lecturaCruda);
    }
  }
}

void leerSensores(unsigned long ahora) {
  leerPIR(ahora);
  leerSensoresAnalogicos(ahora);
}

// =====================================================================
// AUTOMATIZACION: movimiento + condicion, con temporizador
// Los motivos son los que reconoce la app (contrato v1.3).
// =====================================================================
void automatizar(unsigned long ahora) {
  bool hayAlguien = ocupado(ahora);

  static bool ocupadoAntes = false;
  if (ocupadoAntes && !hayAlguien) {
    LOG("PIR", "Pasaron %d min sin movimiento: habitacion DESOCUPADA, se apaga lo que este en automatico.",
        minutos_sin_mov);
  }
  ocupadoAntes = hayAlguien;

  // ---- FOCO ----
  if (!enManual(foco, ahora)) {
    if (!foco.encendido && hayAlguien && lecturaLuzDisponible && luz < luz_min) {
      LOG("ACCION", "Hay alguien y esta oscuro (luz %d < %d): se enciende el foco.", luz, luz_min);
      cambiar(foco, true, "AUTO", "poca luz y movimiento", -1);
    } else if (foco.encendido && !hayAlguien) {
      cambiar(foco, false, "AUTO", "sin movimiento", -1);
    } else if (FOCO_APAGA_POR_LUZ && foco.encendido && lecturaLuzDisponible &&
               luz > luz_min + LDR_HISTERESIS) {
      LOG("ACCION", "Volvio a haber luz (luz %d > %d): se apaga el foco aunque haya alguien.",
          luz, luz_min + LDR_HISTERESIS);
      cambiar(foco, false, "AUTO", "luz suficiente", -1);
    }
  }

  // ---- VENTILADORES ----
  if (!enManual(vent, ahora)) {
    bool hayTemp = !isnan(temperatura);
    if (!vent.encendido && hayAlguien && hayTemp && temperatura >= temp_max_c) {
      LOG("ACCION", "Hay alguien y hace calor (%.1f C >= %.1f C): se encienden los ventiladores.",
          temperatura, temp_max_c);
      cambiar(vent, true, "AUTO", "temp>max y movimiento", -1);
    } else if (vent.encendido && !hayAlguien) {
      cambiar(vent, false, "AUTO", "sin movimiento", -1);
    } else if (VENT_APAGA_POR_TEMP && vent.encendido && hayTemp &&
               temperatura <= temp_max_c - histeresis_c) {
      LOG("ACCION", "La temperatura bajo a %.1f C (<= %.1f C): se apagan los ventiladores aunque haya alguien.",
          temperatura, temp_max_c - histeresis_c);
      cambiar(vent, false, "AUTO", "temperatura normal (histéresis)", -1);
    }
  }
}

// =====================================================================
// HTTP: registro de respuestas y diagnostico
// =====================================================================
void explicarSinRespuesta(int codigo) {
  LOGE("HTTP", "El servidor %s NO responde (codigo %d: %s).",
       SERVIDOR, codigo, HTTPClient::errorToString(codigo).c_str());
  LOG("HTTP", "  Revisa en este orden:");
  LOG("HTTP", "  1) El backend esta corriendo en la laptop (terminal de Node abierta).");
  LOG("HTTP", "  2) SERVIDOR en secrets.h = IPv4 actual de la laptop (ipconfig). La placa es %s.",
      WiFi.localIP().toString().c_str());
  LOG("HTTP", "  3) Laptop y NodeMCU en la MISMA red Wi-Fi.");
  LOG("HTTP", "  4) Firewall de Windows: permitir el puerto TCP 3000 (red Privada/Publica).");
  LOG("HTTP", "  Mientras tanto la automatizacion local sigue funcionando.");
}

void anotarRespuesta(const char* metodo, const String& ruta, int codigo,
                     unsigned long ms, const String& cuerpo) {
  ultimoHttp = codigo;

  if (codigo > 0) {
    if (!servidorOk) {
      if (fallosServidor > 0) LOG("HTTP", "Servidor recuperado tras %d intentos fallidos.", fallosServidor);
      else                    LOG("HTTP", "Conexion con el servidor %s correcta.", SERVIDOR);
    }
    servidorOk = true;
    fallosServidor = 0;

    if (codigo >= 400) {
      // Evitar repetir el mismo error cada 2 s: maximo una vez cada 10 s por ruta+codigo
      // (se recuerdan hasta 4 combinaciones: lecturas, comando, config y acciones)
      static String claves[4];
      static unsigned long tClaves[4] = { 0, 0, 0, 0 };
      int fin = ruta.indexOf('?');
      String clave = String(codigo) + (fin >= 0 ? ruta.substring(0, fin) : ruta);
      int idx = -1, masVieja = 0;
      for (int i = 0; i < 4; i++) {
        if (claves[i] == clave) { idx = i; break; }
        if (tClaves[i] < tClaves[masVieja]) masVieja = i;
      }
      bool imprimir = (idx < 0) || (millis() - tClaves[idx] > 10000UL);
      if (idx < 0) { idx = masVieja; claves[idx] = clave; }
      if (imprimir) {
        tClaves[idx] = millis();
        LOGE("HTTP", "%s %s -> HTTP %d (%s)", metodo, ruta.c_str(), codigo, textoHttp(codigo));
        if (cuerpo.length() > 0) {
          LOG("HTTP", "  El backend respondio: %s", cuerpo.substring(0, 160).c_str());
        }
      }
    } else if (DEBUG_HTTP) {
      LOG("HTTP", "%s %s -> HTTP %d %s (%lu ms)", metodo, ruta.c_str(), codigo, textoHttp(codigo), ms);
    }
    if (ms > 1000UL) {
      LOGW("HTTP", "%s %s tardo %lu ms. Red lenta o laptop ocupada.", metodo, ruta.c_str(), ms);
    }
  } else {
    fallosServidor++;
    if (servidorOk || fallosServidor == 1) {
      explicarSinRespuesta(codigo);
    } else if (fallosServidor % 15 == 0) {
      LOGE("HTTP", "Sigue sin respuesta del servidor (%d intentos fallidos, ultimo: %s).",
           fallosServidor, HTTPClient::errorToString(codigo).c_str());
    }
    servidorOk = false;
    if (DEBUG_HTTP) {
      LOG("HTTP", "%s %s -> fallo %d (%s) en %lu ms", metodo, ruta.c_str(), codigo,
          HTTPClient::errorToString(codigo).c_str(), ms);
    }
  }
}

bool enviarJson(const String& ruta, const JsonDocument& doc, int& codigo) {
  WiFiClient cliente;
  HTTPClient http;
  http.setTimeout(HTTP_TIMEOUT_MS);
  if (!http.begin(cliente, String(SERVIDOR) + ruta)) {
    LOGE("HTTP", "No se pudo preparar la URL \"%s%s\". Revisa SERVIDOR en secrets.h "
                 "(formato: http://192.168.x.x:3000, sin / al final).", SERVIDOR, ruta.c_str());
    codigo = -100;
    return false;
  }
  http.addHeader("Content-Type", "application/json");
  String cuerpo;
  serializeJson(doc, cuerpo);
  unsigned long t0 = millis();
  codigo = http.POST(cuerpo);
  unsigned long ms = millis() - t0;
  String respuesta = (codigo >= 400) ? http.getString() : String();
  http.end();
  if (codigo >= 400) LOG("HTTP", "  JSON que se envio: %s", cuerpo.c_str());
  anotarRespuesta("POST", ruta, codigo, ms, respuesta);
  return codigo > 0;
}

bool pedirJson(const String& ruta, JsonDocument& doc, int& codigo) {
  WiFiClient cliente;
  HTTPClient http;
  http.setTimeout(HTTP_TIMEOUT_MS);
  if (!http.begin(cliente, String(SERVIDOR) + ruta)) {
    LOGE("HTTP", "No se pudo preparar la URL \"%s%s\". Revisa SERVIDOR en secrets.h.",
         SERVIDOR, ruta.c_str());
    codigo = -100;
    return false;
  }
  unsigned long t0 = millis();
  codigo = http.GET();
  unsigned long ms = millis() - t0;
  String respuesta = (codigo > 0) ? http.getString() : String();
  http.end();
  anotarRespuesta("GET", ruta, codigo, ms, codigo >= 400 ? respuesta : String());

  if (codigo != 200) return false;
  DeserializationError err = deserializeJson(doc, respuesta);
  if (err) {
    LOGE("HTTP", "GET %s respondio 200 pero no es JSON valido (%s). Respuesta: %s",
         ruta.c_str(), err.c_str(), respuesta.substring(0, 120).c_str());
    return false;
  }
  return true;
}

// =====================================================================
// ENVIAR COLA DE ACCIONES
// =====================================================================
void vaciarCola() {
  while (colaCantidad > 0 && WiFi.status() == WL_CONNECTED) {
    Reporte& r = cola[colaInicio];
    JsonDocument doc;
    doc["mac"] = mac;
    doc["actuador"] = r.actuador;
    doc["accion"] = r.encender ? "ON" : "OFF";
    doc["valor"] = r.encender ? 100 : 0;
    doc["origen"] = r.origen;
    doc["motivo"] = r.motivo;
    if (r.idComando >= 0) doc["id_comando"] = r.idComando;
    else                  doc["id_comando"] = nullptr;

    int codigo = 0;
    if (!enviarJson("/api/acciones", doc, codigo)) return;   // sin respuesta: se reintenta luego
    if (codigo >= 500) {
      LOGW("COLA", "El backend fallo al guardar la accion (%d). Se reintentara (en cola: %d).",
           codigo, colaCantidad);
      return;
    }
    if (codigo == 201) {
      LOG("COLA", "Accion guardada en la BD: %s %s (%s, %s)%s. Quedan %d en cola.",
          r.actuador, r.encender ? "ON" : "OFF", r.origen, r.motivo,
          r.idComando >= 0 ? " - comando confirmado" : "", colaCantidad - 1);
    } else {
      LOGW("COLA", "El backend rechazo la accion %s %s con HTTP %d; se descarta (no tiene caso reintentar). "
                   "Si es 404, revisa que el actuador \"%s\" exista en la tabla 'actuador' de esta estacion.",
           r.actuador, r.encender ? "ON" : "OFF", codigo, r.actuador);
    }
    colaInicio = (colaInicio + 1) % MAX_REPORTES;
    colaCantidad--;
  }
}

// =====================================================================
// ENVIAR LECTURAS
// =====================================================================
void enviarLecturas() {
  JsonDocument doc;
  doc["mac"] = mac;
  if (isnan(temperatura)) doc["temperatura"] = nullptr;
  else                    doc["temperatura"] = round(temperatura * 10) / 10.0;
  doc["luz"] = luz;
  doc["movimiento"] = presente;
  doc["firmware"] = FIRMWARE_VERSION;

  int codigo = 0;
  if (!enviarJson("/api/lecturas", doc, codigo)) return;   // el error ya se explico en HTTP

  if (codigo == 201 || codigo == 200) {
    lecturasEnviadas++;
    if (lecturasEnviadas == 1) {
      LOG("LECTURA", "Primera lectura guardada en la BD. La app ya deberia mostrar la estacion online.");
    }
    if (DEBUG_HTTP) {
      char tb[16];
      textoTemperatura(tb, sizeof(tb), temperatura);
      LOG("LECTURA", "Enviada #%lu: T=%s | luz=%d | PIR=%d -> HTTP %d",
          lecturasEnviadas, tb, luz, presente ? 1 : 0, codigo);
    }
  } else if (codigo == 404) {
    static unsigned long tAvisoMac = 0;
    if (tAvisoMac == 0 || millis() - tAvisoMac > 30000UL) {
      tAvisoMac = millis();
      LOGE("LECTURA", "La MAC %s no esta registrada en la tabla 'estacion'.", mac.c_str());
      LOG("LECTURA", "  En phpMyAdmin ejecuta: UPDATE estacion SET mac_address='%s' WHERE id_estacion=1;",
          mac.c_str());
    }
  }
}

// =====================================================================
// COMANDOS DESDE LA PAGINA
// =====================================================================
void revisarComando() {
  JsonDocument doc;
  int codigo = 0;
  if (!pedirJson("/api/comando-pendiente?mac=" + mac, doc, codigo)) return;   // 204 = nada pendiente

  long idComando = doc["id_comando"] | -1L;
  const char* actuador = doc["actuador"] | "";
  const char* accion = doc["accion"] | "";
  const char* motivo = doc["motivo"] | "orden desde la pagina";

  LOG("COMANDO", "Recibido comando #%ld de la app: actuador=\"%s\" accion=\"%s\" motivo=\"%s\"",
      idComando, actuador, accion, motivo);

  Aparato* aparato = nullptr;
  if (strcmp(actuador, foco.nombre) == 0)      aparato = &foco;
  else if (strcmp(actuador, vent.nombre) == 0) aparato = &vent;

  if (aparato == nullptr) {
    LOGE("COMANDO", "Actuador \"%s\" desconocido. El firmware solo conoce \"%s\" y \"%s\" "
                    "(NOMBRE_LUZ / NOMBRE_VENT). Deben coincidir con la tabla 'actuador'.",
         actuador, foco.nombre, vent.nombre);
    return;
  }

  if (strcmp(accion, "AUTO") == 0) {
    aparato->manualHasta = 0;
    LOG("COMANDO", "%s vuelve a modo automatico (movimiento + sensores).", aparato->etiqueta);
    cambiar(*aparato, aparato->encendido, "AUTO", "regresó a automático", idComando);
  } else if (strcmp(accion, "ON") == 0 || strcmp(accion, "OFF") == 0) {
    aparato->manualHasta = millis() + MANUAL_MS;
    bool encender = (strcmp(accion, "ON") == 0);
    LOG("COMANDO", "%s queda en control MANUAL durante %lu min (la automatizacion no lo tocara).",
        aparato->etiqueta, MANUAL_MS / 60000UL);
    cambiar(*aparato, encender, "MANUAL", motivo, idComando);
  } else {
    LOGE("COMANDO", "Accion \"%s\" no valida (se esperaba ON, OFF o AUTO). Comando ignorado.", accion);
  }
}

// =====================================================================
// UMBRALES DEL BACKEND
// =====================================================================
// Acepta numeros y tambien numeros como texto ("28.0"): mysql2 devuelve DECIMAL como texto.
float leerNumero(JsonVariantConst v, float actual, const char* campo, bool avisar) {
  if (v.isNull()) {
    if (avisar) LOGW("CONFIG", "El backend no envio '%s'; se conserva %.1f.", campo, actual);
    return actual;
  }
  if (v.is<float>()) return v.as<float>();
  if (v.is<const char*>()) {
    float n = atof(v.as<const char*>());
    if (avisar) LOGW("CONFIG", "'%s' llego como texto (\"%s\"); se convierte a %.1f.",
                     campo, v.as<const char*>(), n);
    return n;
  }
  if (avisar) LOGW("CONFIG", "'%s' tiene un tipo inesperado; se conserva %.1f.", campo, actual);
  return actual;
}

void leerConfig() {
  static bool primera = true;
  JsonDocument doc;
  int codigo = 0;
  if (!pedirJson("/api/config?mac=" + mac, doc, codigo)) {
    if (primera && codigo > 0) {
      LOGW("CONFIG", "No se pudieron leer los umbrales (HTTP %d). Se usan los valores por defecto.", codigo);
    }
    return;
  }

  float nTmax = leerNumero(doc["temp_max_c"],      temp_max_c,      "temp_max_c",      primera);
  float nHist = leerNumero(doc["histeresis_c"],    histeresis_c,    "histeresis_c",    primera);
  int   nLuz  = (int)leerNumero(doc["luz_min"],    luz_min,         "luz_min",         primera);
  int   nMin  = (int)leerNumero(doc["minutos_sin_mov"], minutos_sin_mov, "minutos_sin_mov", primera);

  bool cambio = (nTmax != temp_max_c) || (nHist != histeresis_c) ||
                (nLuz != luz_min) || (nMin != minutos_sin_mov);
  temp_max_c = nTmax;
  histeresis_c = nHist;
  luz_min = nLuz;
  minutos_sin_mov = nMin;

  if (minutos_sin_mov < 1) {
    LOGW("CONFIG", "minutos_sin_mov = %d no es valido; se usa 1.", minutos_sin_mov);
    minutos_sin_mov = 1;
  }
  if (primera || cambio) {
    LOG("CONFIG", "%s umbrales: ventiladores ON >= %.1f C (OFF <= %.1f C) | foco ON si luz < %d "
                  "(OFF > %d) | todo se apaga tras %d min sin movimiento",
        primera ? "Recibidos" : "CAMBIARON los",
        temp_max_c, temp_max_c - histeresis_c, luz_min, luz_min + LDR_HISTERESIS, minutos_sin_mov);
  }
  if (histeresis_c <= 0) {
    LOGW("CONFIG", "histeresis_c = %.1f: el ventilador podria prender y apagar muy seguido.", histeresis_c);
  }
  primera = false;
}

// =====================================================================
// WI-FI
// =====================================================================
// Comprueba que la IP de SERVIDOR este en la misma red que la placa
void revisarIpServidor() {
  String s = SERVIDOR;
  if (s.endsWith("/")) {
    LOGW("WIFI", "SERVIDOR termina en \"/\": quita la barra final en secrets.h (quedaria \"//api/...\").");
  }
  if (s.indexOf("localhost") >= 0 || s.indexOf("127.0.0.1") >= 0) {
    LOGE("WIFI", "SERVIDOR apunta a localhost: eso es la propia placa, no tu laptop. "
                 "Usa la IPv4 de la laptop (ipconfig).");
    return;
  }
  int ini = s.indexOf("://");
  ini = (ini >= 0) ? ini + 3 : 0;
  int fin = s.indexOf(':', ini);
  if (fin < 0) fin = s.indexOf('/', ini);
  String host = (fin >= 0) ? s.substring(ini, fin) : s.substring(ini);

  IPAddress ipServidor;
  if (!ipServidor.fromString(host)) {
    LOGW("WIFI", "No pude interpretar la IP \"%s\" de SERVIDOR.", host.c_str());
    return;
  }
  IPAddress ip = WiFi.localIP();
  if (ip[0] != ipServidor[0] || ip[1] != ipServidor[1] || ip[2] != ipServidor[2]) {
    LOGE("WIFI", "La placa tiene IP %s pero SERVIDOR es %s: estan en REDES DISTINTAS.",
         ip.toString().c_str(), host.c_str());
    LOG("WIFI", "  Probablemente cambiaste de red. Actualiza SERVIDOR en secrets.h con la IPv4 nueva de la laptop.");
  } else {
    LOG("WIFI", "OK: la placa (%s) y el servidor (%s) estan en la misma red.",
        ip.toString().c_str(), host.c_str());
  }
}

void vigilarWifi(unsigned long ahora) {
  int s = WiFi.status();
  if (s != wifiEstadoAnterior) {
    if (s != WL_CONNECTED) {
      LOG("WIFI", "Estado Wi-Fi: %s (red \"%s\")", textoWifi(s), WIFI_SSID);
      if (s == 1) LOG("WIFI", "  No encuentra la red: revisa el nombre (mayusculas/espacios) y que sea de 2.4 GHz.");
      if (s == 4 || s == 6) LOG("WIFI", "  Revisa la contrasena WIFI_PASS en secrets.h.");
    }
    wifiEstadoAnterior = s;
  }
  if (s != WL_CONNECTED && ahora - tAvisoWifi >= 10000UL) {
    tAvisoWifi = ahora;
    LOGW("WIFI", "Sin conexion a \"%s\" desde hace %lu s (%s). La automatizacion local sigue funcionando.",
         WIFI_SSID, (ahora - tInicioConexionWifi) / 1000UL, textoWifi(s));
  }
}

void alConectar() {
  long rssi = WiFi.RSSI();
  LOG("WIFI", "CONECTADO a \"%s\" en %lu s | IP placa %s | router %s | senal %ld dBm (%s) | canal %d",
      WiFi.SSID().c_str(), (millis() - tInicioConexionWifi) / 1000UL,
      WiFi.localIP().toString().c_str(), WiFi.gatewayIP().toString().c_str(),
      rssi, calidadSenal(rssi), WiFi.channel());
  revisarIpServidor();
  leerConfig();

  if (foco.encendido) {
    encolarReporte(foco.nombre, true, enManual(foco, millis()) ? "MANUAL" : "AUTO",
                   "estado al reconectar", -1);
  }
  if (vent.encendido) {
    encolarReporte(vent.nombre, true, enManual(vent, millis()) ? "MANUAL" : "AUTO",
                   "estado al reconectar", -1);
  }
  if (colaCantidad > 0) {
    LOG("COLA", "Hay %d acciones pendientes de enviar al servidor.", colaCantidad);
  }
}

// =====================================================================
// ALEXA / SINRIC PRO
// =====================================================================
#if USAR_ALEXA
bool alexaPowerState(const String& deviceId, bool& state) {
  Aparato* aparato = nullptr;
  if (deviceId == foco.idSinric)      aparato = &foco;
  else if (deviceId == vent.idSinric) aparato = &vent;

  if (aparato == nullptr) {
    LOGE("ALEXA", "Orden para un Device Id desconocido: %s", deviceId.c_str());
    LOG("ALEXA", "  Conocidos: foco=%s | ventilador=%s. Revisa SINRIC_ID_* en secrets.h.",
        foco.idSinric, vent.idSinric);
    return false;
  }

  LOG("ALEXA", "Orden de voz/app de Alexa: %s -> %s. Queda en MANUAL %lu min.",
      aparato->etiqueta, state ? "ON" : "OFF", MANUAL_MS / 60000UL);
  aparato->manualHasta = millis() + MANUAL_MS;
  cambioDesdeAlexa = true;
  cambiar(*aparato, state, "MANUAL", "Alexa", -1);
  cambioDesdeAlexa = false;
  return true;
}

void alConectarSinric() {
  sinricConectado = true;
  avisoSinricLento = false;
  LOG("ALEXA", "Conectado a Sinric Pro. Ya puedes usar \"Alexa, enciende el foco\".");
  avisarAlexa(foco);
  avisarAlexa(vent);
}

void alDesconectarSinric() {
  sinricConectado = false;
  LOGW("ALEXA", "Desconectado de Sinric Pro. Se reconecta solo. Si no vuelve, revisa que la red "
                "tenga internet y SINRIC_APP_KEY / SINRIC_APP_SECRET.");
}

void iniciarSinric() {
  SinricProSwitch& sFoco = SinricPro[foco.idSinric];
  sFoco.onPowerState(alexaPowerState);
  SinricProSwitch& sVent = SinricPro[vent.idSinric];
  sVent.onPowerState(alexaPowerState);

  SinricPro.onConnected(alConectarSinric);
  SinricPro.onDisconnected(alDesconectarSinric);

  LOG("ALEXA", "Iniciando Sinric Pro (foco=%s, ventilador=%s)...", foco.idSinric, vent.idSinric);
  SinricPro.begin(SINRIC_APP_KEY, SINRIC_APP_SECRET);
  sinricIniciado = true;
  tSinricIniciado = millis();
}

void vigilarSinric(unsigned long ahora) {
  if (sinricIniciado && !sinricConectado && !avisoSinricLento && ahora - tSinricIniciado > 20000UL) {
    avisoSinricLento = true;
    LOGW("ALEXA", "Despues de 20 s no hay conexion con Sinric Pro. Causas comunes:");
    LOG("ALEXA", "  1) La red no tiene internet (Wi-Fi del Tec con portal de acceso -> usa hotspot).");
    LOG("ALEXA", "  2) SINRIC_APP_KEY o SINRIC_APP_SECRET mal copiados en secrets.h.");
    LOG("ALEXA", "  El resto del sistema (sensores, app, backend) sigue funcionando sin Alexa.");
  }
}
#endif

// =====================================================================
// RESUMEN PERIODICO
// =====================================================================
void lineaAparato(const Aparato& a, unsigned long ahora) {
  char control[48];
  if (enManual(a, ahora)) {
    unsigned long resta = (a.manualHasta - ahora) / 1000UL;
    snprintf(control, sizeof(control), "MANUAL (quedan %lu:%02lu)", resta / 60UL, resta % 60UL);
  } else {
    snprintf(control, sizeof(control), "automatico");
  }
  LOG("ESTADO", "%-24s %-3s | control: %s", a.etiqueta, a.encendido ? "ON" : "OFF", control);
}

void imprimirResumen(unsigned long ahora) {
  char tb[16];
  textoTemperatura(tb, sizeof(tb), temperatura);
  LOG("ESTADO", "==================== RESUMEN ====================");
  if (ahora < PIR_CALENTAMIENTO_MS) {
    LOG("ESTADO", "Habitacion: PIR CALENTANDO (faltan %lu s, aun no cuenta movimiento)",
        (PIR_CALENTAMIENTO_MS - ahora) / 1000UL);
  } else if (ocupado(ahora)) {
    unsigned long resta = (limiteSinMovMs() - (ahora - ultimaPresenciaMs)) / 1000UL;
    LOG("ESTADO", "Habitacion: OCUPADA | ultimo movimiento hace %lu s | se apaga todo en %lu:%02lu "
                  "si no hay mas movimiento", (ahora - ultimaPresenciaMs) / 1000UL, resta / 60UL, resta % 60UL);
  } else if (ultimaPresenciaMs == 0) {
    LOG("ESTADO", "Habitacion: VACIA (sin movimiento desde que arranco)");
  } else {
    LOG("ESTADO", "Habitacion: VACIA (ultimo movimiento hace %lu s)", (ahora - ultimaPresenciaMs) / 1000UL);
  }
  LOG("ESTADO", "PIR: salida %s | detecciones %lu | temporizador %d min (minutos_sin_mov)",
      presente ? "HIGH" : "LOW", totalDeteccionesPir, minutos_sin_mov);
  LOG("ESTADO", "DHT11: %s (%s; ventilador ON >= %.1f, OFF <= %.1f) | fallos seguidos %d, total %lu",
      tb, (!isnan(temperatura) && temperatura >= temp_max_c) ? "CALOR" : "normal",
      temp_max_c, temp_max_c - histeresis_c, fallosDht, totalFallosDht);
  LOG("ESTADO", "LDR: %d/1023 (%s; foco ON si < %d, OFF si > %d)", luz,
      luz < luz_min ? "OSCURO" : (luz > luz_min + LDR_HISTERESIS ? "hay luz" : "zona intermedia: se mantiene"),
      luz_min, luz_min + LDR_HISTERESIS);
  lineaAparato(foco, ahora);
  lineaAparato(vent, ahora);

  if (WiFi.status() == WL_CONNECTED) {
    long rssi = WiFi.RSSI();
    LOG("ESTADO", "Wi-Fi: \"%s\" | IP %s | senal %ld dBm (%s)",
        WiFi.SSID().c_str(), WiFi.localIP().toString().c_str(), rssi, calidadSenal(rssi));
    if (servidorOk) {
      LOG("ESTADO", "Servidor: OK (%s) | ultimo HTTP %d | lecturas guardadas %lu",
          SERVIDOR, ultimoHttp, lecturasEnviadas);
    } else {
      LOG("ESTADO", "Servidor: SIN RESPUESTA (%s) | %d intentos fallidos | ultimo: %s",
          SERVIDOR, fallosServidor,
          ultimoHttp < 0 ? HTTPClient::errorToString(ultimoHttp).c_str() : "aun no hay respuesta");
    }
  } else {
    LOG("ESTADO", "Wi-Fi: %s (red \"%s\") | servidor no disponible", textoWifi(WiFi.status()), WIFI_SSID);
  }
  LOG("ESTADO", "Cola de acciones: %d/%d pendientes | descartadas %lu", colaCantidad, MAX_REPORTES, reportesDescartados);
#if USAR_ALEXA
  LOG("ESTADO", "Alexa: %s", !sinricIniciado ? "esperando Wi-Fi"
                           : (sinricConectado ? "conectada a Sinric Pro" : "NO conectada a Sinric Pro"));
#else
  LOG("ESTADO", "Alexa: desactivada (USAR_ALEXA = 0)");
#endif
  LOG("ESTADO", "Memoria libre: %u bytes | encendida hace %lu s", ESP.getFreeHeap(), ahora / 1000UL);
  if (ESP.getFreeHeap() < 8000) {
    LOGW("ESTADO", "Queda poca memoria. Si la placa se reinicia sola, avisa.");
  }
  LOG("ESTADO", "=================================================");
}

// =====================================================================
// SETUP
// =====================================================================
void setup() {
  moverRele(PIN_RELE_FOCO, false);
  moverRele(PIN_RELE_VENT1, false);
  moverRele(PIN_RELE_VENT2, false);

  Serial.begin(115200);
  Serial.println();
  Serial.println();
  LOG("INICIO", "=== TECbox firmware %s - DHT11 + LDR + PIR + Wi-Fi + Alexa ===", FIRMWARE_VERSION);

  String motivoReinicio = ESP.getResetReason();
  LOG("INICIO", "Motivo del ultimo reinicio: %s", motivoReinicio.c_str());
  if (motivoReinicio.indexOf("Watchdog") >= 0 || motivoReinicio.indexOf("Exception") >= 0) {
    LOGW("INICIO", "La placa se reinicio por un fallo, no por encenderla. Si pasa al activar un "
                   "relevador, revisa la alimentacion (los reles pueden tirar el voltaje).");
  }

  LOG("INICIO", "Pines: DHT11=D5 | LDR=A0 | PIR=D2 | rele foco=D1 | reles ventiladores=D7+D6");
  LOG("INICIO", "Nombres en la BD: foco=\"%s\" | ventilador=\"%s\"", NOMBRE_LUZ, NOMBRE_VENT);
  LOG("INICIO", "Umbrales por defecto (hasta leer los del servidor): temp_max=%.1f C, histeresis=%.1f C, "
                "luz_min=%d, minutos_sin_mov=%d", temp_max_c, histeresis_c, luz_min, minutos_sin_mov);
  LOG("INICIO", "Logica: movimiento + oscuro -> foco | movimiento + calor -> ventiladores | "
                "%d min sin movimiento -> todo OFF", minutos_sin_mov);
  LOG("INICIO", "Red: \"%s\" | servidor: %s", WIFI_SSID, SERVIDOR);
  LOG("INICIO", "Depuracion: resumen=%s cada %lu s | HTTP detallado=%s | sensores detallado=%s",
      MOSTRAR_RESUMEN ? "si" : "no", CADA_RESUMEN_MS / 1000UL,
      DEBUG_HTTP ? "si" : "no", DEBUG_SENSORES ? "si" : "no");

  pinMode(PIN_PIR, INPUT);
  pirAnteriorActivo = (digitalRead(PIN_PIR) == PIR_NIVEL_ACTIVO);
  presente = pirAnteriorActivo;
  if (pirAnteriorActivo) {
    LOG("PIR", "Al arrancar la salida del PIR ya esta en HIGH: no cuenta como deteccion hasta que vuelva a LOW.");
  }
  LOG("PIR", "Se ignoraran detecciones los primeros %lu s mientras el sensor se estabiliza.",
      PIR_CALENTAMIENTO_MS / 1000UL);

  dht.begin();

  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  tInicioConexionWifi = millis();
  mac = WiFi.macAddress();
  LOG("INICIO", "MAC de esta placa: %s  (debe estar en estacion.mac_address)", mac.c_str());
  LOG("WIFI", "Conectando a \"%s\"... (el programa no espera: los sensores ya funcionan)", WIFI_SSID);
}

// =====================================================================
// LOOP
// =====================================================================
void loop() {
  unsigned long ahora = millis();

  // 1) Sensores y automatizacion local (funciona sin Wi-Fi)
  leerSensores(ahora);
  revisarFinManual(foco, ahora);
  revisarFinManual(vent, ahora);
  automatizar(ahora);

  // 2) Conexion / desconexion de Wi-Fi
  vigilarWifi(ahora);
  bool conectado = (WiFi.status() == WL_CONNECTED);
  if (conectado && !estabaConectado) {
    alConectar();
#if USAR_ALEXA
    if (!sinricIniciado) iniciarSinric();
#endif
  }
  if (!conectado && estabaConectado) {
    LOGW("WIFI", "Se perdio el Wi-Fi. La automatizacion local continua y las acciones se guardan en la cola.");
    servidorOk = false;
    tInicioConexionWifi = ahora;
  }
  estabaConectado = conectado;

  // 3) Alexa y backend
  if (conectado) {
#if USAR_ALEXA
    SinricPro.handle();
    vigilarSinric(ahora);
#endif
    vaciarCola();
    if (ahora - tLecturaServidor >= CADA_LECTURA_MS) {
      tLecturaServidor = ahora;
      enviarLecturas();
    }
    if (ahora - tComandoServidor >= CADA_COMANDO_MS) {
      tComandoServidor = ahora;
      revisarComando();
    }
    if (ahora - tConfigServidor >= CADA_CONFIG_MS) {
      tConfigServidor = ahora;
      leerConfig();
    }
  }

  // 4) Resumen periodico
  if (MOSTRAR_RESUMEN && ahora - tResumen >= CADA_RESUMEN_MS) {
    tResumen = ahora;
    imprimirResumen(ahora);
  }
}
