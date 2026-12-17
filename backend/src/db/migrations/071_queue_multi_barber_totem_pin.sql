-- Fila virtual: elegir varios profesionales (se atiende con el primero que se libere)
ALTER TABLE queue_entries ADD COLUMN IF NOT EXISTS barber_ids INT[];
-- Tótem: clave del link y PIN del personal para editar a los anotados desde la tablet
ALTER TABLE shops ADD COLUMN IF NOT EXISTS queue_totem_key VARCHAR(40);
ALTER TABLE shops ADD COLUMN IF NOT EXISTS queue_totem_pin VARCHAR(100);
