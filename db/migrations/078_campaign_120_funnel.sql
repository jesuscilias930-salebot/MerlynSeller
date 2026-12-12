-- Campaña 120 (Merlyn Mayoreo): embudo de venta con los paquetes nuevos (Caja Inicio, Surtida, Revendedor, Completa).
--   Nuevo · Entrega local · Por cotizar · Cotizado · Esperando pago · Pagado · Enviado · Cliente · Perdido
-- No se mueve ninguna tarjeta: se renombran columnas (mismos ids), se crean las que faltan y las columnas de
-- remarketing anteriores (R · …) y «Envie catalogo» quedan al final con sus tarjetas.
-- Solo aplica si existe el tablero de la Campaña 120 (en otras bases no hace nada).
DO $$
DECLARE
  org uuid;
  board uuid;
  board_name text;
  nuevo uuid := 'f22cd7d5-5e7d-429a-b1e9-58bca753fc46';
  cotizado uuid := '0bfcc1d1-9031-4f8d-a6fc-0953ec49f1e1';
  esperando uuid := 'bafb82fd-4f38-471a-895d-b8688c253890';  -- antes «Apartado»
  cliente uuid := '0955fe96-4605-40b6-b448-ace3757482ec';
  perdido uuid := '9120d01a-46fd-4fc5-ab06-2e5d7478a235';
  entrega uuid := '3f7d43ba-023c-4d23-bf4b-384276838ccd';    -- antes «Orizaba»
  por_cotizar uuid;
  pagado uuid;
  enviado uuid;
  rec record;
  next_position integer := 9;
BEGIN
  SELECT organization_id, board_id INTO org, board FROM lead_columns WHERE id = nuevo;
  IF board IS NULL THEN RETURN; END IF;
  IF (SELECT count(*) FROM lead_columns WHERE board_id = board AND id IN (cotizado, esperando, cliente, perdido, entrega)) < 5 THEN RETURN; END IF;
  SELECT name INTO board_name FROM lead_boards WHERE id = board;

  -- 1) Columnas nuevas (posiciones temporales; el orden final se fija abajo).
  INSERT INTO lead_columns (organization_id, board_id, name, position) VALUES (org, board, 'Por cotizar', 200)
  ON CONFLICT (board_id, name) DO UPDATE SET updated_at = now() RETURNING id INTO por_cotizar;
  INSERT INTO lead_columns (organization_id, board_id, name, position) VALUES (org, board, 'Pagado', 201)
  ON CONFLICT (board_id, name) DO UPDATE SET updated_at = now() RETURNING id INTO pagado;
  INSERT INTO lead_columns (organization_id, board_id, name, position) VALUES (org, board, 'Enviado', 202)
  ON CONFLICT (board_id, name) DO UPDATE SET updated_at = now() RETURNING id INTO enviado;

  -- 2) Nombres y orden del embudo; lo demás del tablero queda al final en su orden actual.
  UPDATE lead_columns SET name = v.name, position = v.position, updated_at = now()
  FROM (VALUES (nuevo, 'Nuevo', 0), (entrega, 'Entrega local', 1), (por_cotizar, 'Por cotizar', 2), (cotizado, 'Cotizado', 3),
               (esperando, 'Esperando pago', 4), (pagado, 'Pagado', 5), (enviado, 'Enviado', 6), (cliente, 'Cliente', 7),
               (perdido, 'Perdido', 8)) AS v(id, name, position)
  WHERE lead_columns.id = v.id;
  FOR rec IN SELECT id FROM lead_columns WHERE board_id = board
      AND id NOT IN (nuevo, entrega, por_cotizar, cotizado, esperando, pagado, enviado, cliente, perdido)
      ORDER BY position, created_at LOOP
    UPDATE lead_columns SET position = next_position WHERE id = rec.id;
    next_position := next_position + 1;
  END LOOP;

  -- 3) Etiquetas de los pasos «Mover a columna» con el nombre nuevo.
  UPDATE automation_scenarios s SET steps = (
    SELECT jsonb_agg(CASE WHEN step->>'type' = 'move_column' AND col.id IS NOT NULL
      THEN jsonb_set(step, '{label}', to_jsonb('Mover a ' || board_name || ' · ' || col.name)) ELSE step END ORDER BY ord)
    FROM jsonb_array_elements(s.steps) WITH ORDINALITY AS t(step, ord)
    LEFT JOIN lead_columns col ON col.board_id = board AND col.id::text = t.step->>'columnId'
  ), updated_at = now()
  WHERE s.organization_id = org AND jsonb_typeof(s.steps) = 'array' AND EXISTS (
    SELECT 1 FROM jsonb_array_elements(s.steps) step JOIN lead_columns col ON col.board_id = board AND col.id::text = step->>'columnId'
    WHERE step->>'type' = 'move_column');

  -- 4) ⏳ Ya no se manda a las columnas R por 24 h sin respuesta (a Perdido solo tras 2 seguimientos o si dice que no).
  --    Las R conservan su ⏳ a Perdido para las tarjetas que ya están ahí.
  UPDATE column_timeouts SET is_active = false, updated_at = now()
  WHERE column_id IN (nuevo, cotizado, esperando)
    AND target_column_id IN (SELECT id FROM lead_columns WHERE board_id = board AND name LIKE 'R · %');
  -- Enviado → Cliente a los 21 días sin respuesta a nuestro último mensaje.
  INSERT INTO column_timeouts (organization_id, column_id, target_column_id, wait_minutes, is_active, start_from, activated_at)
  VALUES (org, enviado, cliente, 30240, true, 'last_message', now())
  ON CONFLICT (column_id) DO UPDATE SET target_column_id = EXCLUDED.target_column_id, wait_minutes = EXCLUDED.wait_minutes,
    is_active = true, start_from = EXCLUDED.start_from, activated_at = now(), updated_at = now();

  -- 5) Seguimientos: mensaje libre a las 3 h sin respuesta. El paso 2 (plantilla del día siguiente) y el paso
  --    a Perdido se agregan cuando Meta apruebe las plantillas. Solo chats con actividad desde hoy.
  INSERT INTO follow_up_sequences (organization_id, column_id, is_active, activated_at, steps, final_column_id)
  VALUES
    (org, cotizado, true, now(), jsonb_build_array(jsonb_build_object('waitMinutes', 180, 'imageIds', '[]'::jsonb,
      'text', '¿Pudiste ver tu total? Si tienes alguna duda antes de depositar, hacemos una videollamada de 2 minutos 😊')), NULL),
    (org, esperando, true, now(), jsonb_build_array(jsonb_build_object('waitMinutes', 180, 'imageIds', '[]'::jsonb,
      'text', '¡Hola! Solo para recordarte que en cuanto hagas tu transferencia o depósito, preparo tu pedido ese mismo día y te mando video antes de cerrarlo. ¿Te paso de nuevo los datos?')), NULL)
  ON CONFLICT (column_id) DO UPDATE SET is_active = true,
    activated_at = CASE WHEN follow_up_sequences.is_active THEN follow_up_sequences.activated_at ELSE now() END,
    steps = EXCLUDED.steps, final_column_id = NULL, updated_at = now();
  -- Pagado, Enviado y Cliente sin seguimientos.
  UPDATE follow_up_sequences SET is_active = false, updated_at = now() WHERE column_id IN (pagado, enviado, cliente);
END $$;
