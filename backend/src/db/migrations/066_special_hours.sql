-- Horarios especiales por fecha: { "2026-12-08": [{ "start": "08:00", "end": "13:00" }], ... }
-- Para esa fecha reemplazan al horario semanal (sirven también para abrir un día que normalmente está cerrado).
ALTER TABLE shops ADD COLUMN IF NOT EXISTS special_hours JSONB;
