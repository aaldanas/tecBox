#pragma once

// ---- Wi-Fi (2.4 GHz; para Alexa debe tener internet) ----
#define WIFI_SSID         "XXXXXXX"
#define WIFI_PASS         "XXXXXXXXXXX"

// ---- Backend en la laptop (sin "/" al final) ----
#define SERVIDOR          "http://@ip:3000"

// ---- Sinric Pro (solo si USAR_ALEXA = 1) ----
// portal.sinric.pro > Credentials: APP KEY y APP SECRET
#define SINRIC_APP_KEY    "xxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxx"
#define SINRIC_APP_SECRET "xxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxx-xxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxx"
// portal.sinric.pro > Devices: el "Device Id" de cada uno (24 caracteres)
#define SINRIC_ID_FOCO    "xxxxxxxxxxxxxxxxxxxxxxxx"
#define SINRIC_ID_VENT    "xxxxxxxxxxxxxxxxxxxxxxxx"