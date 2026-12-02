/*
  =====================================================================
  TECbox - Firmware completo (pasos 7, 8 y 9)
  Placa: NodeMCU 1.0 (ESP-12E Module) - ESP8266 - Arduino IDE
  ---------------------------------------------------------------------
  Qué hace:
    - Lee temperatura (DHT11), luz (LDR) y presencia (HC-SR04).
    - Decide SOLO, en la placa, aunque se caiga el Wi-Fi:
        poca luz + alguien      -> foco ON
        calor + alguien         -> ventilador ON (con histéresis para apagar)
        N minutos sin nadie     -> apaga todo
    - Botones físicos: cada uno prende/apaga su aparato (manda 5 min).
    - Cada 5 s manda lecturas al servidor; cada 2 s pregunta si hay órdenes
      de la app; cada 30 s relee los umbrales.
    - Cada cambio de un aparato se reporta con origen AUTO o MANUAL y su motivo.
    - (Opcional) Alexa con la librería Espalexa.
  Nunca usa delay(): todo con millis().

  Librerías (Programa > Incluir librería > Administrar bibliotecas):
    - "DHT sensor library" (Adafruit)  + "Adafruit Unified Sensor"
    - "ArduinoJson" (Benoit Blanchon), versión 7.x
    - "Espalexa" (Aircoookie)  -> solo si USAR_ALEXA = 1
  Placa: Herramientas > Placa > ESP8266 > NodeMCU 1.0 (ESP-12E Module)
  Monitor serie: 115200 baudios.

  Antes de subir: copia secrets.h.example como secrets.h y llénalo.
  =====================================================================
*/

#include <ESP8266WiFi.h>
#include <ESP8266HTTPClient.h>
#include <WiFiClient.h>
#include <ArduinoJson.h>
#include <DHT.h>
#include "secrets.h"

// =====================================================================
// AJUSTES (revisa esta sección con tu hardware)
// =====================================================================
#define USAR_ALEXA        0      // 1 = activar Alexa (necesita Echo en el mismo Wi-Fi y la librería Espalexa)
#define NOMBRE_CUARTO     "recamara"   // para los nombres en Alexa: "foco recamara", "ventilador recamara"

// Nombres de los aparatos EXACTAMENTE como están en la tabla "actuador" de la BD
#define NOMBRE_LUZ        "led"        // cámbialo a "foco" si renombran el actuador en la BD
#define NOMBRE_VENT       "ventilador"

// ---- Pines (SUPOSICIÓN: confirma con tu cableado) ----
#define PIN_DHT           D5
#define PIN_LDR           A0
#define PIN_TRIG          D0     // HC-SR04 TRIG
#define PIN_ECHO          D2     // HC-SR04 ECHO  ¡con divisor de voltaje (5 V -> 3.3 V)!
#define PIN_RELE_FOCO     D1
#define PIN_RELE_VENT1    D7
#define PIN_RELE_VENT2    D6
#define PIN_BOTON_FOCO    D3     // botón a GND (no lo presiones al encender la placa)
#define PIN_BOTON_VENT    D4     // botón a GND

// ---- Comportamiento ----
#define LDR_INVERTIDA     false  // true si en tu circuito MÁS luz da un número MÁS bajo
#define DISTANCIA_PRESENCIA_CM 60   // algo más cerca que esto = hay alguien
#define MANUAL_MS         (5UL * 60UL * 1000UL)  // una orden manual manda 5 minutos

// ---- Tiempos (ms) ----
#define CADA_LECTURA_MS   5000UL
#define CADA_COMANDO_MS   2000UL
#define CADA_CONFIG_MS    30000UL
#define CADA_DHT_MS       2500UL
#define CADA_DISTANCIA_MS 200UL
#define PRESENCIA_RETENER_MS 3000UL   // "hay alguien" se mantiene 3 s tras la última detección
#define HTTP_TIMEOUT_MS   1500

// =====================================================================
// Estado
// =====================================================================
DHT dht(PIN_DHT, DHT11);

