-- Hora real de envío de cada mensaje (los programados se crean antes de enviarse).
ALTER TABLE messages ADD COLUMN IF NOT EXISTS sent_at timestamptz;

-- ⏳ por columna: desde cuándo cuenta la espera.
--   last_message: lo más reciente entre nuestro último mensaje, la llegada a la columna y la activación (como antes).
--   remarketing:  solo desde que se envió el remarketing; sin remarketing enviado, el lead no se mueve.
ALTER TABLE column_timeouts ADD COLUMN IF NOT EXISTS start_from text NOT NULL DEFAULT 'last_message';
ALTER TABLE column_timeouts DROP CONSTRAINT IF EXISTS column_timeouts_start_from_check;
ALTER TABLE column_timeouts ADD CONSTRAINT column_timeouts_start_from_check CHECK (start_from IN ('last_message', 'remarketing'));
