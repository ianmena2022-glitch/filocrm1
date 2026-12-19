-- Panel enterprise: primera visita y fidelización de cada cliente (historial por local y cliente)
CREATE INDEX IF NOT EXISTS idx_appointments_shop_client_done
  ON appointments (shop_id, client_id, date)
  WHERE status = 'completed' AND client_id IS NOT NULL;