// Umbrales (se sobrescriben con los del servidor; estos sirven si no hay Wi-Fi)
float temp_max_c = 28.0;
float histeresis_c = 1.5;
int   luz_min = 300;
int   minutos_sin_mov = 1;

// Lecturas actuales
float temperatura = NAN;
int   luz = 0;
bool  presente = false;
unsigned long ultimaPresenciaMs = 0;

// Aparatos
struct Aparato {
  const char* nombre;      // como en la BD
  bool encendido;
  unsigned long manualHasta;  // millis() hasta donde manda la orden manual (0 = automático)
};
Aparato foco = { NOMBRE_LUZ, false, 0 };
Aparato vent = { NOMBRE_VENT, false, 0 };

// Cola de reportes al servidor: si no hay Wi-Fi, se guardan y se envían después
struct Reporte {
  char actuador[16];
  bool encender;
  char origen[8];
  char motivo[60];
  long idComando;          // -1 = sin comando
};
const int MAX_REPORTES = 12;
Reporte cola[MAX_REPORTES];
int colaInicio = 0, colaCantidad = 0;

// Temporizadores
unsigned long tLectura = 0, tComando = 0, tConfig = 0, tDht = 0, tDistancia = 0;
bool estabaConectado = false;
String mac;

// Botones (antirrebote)
struct Boton { uint8_t pin; bool ultimoEstable; bool ultimoLeido; unsigned long cambioMs; };
Boton botonFoco = { PIN_BOTON_FOCO, HIGH, HIGH, 0 };
Boton botonVent = { PIN_BOTON_VENT, HIGH, HIGH, 0 };

#if USAR_ALEXA
#include <Espalexa.h>
Espalexa espalexa;
EspalexaDevice* alexaFoco;
EspalexaDevice* alexaVent;
void AlexaSincronizar();   // declarada antes porque cambiar() la usa
#endif

// =====================================================================
// Relevadores (mismo truco del código del compañero):
//   encender = salida en LOW (módulo activo en bajo)
//   apagar   = pin como entrada (alta impedancia), porque 3.3 V a veces no apaga un módulo de 5 V
// =====================================================================
void moverRele(uint8_t pin, bool encender) {
  if (encender) { pinMode(pin, OUTPUT); digitalWrite(pin, LOW); }
  else          { pinMode(pin, INPUT); }
}

void aplicarSalidas() {
  moverRele(PIN_RELE_FOCO, foco.encendido);
  moverRele(PIN_RELE_VENT1, vent.encendido);
  moverRele(PIN_RELE_VENT2, vent.encendido);
}

// =====================================================================
// Reportes al servidor
// =====================================================================
void encolarReporte(const char* actuador, bool encender, const char* origen, const char* motivo, long idComando) {
  if (colaCantidad == MAX_REPORTES) {            // cola llena: se descarta el más viejo
    colaInicio = (colaInicio + 1) % MAX_REPORTES;
    colaCantidad--;
  }
  Reporte& r = cola[(colaInicio + colaCantidad) % MAX_REPORTES];
  strncpy(r.actuador, actuador, sizeof(r.actuador) - 1); r.actuador[sizeof(r.actuador) - 1] = '\0';
  strncpy(r.origen, origen, sizeof(r.origen) - 1);       r.origen[sizeof(r.origen) - 1] = '\0';
  strncpy(r.motivo, motivo, sizeof(r.motivo) - 1);       r.motivo[sizeof(r.motivo) - 1] = '\0';
  r.encender = encender;
  r.idComando = idComando;
  colaCantidad++;
}

// Cambia un aparato, actualiza relevadores y deja el reporte en la cola
void cambiar(Aparato& a, bool encender, const char* origen, const char* motivo, long idComando) {
  bool cambio = a.encendido != encender;
  a.encendido = encender;
  aplicarSalidas();
  Serial.printf("[%s] %s -> %s (%s: %s)\n", a.nombre, cambio ? "cambia" : "igual", encender ? "ON" : "OFF", origen, motivo);
  // Las órdenes con id_comando SIEMPRE se confirman, aunque el estado no cambie
  if (cambio || idComando >= 0) encolarReporte(a.nombre, encender, origen, motivo, idComando);
#if USAR_ALEXA
  AlexaSincronizar();
#endif
}

