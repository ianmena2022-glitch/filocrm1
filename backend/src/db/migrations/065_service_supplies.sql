-- Consumo de insumos fijado por servicio ("receta"): al cobrar un turno, la ventana de insumos
-- aparece con estas cantidades ya cargadas. Los insumos se gastan de a poco (0,05 frasco de gel),
-- así que el stock y los movimientos pasan a aceptar decimales (hasta 3).
ALTER TABLE products ALTER COLUMN stock TYPE NUMERIC(12,3) USING stock::numeric;
ALTER TABLE products ALTER COLUMN stock_min TYPE NUMERIC(12,3) USING stock_min::numeric;
ALTER TABLE product_stock_movements ALTER COLUMN cantidad TYPE NUMERIC(12,3) USING cantidad::numeric;
ALTER TABLE product_stock_movements ALTER COLUMN stock_antes TYPE NUMERIC(12,3) USING stock_antes::numeric;
ALTER TABLE product_stock_movements ALTER COLUMN stock_despues TYPE NUMERIC(12,3) USING stock_despues::numeric;

CREATE TABLE IF NOT EXISTS service_supplies (
  service_id INT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  product_id INT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  shop_id    INT NOT NULL,
  cantidad   NUMERIC(12,3) NOT NULL CHECK (cantidad > 0),
  PRIMARY KEY (service_id, product_id)
);
CREATE INDEX IF NOT EXISTS idx_service_supplies_shop ON service_supplies(shop_id);

-- Todos los servicios de un turno (la reserva online permite elegir hasta 3); service_id sigue siendo el primero
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS service_ids INT[];
