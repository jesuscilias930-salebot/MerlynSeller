-- Campaña 120 (Merlyn Mayoreo): tablero por etapas + columnas de remarketing por motivo.
--   Nuevo · Cotizado · Apartado · Cliente · R · No dio CP · R · Cotizó y no compró · R · Apartó y no pagó · Perdido
-- Se reutilizan las columnas existentes (mismos ids: escenarios, reglas y ⏱ siguen funcionando) y se fusionan
-- las duplicadas. Solo aplica si existe el tablero de la Campaña 120 (en otras bases no hace nada).
DO $$
DECLARE
  org uuid;
  board uuid;
  board_name text;
  nuevo uuid := 'f22cd7d5-5e7d-429a-b1e9-58bca753fc46';     -- antes «Cotización primer contacto»
  cotizado uuid := '0bfcc1d1-9031-4f8d-a6fc-0953ec49f1e1';  -- antes «Respondio cotizacion»
  apartado uuid := 'bafb82fd-4f38-471a-895d-b8688c253890';  -- antes «Cierre»
  cliente uuid := '0955fe96-4605-40b6-b448-ace3757482ec';   -- antes «Pedido»
  r_cot uuid := 'c423c0ef-3224-4356-849a-9ef73493d502';     -- antes «Remarketing 1»
  perdido uuid := '9120d01a-46fd-4fc5-ab06-2e5d7478a235';
  r_cp uuid;
  r_apa uuid;
  rec record;
  next_position integer := 8;