bool enviarJson(const String& ruta, const JsonDocument& doc, int& codigo) {
  WiFiClient cliente;
  HTTPClient http;
  http.setTimeout(HTTP_TIMEOUT_MS);
  if (!http.begin(cliente, String(SERVIDOR) + ruta)) return false;
  http.addHeader("Content-Type", "application/json");
  String cuerpo;
  serializeJson(doc, cuerpo);
  codigo = http.POST(cuerpo);
  http.end();
  return codigo > 0;
}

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
    if (r.idComando >= 0) doc["id_comando"] = r.idComando; else doc["id_comando"] = nullptr;
    int codigo = 0;
    if (!enviarJson("/api/acciones", doc, codigo)) return;   // sin respuesta: se reintenta después
    if (codigo >= 500) return;                                // error del servidor: reintentar
    // 201 = guardado; 4xx = dato rechazado (no tiene caso reintentarlo)
    if (codigo != 201) Serial.printf("[acciones] respuesta %d, se descarta\n", codigo);
    colaInicio = (colaInicio + 1) % MAX_REPORTES;
    colaCantidad--;
  }
}

// =====================================================================
// Sensores
// =====================================================================
void leerDistancia() {
  digitalWrite(PIN_TRIG, LOW);
  delayMicroseconds(2);
  digitalWrite(PIN_TRIG, HIGH);
  delayMicroseconds(10);
  digitalWrite(PIN_TRIG, LOW);
  // Máximo 25 ms de espera (~4 m). No es delay(): es la medición misma del pulso.
  unsigned long duracion = pulseIn(PIN_ECHO, HIGH, 25000UL);
  if (duracion == 0) return;                       // sin eco: nada enfrente
  float cm = duracion / 58.0;
  if (cm > 2 && cm < DISTANCIA_PRESENCIA_CM) ultimaPresenciaMs = millis();
}

void leerSensores(unsigned long ahora) {
  if (ahora - tDistancia >= CADA_DISTANCIA_MS) { tDistancia = ahora; leerDistancia(); }
  presente = (ultimaPresenciaMs != 0) && (ahora - ultimaPresenciaMs < PRESENCIA_RETENER_MS);

  if (ahora - tDht >= CADA_DHT_MS) {
    tDht = ahora;
    float t = dht.readTemperature();
    temperatura = t;                                // NAN si falló (se manda null)
    int crudo = analogRead(PIN_LDR);                // 0-1023
    luz = LDR_INVERTIDA ? 1023 - crudo : crudo;
  }
}

// =====================================================================
// Automatización local (las reglas de contrato-api.md)
// =====================================================================
bool enManual(const Aparato& a, unsigned long ahora) {
  return a.manualHasta != 0 && (long)(a.manualHasta - ahora) > 0;
}

void automatizar(unsigned long ahora) {
  unsigned long limiteSinNadie = (unsigned long)minutos_sin_mov * 60UL * 1000UL;
  bool sinNadie = (ultimaPresenciaMs == 0) || (ahora - ultimaPresenciaMs >= limiteSinNadie);

  if (!enManual(foco, ahora)) {
    foco.manualHasta = 0;
    if (!foco.encendido && presente && luz < luz_min) cambiar(foco, true, "AUTO", "poca luz y movimiento", -1);
    else if (foco.encendido && sinNadie)              cambiar(foco, false, "AUTO", "sin movimiento", -1);
  }

  if (!enManual(vent, ahora)) {
    vent.manualHasta = 0;
    bool hayTemp = !isnan(temperatura);
    if (!vent.encendido && presente && hayTemp && temperatura >= temp_max_c)
      cambiar(vent, true, "AUTO", "temp>max y movimiento", -1);
    else if (vent.encendido && sinNadie)
      cambiar(vent, false, "AUTO", "sin movimiento", -1);
    else if (vent.encendido && hayTemp && temperatura <= temp_max_c - histeresis_c)
      cambiar(vent, false, "AUTO", "temperatura normal (histéresis)", -1);
  }
}

