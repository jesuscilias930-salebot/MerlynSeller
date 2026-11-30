-- Reglas «mover a columna»: paquete con el que abre el cotizador del chat que la regla mueve
-- ({ "id": "12", "name": "Caja 120" }). Null = no cambia el paquete del chat.
ALTER TABLE column_rules ADD COLUMN IF NOT EXISTS quote_bundle jsonb;
