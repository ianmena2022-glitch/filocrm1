-- PIN de facturaciones mensuales que el dueño enterprise pone para todas sus sucursales.
-- branch_revenue_pin_hash: en la cuenta del dueño enterprise (para aplicarlo a sucursales nuevas).
-- revenue_pin_locked: en la sucursal; el PIN lo maneja el dueño y la sucursal no puede quitarlo ni cambiarlo.
ALTER TABLE shops ADD COLUMN IF NOT EXISTS branch_revenue_pin_hash TEXT;
ALTER TABLE shops ADD COLUMN IF NOT EXISTS revenue_pin_locked BOOLEAN DEFAULT FALSE;