// =====================================================================
// Botones físicos (funcionan siempre, con o sin Wi-Fi)
// =====================================================================
bool presionado(Boton& b, unsigned long ahora) {
  bool leido = digitalRead(b.pin);
  if (leido != b.ultimoLeido) { b.ultimoLeido = leido; b.cambioMs = ahora; }
  if (ahora - b.cambioMs > 50 && leido != b.ultimoEstable) {
    b.ultimoEstable = leido;
    return leido == LOW;                            // flanco de bajada = presionado
  }
  return false;
}

void revisarBotones(unsigned long ahora) {
  if (presionado(botonFoco, ahora)) {
    foco.manualHasta = ahora + MANUAL_MS;
    cambiar(foco, !foco.encendido, "MANUAL", "botón", -1);
  }
  if (presionado(botonVent, ahora)) {
    vent.manualHasta = ahora + MANUAL_MS;
    cambiar(vent, !vent.encendido, "MANUAL", "botón", -1);
  }
}

// =====================================================================
// Comunicación con el servidor
// =====================================================================
void enviarLecturas() {
  JsonDocument doc;
  doc["mac"] = mac;
  if (isnan(temperatura)) doc["temperatura"] = nullptr; else doc["temperatura"] = round(temperatura * 10) / 10.0;
  doc["luz"] = luz;
  doc["movimiento"] = presente;
  doc["firmware"] = "1.0";
  int codigo = 0;
  if (enviarJson("/api/lecturas", doc, codigo)) {
    Serial.printf("[lecturas] T=%.1f L=%d P=%d -> %d\n", temperatura, luz, presente, codigo);
    if (codigo == 404) Serial.println("  La MAC no está en la BD: revisa la tabla 'estacion'.");
  } else {
    Serial.println("[lecturas] sin respuesta del servidor");
  }
}

bool pedirJson(const String& ruta, JsonDocument& doc, int& codigo) {
  WiFiClient cliente;
  HTTPClient http;
  http.setTimeout(HTTP_TIMEOUT_MS);
  if (!http.begin(cliente, String(SERVIDOR) + ruta)) return false;
  codigo = http.GET();
  bool ok = false;
  if (codigo == 200) ok = !deserializeJson(doc, http.getString());
  http.end();
  return ok;
}

void revisarComando() {
  JsonDocument doc;
  int codigo = 0;
  if (!pedirJson("/api/comando-pendiente?mac=" + mac, doc, codigo)) return;   // 204 = no hay órdenes

  long idComando = doc["id_comando"] | -1L;
  const char* actuador = doc["actuador"] | "";
  const char* accion = doc["accion"] | "";
  const char* motivo = doc["motivo"] | "orden desde la app";

  Aparato* a = nullptr;
  if (strcmp(actuador, foco.nombre) == 0) a = &foco;
  else if (strcmp(actuador, vent.nombre) == 0) a = &vent;
  if (a == nullptr) { Serial.printf("[comando] actuador desconocido: %s\n", actuador); return; }

  if (strcmp(accion, "AUTO") == 0) {
    // Volver a automático: se libera el modo manual y se confirma con el estado actual
    a->manualHasta = 0;
    cambiar(*a, a->encendido, "AUTO", "regresó a automático", idComando);
  } else {
    a->manualHasta = millis() + MANUAL_MS;
    cambiar(*a, strcmp(accion, "OFF") != 0, "MANUAL", motivo, idComando);
  }
}

void leerConfig() {
  JsonDocument doc;
  int codigo = 0;
  if (!pedirJson("/api/config?mac=" + mac, doc, codigo)) return;
  temp_max_c      = doc["temp_max_c"] | temp_max_c;
  histeresis_c    = doc["histeresis_c"] | histeresis_c;
  luz_min         = doc["luz_min"] | luz_min;
  minutos_sin_mov = doc["minutos_sin_mov"] | minutos_sin_mov;
  Serial.printf("[config] max=%.1f hist=%.1f luz_min=%d min_sin_mov=%d\n", temp_max_c, histeresis_c, luz_min, minutos_sin_mov);
}

