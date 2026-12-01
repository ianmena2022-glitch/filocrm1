-- Conexión oficial de WhatsApp (Cloud API de Meta) de cada barbería, hecha con el registro integrado (Embedded Signup).
-- El token de acceso se guarda encriptado (AES-256-GCM); nunca en texto plano.
ALTER TABLE shops ADD COLUMN IF NOT EXISTS wa_official_waba_id      VARCHAR(40);
ALTER TABLE shops ADD COLUMN IF NOT EXISTS wa_official_phone_id     VARCHAR(40);
ALTER TABLE shops ADD COLUMN IF NOT EXISTS wa_official_business_id  VARCHAR(40);
ALTER TABLE shops ADD COLUMN IF NOT EXISTS wa_official_phone        VARCHAR(40);
ALTER TABLE shops ADD COLUMN IF NOT EXISTS wa_official_name         VARCHAR(160);
ALTER TABLE shops ADD COLUMN IF NOT EXISTS wa_official_token_enc    TEXT;
ALTER TABLE shops ADD COLUMN IF NOT EXISTS wa_official_pin_enc      TEXT;
ALTER TABLE shops ADD COLUMN IF NOT EXISTS wa_official_coexistence  BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE shops ADD COLUMN IF NOT EXISTS wa_official_connected_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_shops_wa_official_phone ON shops(wa_official_phone_id);
