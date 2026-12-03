-- Agrega tiempo de apagado independiente para el ventilador.
-- El firmware sigue usando minutos_sin_mov para ambos dispositivos;
-- este campo es para la app hasta que se actualice el firmware.
ALTER TABLE configuracion_estacion
  ADD COLUMN minutos_sin_mov_vent INT NOT NULL DEFAULT 10
  AFTER minutos_sin_mov;