// Al (re)conectar: avisar al servidor qué está encendido (el watchdog pudo marcarlo OFF)
void alConectar() {
  Serial.print("[wifi] conectado, IP ");
  Serial.println(WiFi.localIP());
  leerConfig();
  if (foco.encendido) encolarReporte(foco.nombre, true, enManual(foco, millis()) ? "MANUAL" : "AUTO", "estado al reconectar", -1);
  if (vent.encendido) encolarReporte(vent.nombre, true, enManual(vent, millis()) ? "MANUAL" : "AUTO", "estado al reconectar", -1);
}

// =====================================================================
// Alexa (opcional)
// =====================================================================
#if USAR_ALEXA
void AlexaSincronizar() {
  if (alexaFoco) alexaFoco->setValue(foco.encendido ? 255 : 0);
  if (alexaVent) alexaVent->setValue(vent.encendido ? 255 : 0);
}
void alexaCambioFoco(uint8_t brillo) {
  foco.manualHasta = millis() + MANUAL_MS;
  cambiar(foco, brillo > 0, "MANUAL", "Alexa", -1);
}
void alexaCambioVent(uint8_t brillo) {
  vent.manualHasta = millis() + MANUAL_MS;
  cambiar(vent, brillo > 0, "MANUAL", "Alexa", -1);
}
#endif

// =====================================================================
// setup / loop
// =====================================================================
void setup() {
  // Lo primero: todo apagado para que nada arranque solo
  moverRele(PIN_RELE_FOCO, false);
  moverRele(PIN_RELE_VENT1, false);
  moverRele(PIN_RELE_VENT2, false);

  Serial.begin(115200);
  Serial.println("\n=== TECbox firmware 1.0 ===");

  pinMode(PIN_TRIG, OUTPUT);
  digitalWrite(PIN_TRIG, LOW);
  pinMode(PIN_ECHO, INPUT);
  pinMode(PIN_BOTON_FOCO, INPUT_PULLUP);
  pinMode(PIN_BOTON_VENT, INPUT_PULLUP);
  dht.begin();

  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASS);   // no se espera aquí: el loop sigue funcionando sin Wi-Fi
  mac = WiFi.macAddress();
  Serial.print("MAC: ");
  Serial.println(mac);

#if USAR_ALEXA
  alexaFoco = new EspalexaDevice(String("foco ") + NOMBRE_CUARTO, alexaCambioFoco, 0);
  alexaVent = new EspalexaDevice(String("ventilador ") + NOMBRE_CUARTO, alexaCambioVent, 0);
  espalexa.addDevice(alexaFoco);
  espalexa.addDevice(alexaVent);
  // espalexa.begin() se llama al conectar el Wi-Fi (ver loop)
#endif
}

void loop() {
  unsigned long ahora = millis();

  // 1) Siempre (con o sin Wi-Fi): sensores, botones y automatización local
  leerSensores(ahora);
  revisarBotones(ahora);
  automatizar(ahora);

  // 2) Red
  bool conectado = WiFi.status() == WL_CONNECTED;
  if (conectado && !estabaConectado) {
    alConectar();
#if USAR_ALEXA
    static bool alexaIniciado = false;
    if (!alexaIniciado) { espalexa.begin(); alexaIniciado = true; }
#endif
  }
  if (!conectado && estabaConectado) Serial.println("[wifi] desconectado: sigo en modo local");
  estabaConectado = conectado;

  if (conectado) {
#if USAR_ALEXA
    espalexa.loop();
#endif
    vaciarCola();
    if (ahora - tLectura >= CADA_LECTURA_MS) { tLectura = ahora; enviarLecturas(); }
    if (ahora - tComando >= CADA_COMANDO_MS) { tComando = ahora; revisarComando(); }
    if (ahora - tConfig >= CADA_CONFIG_MS)   { tConfig = ahora; leerConfig(); }
  }
}