BEGIN
  SELECT organization_id, board_id INTO org, board FROM lead_columns WHERE id = nuevo;
  IF board IS NULL THEN RETURN; END IF;
  IF (SELECT count(*) FROM lead_columns WHERE board_id = board AND id IN (cotizado, apartado, cliente, r_cot, perdido)) < 5 THEN RETURN; END IF;
  SELECT name INTO board_name FROM lead_boards WHERE id = board;

  -- Columnas que se fusionan y a cuál van.
  CREATE TEMP TABLE campaign120_merge (old_id uuid PRIMARY KEY, new_id uuid NOT NULL) ON COMMIT DROP;
  INSERT INTO campaign120_merge (old_id, new_id)
  SELECT v.old_id, v.new_id FROM (VALUES
    ('38d5ec44-97ef-4fe7-816d-30f9e2578301'::uuid, nuevo),     -- Primer contacto 120
    ('fc6ae00c-97c7-4522-ac58-88e3e6597788'::uuid, nuevo),     -- Pendiente cotizacion
    ('38a7f6ab-3cc8-409f-862d-49f1aca38f12'::uuid, nuevo),     -- Interesados
    ('8b0f6a51-39a6-4255-bee4-961bbe11e8db'::uuid, r_cot),     -- Remarketing 2
    ('a13d464f-bf90-4d59-86a4-a3f6de020470'::uuid, r_cot),     -- Remarketing 3 (No respondieron al 2)
    ('616d8a0c-7a47-4016-afb5-b9853acb047c'::uuid, apartado),  -- Si la quiere Remarketing
    ('2c1f0bd3-de64-46b6-8646-e87cf2839150'::uuid, cotizado)   -- Dudas
  ) AS v(old_id, new_id)
  WHERE EXISTS (SELECT 1 FROM lead_columns WHERE id = v.old_id AND board_id = board);

  -- Columnas nuevas de remarketing.
  INSERT INTO lead_columns (organization_id, board_id, name, position) VALUES (org, board, 'R · No dio CP', 100)
  ON CONFLICT (board_id, name) DO UPDATE SET updated_at = now() RETURNING id INTO r_cp;
  INSERT INTO lead_columns (organization_id, board_id, name, position) VALUES (org, board, 'R · Apartó y no pagó', 101)
  ON CONFLICT (board_id, name) DO UPDATE SET updated_at = now() RETURNING id INTO r_apa;

  -- 1) Leads de las columnas fusionadas.
  UPDATE conversations c SET lead_column_id = m.new_id, updated_at = now()
  FROM campaign120_merge m WHERE c.lead_column_id = m.old_id;

  -- 2) En «Nuevo», quien ya recibió la cotización de envío (mensaje del cotizador) pasa a «Cotizado».
  UPDATE conversations c SET lead_column_id = cotizado, updated_at = now()
  WHERE c.lead_column_id = nuevo AND EXISTS (
    SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.direction = 'outbound' AND m.deleted_at IS NULL
      AND (m.body ILIKE '%seleccionemos esta paqueter%' OR m.body ILIKE 'Envío de % por %:%'));

  -- 3) Quien no respondió a nuestro último mensaje en 24 h pasa a su columna de remarketing.
  UPDATE conversations c
  SET lead_column_id = CASE c.lead_column_id WHEN nuevo THEN r_cp WHEN cotizado THEN r_cot ELSE r_apa END, updated_at = now()
  FROM (
    SELECT DISTINCT ON (m.conversation_id) m.conversation_id, m.direction, m.status, COALESCE(m.sent_at, m.created_at) AS at
    FROM messages m JOIN conversations c2 ON c2.id = m.conversation_id
    WHERE c2.lead_column_id IN (nuevo, cotizado, apartado) AND m.deleted_at IS NULL
    ORDER BY m.conversation_id, m.created_at DESC, COALESCE(m.outbound_sequence, 0) DESC
  ) latest
  WHERE latest.conversation_id = c.id AND c.lead_column_id IN (nuevo, cotizado, apartado)
    AND latest.direction = 'outbound' AND latest.status NOT IN ('failed', 'pending', 'processing', 'scheduled')
    AND latest.at < now() - interval '24 hours';

  -- 4) Todo lo que apuntaba a las columnas fusionadas ahora apunta a su columna nueva.
  UPDATE column_rules r SET column_id = m.new_id FROM campaign120_merge m WHERE r.column_id = m.old_id;
  -- Los ⏳ de este tablero se rehacen en el paso 6; los de otros tableros que apuntaban aquí se redirigen.
  DELETE FROM column_timeouts WHERE column_id IN (SELECT id FROM lead_columns WHERE board_id = board);
  UPDATE column_timeouts t SET target_column_id = m.new_id FROM campaign120_merge m WHERE t.target_column_id = m.old_id;
  UPDATE follow_up_sequences f SET final_column_id = CASE WHEN m.new_id = f.column_id THEN NULL ELSE m.new_id END
  FROM campaign120_merge m WHERE f.final_column_id = m.old_id;
  UPDATE remarketing_move_rules r SET home_column_id = m.new_id FROM campaign120_merge m WHERE r.home_column_id = m.old_id;
  FOR rec IN SELECT * FROM campaign120_merge LOOP
    UPDATE automation_scenarios SET steps = replace(steps::text, rec.old_id::text, rec.new_id::text)::jsonb, updated_at = now()
    WHERE organization_id = org AND steps::text LIKE '%' || rec.old_id::text || '%';
  END LOOP;
  DELETE FROM lead_columns WHERE id IN (SELECT old_id FROM campaign120_merge);

  -- 5) Nombres y orden de las etapas (lo demás del tablero, p. ej. «Orizaba», queda al final).
  UPDATE lead_columns SET name = v.name, position = v.position, updated_at = now()
  FROM (VALUES (nuevo, 'Nuevo', 0), (cotizado, 'Cotizado', 1), (apartado, 'Apartado', 2), (cliente, 'Cliente', 3),
               (r_cp, 'R · No dio CP', 4), (r_cot, 'R · Cotizó y no compró', 5), (r_apa, 'R · Apartó y no pagó', 6), (perdido, 'Perdido', 7)) AS v(id, name, position)
  WHERE lead_columns.id = v.id;
  FOR rec IN SELECT id FROM lead_columns WHERE board_id = board AND id NOT IN (nuevo, cotizado, apartado, cliente, r_cp, r_cot, r_apa, perdido) ORDER BY position, created_at LOOP
    UPDATE lead_columns SET position = next_position WHERE id = rec.id;
    next_position := next_position + 1;
  END LOOP;

  -- Etiquetas de los pasos «Mover a columna» de los escenarios con el nombre nuevo.
  UPDATE automation_scenarios s SET steps = (
    SELECT jsonb_agg(CASE WHEN step->>'type' = 'move_column' AND col.id IS NOT NULL
      THEN jsonb_set(step, '{label}', to_jsonb('Mover a ' || board_name || ' · ' || col.name)) ELSE step END ORDER BY ord)
    FROM jsonb_array_elements(s.steps) WITH ORDINALITY AS t(step, ord)
    LEFT JOIN lead_columns col ON col.board_id = board AND col.id::text = t.step->>'columnId'
  ), updated_at = now()
  WHERE s.organization_id = org AND jsonb_typeof(s.steps) = 'array' AND EXISTS (
    SELECT 1 FROM jsonb_array_elements(s.steps) step JOIN lead_columns col ON col.board_id = board AND col.id::text = step->>'columnId'
    WHERE step->>'type' = 'move_column');

  -- 6) ⏳ Un solo motor por movimiento: 24 h sin respuesta → su R; 4 días después del remarketing sin respuesta → Perdido.
  INSERT INTO column_timeouts (organization_id, column_id, target_column_id, wait_minutes, is_active, start_from, activated_at)
  VALUES (org, nuevo, r_cp, 1440, true, 'last_message', now()),
         (org, cotizado, r_cot, 1440, true, 'last_message', now()),
         (org, apartado, r_apa, 1440, true, 'last_message', now()),
         (org, r_cp, perdido, 5760, true, 'remarketing', now()),
         (org, r_cot, perdido, 5760, true, 'remarketing', now()),
         (org, r_apa, perdido, 5760, true, 'remarketing', now())
  ON CONFLICT (column_id) DO UPDATE SET target_column_id = EXCLUDED.target_column_id, wait_minutes = EXCLUDED.wait_minutes,
    is_active = true, start_from = EXCLUDED.start_from, activated_at = now(), updated_at = now();

  -- 7) Remarketing: las respuestas las reparten los escenarios de plantilla; el envío ya no mueve al lead.
  UPDATE remarketing_move_rules r SET after_send_column_id = NULL, on_reply_column_id = NULL, updated_at = now()
  WHERE r.organization_id = org AND (
    r.home_column_id IN (SELECT id FROM lead_columns WHERE board_id = board)
    OR r.after_send_column_id IN (SELECT id FROM lead_columns WHERE board_id = board)
    OR r.on_reply_column_id IN (SELECT id FROM lead_columns WHERE board_id = board));
  UPDATE remarketing_move_rules SET home_column_id = r_cot, updated_at = now()
  WHERE organization_id = org AND template_id = '98d67487-c504-4e29-bda1-0207d1028008';
END $$;
