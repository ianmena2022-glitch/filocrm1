-- Días no laborables y horarios especiales de barberos puntuales (los carga el dueño):
--   barber_closed_days:   { "2026-12-15": [12, 14] }                         → esos barberos no atienden esa fecha
--   barber_special_hours: { "2026-12-15": { "12": [{ "start": "10:00", "end": "14:00" }] } } → horario de ese barbero esa fecha
ALTER TABLE shops ADD COLUMN IF NOT EXISTS barber_closed_days JSONB;
ALTER TABLE shops ADD COLUMN IF NOT EXISTS barber_special_hours JSONB;
