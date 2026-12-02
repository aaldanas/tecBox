-- =====================================================================
-- TECbox - Ajustes con los datos REALES del hardware
-- Llena los valores marcados con  <-- y ejecútalo una vez en phpMyAdmin (pestaña SQL).
-- La MAC la imprime el NodeMCU en el Monitor serie al arrancar ("MAC: ...").
-- =====================================================================
USE casa_inteligente;

-- 1) MAC real de la caja (una sola habitación: Recámara)
UPDATE estacion SET mac_address = 'AA:BB:CC:11:22:33' WHERE nombre = 'Estación recámara';  -- <-- MAC real

-- 2) Potencia real (watts) para el cálculo de kWh
--    Ventilador: suma de los DOS ventiladores (se encienden juntos)
UPDATE actuador SET potencia_w = 9.00 WHERE nombre IN ('led', 'foco');   -- <-- watts del foco
UPDATE actuador SET potencia_w = 5.00 WHERE nombre = 'ventilador';       -- <-- watts de los 2 ventiladores

-- 3) Pines reales (solo informativo, aparece en "Sensores")
UPDATE sensor SET pin = 'D0/D2' WHERE nombre = 'movimiento';
UPDATE actuador SET pin = 'D1' WHERE nombre IN ('led', 'foco');

-- 4) Umbrales de la demo: escala de la LDR del NodeMCU (0-1023) y 1 minuto sin nadie
UPDATE configuracion_estacion SET luz_min = 300, minutos_sin_mov = 1, actualizado_en = UTC_TIMESTAMP();

-- 5) (Opcional) renombrar "led" a "foco": si lo haces, cambia también NOMBRE_LUZ en el firmware
-- UPDATE actuador SET nombre = 'foco' WHERE nombre = 'led';
