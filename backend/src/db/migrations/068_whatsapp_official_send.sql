-- WhatsApp oficial, etapa 2: plantillas de cada barbería y ventana de 24 h de cada cliente.
-- Estado de las plantillas en la cuenta de WhatsApp (WABA) de cada barbería (Meta las aprueba o rechaza)
CREATE TABLE IF NOT EXISTS wa_official_templates (
  waba_id     VARCHAR(40) NOT NULL,
  name        VARCHAR(80) NOT NULL,
  language    VARCHAR(10) NOT NULL DEFAULT 'es_AR',
  status      VARCHAR(30) NOT NULL DEFAULT 'PENDING',
  reason      TEXT,
  updated_at  TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (waba_id, name, language)
);
-- Último mensaje que cada cliente le mandó a cada número: dentro de las 24 h se puede responder con texto libre
CREATE TABLE IF NOT EXISTS wa_official_contacts (
  phone_number_id  VARCHAR(40) NOT NULL,
  wa_id            VARCHAR(30) NOT NULL,
  name             VARCHAR(160),
  last_inbound_at  TIMESTAMPTZ,
  PRIMARY KEY (phone_number_id, wa_id)
);
