-- Categorías de servicios (Barbería, Tattoo, Manicura...): cada una con color, horario semanal propio
-- (null = el del local) y los profesionales que la atienden (vacío = todos).
CREATE TABLE IF NOT EXISTS service_categories (
  id          SERIAL PRIMARY KEY,
  shop_id     INT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  name        VARCHAR(60) NOT NULL,
  color       VARCHAR(9)  NOT NULL DEFAULT '#FFD100',
  schedule    JSONB,
  barber_ids  INT[],
  sort_order  INT,
  active      BOOLEAN DEFAULT TRUE,
  created_at  TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_service_categories_shop ON service_categories(shop_id);
-- Servicio sin categoría = categoría "General" (su nombre, color, horario y profesionales se guardan en shops.general_category)
ALTER TABLE services ADD COLUMN IF NOT EXISTS category_id INT;
ALTER TABLE shops ADD COLUMN IF NOT EXISTS general_category JSONB;
-- Reserva combinada: un turno por categoría, uno después del otro, enlazados por chain_id (en el orden que eligió el cliente)
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS category_id INT;
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS chain_id VARCHAR(40);
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS chain_pos INT;
CREATE INDEX IF NOT EXISTS idx_appointments_chain ON appointments(chain_id) WHERE chain_id IS NOT NULL;
