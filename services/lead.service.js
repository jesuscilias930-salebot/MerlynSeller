const { z } = require('zod');
const db = require('../lib/db');
const realtime = require('../lib/realtime');

const columnSchema = z.object({ name: z.string().trim().min(2).max(80), boardId: z.string().uuid().optional() });
const moveSchema = z.object({ columnId: z.string().uuid() });
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Usa fechas con formato AAAA-MM-DD').refine((value) => !Number.isNaN(Date.parse(`${value}T00:00:00Z`)), 'Fecha inválida');
// from/to (opcionales, inclusive): solo los leads cuyo último mensaje cae en ese rango, en la zona del negocio.
const bulkMoveSchema = z.object({ targetColumnId: z.string().uuid(), from: isoDate.optional().nullable(), to: isoDate.optional().nullable() })
  .refine((value) => !value.from || !value.to || value.from <= value.to, { message: 'La fecha inicial no puede ser posterior a la final', path: ['from'] });
const reorderSchema = z.object({ columnIds: z.array(z.string().uuid()).min(1).max(100) });

const validate = (schema, value) => {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const error = new Error(parsed.error.issues[0].message);
  error.status = 400;
  throw error;
};

// Los chats nuevos entran a la primera columna del dashboard principal.
const initialColumn = (client, organizationId) => client.query(
  `SELECT column_row.id FROM lead_columns column_row JOIN lead_boards board ON board.id = column_row.board_id
   WHERE column_row.organization_id = $1
   ORDER BY board.is_default DESC, board.position ASC, column_row.position ASC, column_row.created_at ASC LIMIT 1`,
  [organizationId],
);
const isUuid = (value) => z.string().uuid().safeParse(value).success;
/** Dashboard pedido si es de la organización; si no, el principal. */
const resolveBoardId = async (client, organizationId, boardId) => {
  const result = await client.query(
    'SELECT id FROM lead_boards WHERE organization_id = $1 AND (id = $2 OR is_default) ORDER BY (id = $2) DESC, is_default DESC LIMIT 1',
    [organizationId, isUuid(boardId) ? boardId : null],
  );
  if (!result.rows[0]) { const error = new Error('Lead pipeline is not configured'); error.status = 500; throw error; }
  return result.rows[0].id;
};
exports.resolveBoardId = resolveBoardId;

const normalizedColumnName = (value) => String(value || '')
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-zA-Z0-9]/g, '')
  .toLowerCase();

exports.initialColumnId = async (client, organizationId) => {
  const result = await initialColumn(client, organizationId);
  if (!result.rows[0]) {
    const error = new Error('Lead pipeline is not configured');
    error.status = 500;
    throw error;
  }
  return result.rows[0].id;
};

// Pendiente de respuesta y no leídos (mismas reglas que el inbox): lo anterior a nuestra respuesta no cuenta.
const LAST_ANSWER = `COALESCE((SELECT max(answer.created_at) FROM messages answer WHERE answer.conversation_id = c.id AND answer.direction = 'outbound' AND answer.status NOT IN ('failed', 'scheduled') AND answer.deleted_at IS NULL), '-infinity'::timestamptz)`;
const NEEDS_RESPONSE = `(c.status = 'open' AND EXISTS (SELECT 1 FROM messages pending WHERE pending.conversation_id = c.id AND pending.direction = 'inbound' AND pending.created_at > ${LAST_ANSWER}))`;
const UNREAD_COUNT = `(SELECT COUNT(*)::int FROM messages m
  WHERE m.conversation_id = c.id AND m.direction = 'inbound'
    AND m.created_at > GREATEST(COALESCE((SELECT last_read_at FROM conversation_read_states rs WHERE rs.conversation_id = c.id AND rs.user_id = $2), '-infinity'::timestamptz), ${LAST_ANSWER}))`;
// ¿Recibió remarketing desde que llegó a su columna actual? (enviado, en cola o programado; no los fallidos)
const REMARKETED_HERE = `EXISTS (SELECT 1 FROM messages rm WHERE rm.conversation_id = c.id AND rm.direction = 'outbound'
  AND rm.remarketing_campaign_id IS NOT NULL AND rm.deleted_at IS NULL AND rm.status <> 'failed'
  AND COALESCE(rm.sent_at, rm.created_at) >= c.lead_column_entered_at - interval '10 minutes')`;
// Último remarketing recibido en la columna actual y si el cliente escribió después.
const LAST_REMARKETING_HERE = `(SELECT max(COALESCE(rm.sent_at, rm.created_at)) FROM messages rm WHERE rm.conversation_id = c.id
  AND rm.direction = 'outbound' AND rm.remarketing_campaign_id IS NOT NULL AND rm.deleted_at IS NULL AND rm.status <> 'failed'
  AND COALESCE(rm.sent_at, rm.created_at) >= c.lead_column_entered_at - interval '10 minutes')`;
const REPLIED_AFTER = (at) => `EXISTS (SELECT 1 FROM messages reply WHERE reply.conversation_id = c.id AND reply.direction = 'inbound'
  AND reply.deleted_at IS NULL AND reply.created_at > ${at})`;
const FILTERS = {
  all: 'true',
  unread: `${UNREAD_COUNT} > 0`,
  'needs-response': NEEDS_RESPONSE,
  'no-remarketing': `NOT ${REMARKETED_HERE}`,
  remarketed: REMARKETED_HERE,
  // Recibió remarketing aquí y no ha contestado / ya contestó.
  'remarketing-no-reply': `(${LAST_REMARKETING_HERE} IS NOT NULL AND NOT ${REPLIED_AFTER(LAST_REMARKETING_HERE)})`,
  'remarketing-replied': `(${LAST_REMARKETING_HERE} IS NOT NULL AND ${REPLIED_AFTER(LAST_REMARKETING_HERE)})`,
};
const LEADS_PAGE = 20;
const MAX_LEADS_PAGE = 200;
const pageSize = (value, fallback = LEADS_PAGE) => Math.min(MAX_LEADS_PAGE, Math.max(1, Number.parseInt(value, 10) || fallback));

/**
 * Leads de una o varias columnas, paginados por columna (más recientes primero): las filas offset+1 a
 * offset+limit de cada columna y su total con el filtro. Los cálculos pesados (no leídos, último
 * mensaje) solo se hacen para la página, salvo que el filtro los necesite para elegir.
 */
const columnLeads = async (organizationId, userId, columnIds, options = {}) =>
  groupLeads(organizationId, userId, columnIds.map((id) => ({ key: id, columnIds: [id] })), options);

/**
 * Igual que columnLeads pero por grupos de columnas: cada grupo se pagina junto (p. ej. la columna de
 * un dashboard hijo en su padre = todas las columnas del hijo).
 */
const groupLeads = async (organizationId, userId, groups, { limit = LEADS_PAGE, offset = 0, filter = 'all' } = {}) => {
  const condition = FILTERS[filter] || FILTERS.all;
  const pairs = groups.flatMap((group) => group.columnIds.map((columnId) => [columnId, group.key]));
  const keys = groups.map((group) => group.key);
  if (!pairs.length) return { byColumn: new Map(keys.map((key) => [key, []])), totals: new Map() };
  const result = await db.query(`
    WITH groups AS (SELECT * FROM unnest($3::uuid[], $6::text[]) AS g(column_id, group_key)),
    ranked AS (
      SELECT c.id, g.group_key,
        ROW_NUMBER() OVER (PARTITION BY g.group_key ORDER BY c.updated_at DESC, c.id DESC) AS rn,
        COUNT(*) OVER (PARTITION BY g.group_key)::int AS total
      FROM conversations c JOIN groups g ON g.column_id = c.lead_column_id
      WHERE c.organization_id = $1 AND ${condition}
    )
    SELECT
      c.id,
      c.contact_id AS "contactId",
      c.lead_column_id,
      c.auto_reply_enabled AS "autoReplyEnabled",
      c.scenario_enabled AS "scenarioEnabled",
      c.quote_bundle_id AS "quoteBundleId", c.quote_bundle_name AS "quoteBundleName",
      c.status,
      c.updated_at,
      ct.phone_number,
      ct.name,
      ct.channel,
      ct.username,
      latest.body AS last_message,
      latest.direction AS "lastDirection",
      ${NEEDS_RESPONSE} AS "needsResponse",
      ${UNREAD_COUNT} AS "unreadCount",
      CASE WHEN remarketed.at IS NULL THEN NULL ELSE jsonb_build_object('at', remarketed.at, 'name', remarketed.name, 'status', remarketed.status,
        'inColumn', remarketed.at >= c.lead_column_entered_at - interval '10 minutes', 'repliedAt', remarketed.replied_at) END AS "lastRemarketing",
      ranked.total,
      ranked.group_key
    FROM ranked
    JOIN conversations c ON c.id = ranked.id
    JOIN contacts ct ON ct.id = c.contact_id
    LEFT JOIN LATERAL (
      SELECT body, direction FROM messages WHERE conversation_id = c.id ORDER BY created_at DESC LIMIT 1
    ) latest ON true
    LEFT JOIN LATERAL (
      SELECT COALESCE(rm.sent_at, rm.created_at) AS at, rm.status,
        COALESCE(rc.template_name, preset.name, left(rc.body, 40), 'Remarketing') AS name,
        (SELECT min(reply.created_at) FROM messages reply WHERE reply.conversation_id = c.id AND reply.direction = 'inbound'
          AND reply.deleted_at IS NULL AND reply.created_at > COALESCE(rm.sent_at, rm.created_at)) AS replied_at
      FROM messages rm
      LEFT JOIN remarketing_campaigns rc ON rc.id = rm.remarketing_campaign_id
      LEFT JOIN remarketing_presets preset ON preset.id = rc.preset_id
      WHERE rm.conversation_id = c.id AND rm.direction = 'outbound' AND rm.remarketing_campaign_id IS NOT NULL
        AND rm.deleted_at IS NULL AND rm.status <> 'failed'
      ORDER BY COALESCE(rm.sent_at, rm.created_at) DESC LIMIT 1
    ) remarketed ON true
    WHERE ranked.rn > $4 AND ranked.rn <= $4 + $5
    ORDER BY ranked.group_key, ranked.rn
  `, [organizationId, userId, pairs.map((pair) => pair[0]), offset, limit, pairs.map((pair) => pair[1])]);
  // Total por grupo aunque la página venga vacía (se vuelve a contar solo si hace falta).
  const totals = new Map(result.rows.map((row) => [row.group_key, row.total]));
  const missing = pairs.filter((pair) => !totals.has(pair[1]));
  if (missing.length) {
    const counted = await db.query(
      `SELECT g.group_key, COUNT(*)::int AS total FROM conversations c JOIN unnest($3::uuid[], $4::text[]) AS g(column_id, group_key) ON g.column_id = c.lead_column_id
       WHERE c.organization_id = $1 AND ${condition} AND $2::uuid IS NOT DISTINCT FROM $2::uuid GROUP BY g.group_key`,
      [organizationId, userId, missing.map((pair) => pair[0]), missing.map((pair) => pair[1])],
    );
    for (const row of counted.rows) totals.set(row.group_key, row.total);
  }
  const byColumn = new Map(keys.map((key) => [key, []]));
  for (const { total, group_key: key, ...lead } of result.rows) byColumn.get(key)?.push(lead);
  return { byColumn, totals };
};
const CHILD_PREFIX = 'board:';

// Solo se cargan los leads del dashboard abierto y, de cada columna, la primera página (20 por
// defecto; al refrescar se puede pedir más para no perder lo que ya se desplazó).
exports.board = async (organizationId, userId, boardId, options = {}) => {
  const resolvedBoardId = await resolveBoardId(db, organizationId, boardId);
  const columns = await db.query(
    'SELECT id, name, position, board_id AS "boardId" FROM lead_columns WHERE organization_id = $1 AND board_id = $2 ORDER BY position ASC, created_at ASC',
    [organizationId, resolvedBoardId],
  );
  // Dashboard padre: además de sus columnas, una columna por cada dashboard hijo con todos sus leads.
  const children = (await db.query(
    `SELECT board.id, board.name, COALESCE(array_agg(column_row.id) FILTER (WHERE column_row.id IS NOT NULL), '{}') AS "columnIds"
     FROM lead_boards board LEFT JOIN lead_columns column_row ON column_row.board_id = board.id
     WHERE board.organization_id = $1 AND board.parent_board_id = $2
     GROUP BY board.id ORDER BY board.position, board.created_at`,
    [organizationId, resolvedBoardId],
  )).rows;
  const groups = [
    ...columns.rows.map((column) => ({ key: column.id, columnIds: [column.id] })),
    ...children.map((child) => ({ key: `${CHILD_PREFIX}${child.id}`, columnIds: child.columnIds })),
  ];
  const { byColumn, totals } = groups.length
    ? await groupLeads(organizationId, userId, groups, { limit: pageSize(options.limit), filter: options.filter })
    : { byColumn: new Map(), totals: new Map() };
  return [
    ...columns.rows.map((column) => ({ ...column, leads: byColumn.get(column.id) || [], leadCount: totals.get(column.id) || 0 })),
    ...children.map((child, index) => {
      const key = `${CHILD_PREFIX}${child.id}`;
      return { id: key, name: child.name, position: columns.rows.length + index, boardId: resolvedBoardId, virtual: true, childBoardId: child.id, leads: byColumn.get(key) || [], leadCount: totals.get(key) || 0 };
    }),
  ];
};

/** Siguiente página de una columna (scroll infinito). */
exports.columnPage = async (organizationId, userId, columnId, options = {}) => {
  if (String(columnId).startsWith(CHILD_PREFIX)) {
    // Columna de un dashboard hijo dentro de su padre: todas las columnas del hijo.
    const childId = String(columnId).slice(CHILD_PREFIX.length);
    const child = /^[0-9a-f-]{36}$/i.test(childId)
      ? (await db.query('SELECT COALESCE(array_agg(column_row.id), \'{}\') AS "columnIds", count(board.id)::int AS found FROM lead_boards board LEFT JOIN lead_columns column_row ON column_row.board_id = board.id WHERE board.id = $1 AND board.organization_id = $2', [childId, organizationId])).rows[0]
      : null;
    if (!child?.found) {
      const error = new Error('El dashboard ya no existe');
      error.status = 404;
      throw error;
    }
    const offset = Math.max(0, Number.parseInt(options.offset, 10) || 0);
    const { byColumn, totals } = await groupLeads(organizationId, userId, [{ key: columnId, columnIds: (child.columnIds || []).filter(Boolean) }], { limit: pageSize(options.limit), offset, filter: options.filter });
    return { leads: byColumn.get(columnId) || [], leadCount: totals.get(columnId) || 0 };
  }
  const valid = /^[0-9a-f-]{36}$/i.test(String(columnId));
  const column = valid ? await db.query('SELECT id FROM lead_columns WHERE id = $1 AND organization_id = $2', [columnId, organizationId]) : { rows: [] };
  if (!column.rows[0]) {
    const error = new Error('La columna ya no existe');
    error.status = 404;
    throw error;
  }
  const offset = Math.max(0, Number.parseInt(options.offset, 10) || 0);
  const { byColumn, totals } = await columnLeads(organizationId, userId, [columnId], { limit: pageSize(options.limit), offset, filter: options.filter });
  return { leads: byColumn.get(columnId) || [], leadCount: totals.get(columnId) || 0 };
};

exports.addColumn = async (organizationId, input) => {
  const data = validate(columnSchema, input);
  const boardId = await resolveBoardId(db, organizationId, data.boardId);
  try {
    const result = await db.query(`
      INSERT INTO lead_columns (organization_id, board_id, name, position)
      VALUES ($1, $3, $2, COALESCE((SELECT MAX(position) + 1 FROM lead_columns WHERE board_id = $3), 0))
      RETURNING id, name, position, board_id AS "boardId"
    `, [organizationId, data.name, boardId]);
    await realtime.publish(organizationId, 'lead.column_created');
    return result.rows[0];
  } catch (error) {
    if (error.code === '23505') {
      error.status = 409;
      error.message = 'Ya existe una columna con ese nombre en este dashboard';
    }
    throw error;
  }
};

const renameSchema = z.object({ name: z.string().trim().min(2, 'El nombre necesita al menos 2 caracteres').max(80, 'El nombre admite máximo 80 caracteres') });
/** Cambia el nombre de una columna; los leads, ⏳, ⏱, escenarios y reglas siguen ligados a ella. */
exports.renameColumn = async (organizationId, columnId, input) => {
  const data = validate(renameSchema, input);
  if (!z.string().uuid().safeParse(columnId).success) {
    const error = new Error('Columna no encontrada');
    error.status = 404;
    throw error;
  }
  try {
    const result = await db.query(
      'UPDATE lead_columns SET name = $3 WHERE id = $1 AND organization_id = $2 RETURNING id, name, position, board_id AS "boardId"',
      [columnId, organizationId, data.name],
    );
    if (!result.rows[0]) {
      const error = new Error('Columna no encontrada');
      error.status = 404;
      throw error;
    }
    await realtime.publish(organizationId, 'lead.column_created');
    return result.rows[0];
  } catch (error) {
    if (error.code === '23505') {
      error.status = 409;
      error.message = 'Ya existe una columna con ese nombre en este dashboard';
    }
    throw error;
  }
};

exports.reorderColumns = async (organizationId, input) => {
  const data = validate(reorderSchema, input);
  const result = await db.transaction(async (client) => {
    // Lock the board's columns so two administrators cannot persist
    // conflicting orders at the same time. Cada dashboard se ordena por separado.
    const existing = await client.query(
      'SELECT id FROM lead_columns WHERE organization_id = $1 AND board_id = (SELECT board_id FROM lead_columns WHERE id = $2 AND organization_id = $1) FOR UPDATE',
      [organizationId, data.columnIds[0]],
    );
    const expectedIds = new Set(existing.rows.map((row) => row.id));
    const receivedIds = new Set(data.columnIds);
    if (expectedIds.size !== receivedIds.size || [...expectedIds].some((id) => !receivedIds.has(id))) {
      const error = new Error('The column order must include every column of the dashboard exactly once');
      error.status = 400;
      throw error;
    }
    await client.query(`
      UPDATE lead_columns AS columns
      SET position = ordered.position
      FROM unnest($2::uuid[]) WITH ORDINALITY AS ordered(id, position)
      WHERE columns.id = ordered.id AND columns.organization_id = $1
    `, [organizationId, data.columnIds]);
    return data.columnIds;
  });
  await realtime.publish(organizationId, 'lead.columns_reordered');
  return { columnIds: result };
};

exports.removeColumn = async (organizationId, columnId) => {
  const result = await db.transaction(async (client) => {
    const target = await client.query(
      'SELECT id, name, board_id FROM lead_columns WHERE id = $1 AND organization_id = $2',
      [columnId, organizationId],
    );
    if (!target.rows[0]) {
      const error = new Error('Lead column not found');
      error.status = 404;
      throw error;
    }
    // El reemplazo es otra columna del mismo dashboard.
    const replacement = await client.query(
      'SELECT id FROM lead_columns WHERE organization_id = $1 AND id <> $2 AND board_id IS NOT DISTINCT FROM $3 ORDER BY position ASC, created_at ASC LIMIT 1',
      [organizationId, columnId, target.rows[0].board_id ?? null],
    );
    if (!replacement.rows[0]) {
      const error = new Error('Cada dashboard necesita al menos una columna');
      error.status = 409;
      throw error;
    }
    const movedLeads = await remapColumns(client, organizationId, new Map([[columnId, replacement.rows[0].id]]));
    const moved = { rowCount: movedLeads };
    await client.query('DELETE FROM lead_columns WHERE id = $1 AND organization_id = $2', [columnId, organizationId]);
    return { deletedId: columnId, movedLeads: moved.rowCount, replacementId: replacement.rows[0].id };
  });
  await realtime.publish(organizationId, 'lead.column_removed');
  return result;
};

/** Pasa leads, reglas de columna y pasos de escenarios de unas columnas a otras (antes de borrarlas). */
const remapColumns = async (client, organizationId, map) => {
  let movedLeads = 0;
  for (const [from, to] of map) {
    const moved = await client.query(
      'UPDATE conversations SET lead_column_id = $1, column_pinned_at = NULL, column_pinned_rule_id = NULL, updated_at = now() WHERE organization_id = $2 AND lead_column_id = $3',
      [to, organizationId, from],
    );
    movedLeads += moved.rowCount || 0;
    await client.query('UPDATE column_rules SET column_id = $1, updated_at = now() WHERE organization_id = $2 AND column_id = $3', [to, organizationId, from]);
    await client.query(
      `UPDATE remarketing_move_rules SET
         after_send_column_id = CASE WHEN after_send_column_id = $3 THEN $1 ELSE after_send_column_id END,
         on_reply_column_id = CASE WHEN on_reply_column_id = $3 THEN $1 ELSE on_reply_column_id END,
         home_column_id = CASE WHEN home_column_id = $3 THEN $1 ELSE home_column_id END, updated_at = now()
       WHERE organization_id = $2 AND $3 IN (after_send_column_id, on_reply_column_id, home_column_id)`,
      [to, organizationId, from],
    );
  }
  // Los escenarios que movían leads a esas columnas ahora los mueven a la de reemplazo.
  const scenarios = await client.query(
    "SELECT id, steps FROM automation_scenarios WHERE organization_id = $1 AND steps::text LIKE ANY($2::text[])",
    [organizationId, [...map.keys()].map((id) => `%${id}%`)],
  );
  for (const scenario of scenarios.rows) {
    const steps = (scenario.steps || []).map((step) => (step?.columnId && map.has(step.columnId) ? { ...step, columnId: map.get(step.columnId) } : step));
    await client.query('UPDATE automation_scenarios SET steps = $3::jsonb, updated_at = now() WHERE id = $1 AND organization_id = $2', [scenario.id, organizationId, JSON.stringify(steps)]);
  }
  return movedLeads;
};
exports.remapColumns = remapColumns;
exports.normalizedColumnName = normalizedColumnName;

exports.move = async (organizationId, conversationId, input) => {
  const data = validate(moveSchema, input);
  const result = await db.transaction(async (client) => {
    const column = await client.query(
      'SELECT id FROM lead_columns WHERE id = $1 AND organization_id = $2',
      [data.columnId, organizationId],
    );
    if (!column.rows[0]) {
      const error = new Error('Lead column not found');
      error.status = 404;
      throw error;
    }
    const conversation = await client.query(
      // Mover a mano libera el lead si una regla lo había fijado en su columna.
      'UPDATE conversations SET lead_column_id = $3, column_pinned_at = NULL, column_pinned_rule_id = NULL, updated_at = now() WHERE id = $1 AND organization_id = $2 RETURNING id, lead_column_id',
      [conversationId, organizationId, data.columnId],
    );
    if (!conversation.rows[0]) {
      const error = new Error('Conversation not found');
      error.status = 404;
      throw error;
    }
    return conversation.rows[0];
  });
  await realtime.publish(organizationId, 'lead.moved', result.id);
  return result;
};

exports.moveAllFromColumn = async (organizationId, sourceColumnId, input) => {
  const data = validate(bulkMoveSchema, input);
  if (sourceColumnId === data.targetColumnId) {
    const error = new Error('Elige una columna de destino distinta');
    error.status = 400;
    throw error;
  }
  const timezone = data.from || data.to ? (await require('./business-hours.service').get(organizationId)).timezone || 'America/Mexico_City' : 'America/Mexico_City';
  const movedLeads = await db.transaction(async (client) => {
    const columns = await client.query(
      'SELECT id FROM lead_columns WHERE organization_id=$1 AND id = ANY($2::uuid[]) FOR UPDATE',
      [organizationId, [sourceColumnId, data.targetColumnId]],
    );
    if (columns.rowCount !== 2) {
      const error = new Error('La columna de origen o destino no fue encontrada');
      error.status = 404;
      throw error;
    }
    // Fecha del chat = su último mensaje (enviado o recibido), igual que en la lista; sin mensajes, su última actualización.
    const moved = await client.query(
      `UPDATE conversations c
       SET lead_column_id=$3, column_pinned_at=NULL, column_pinned_rule_id=NULL, updated_at=now()
       FROM (SELECT conversation.id, COALESCE((SELECT max(m.created_at) FROM messages m WHERE m.conversation_id = conversation.id), conversation.updated_at) AS chat_at
             FROM conversations conversation WHERE conversation.organization_id=$1 AND conversation.lead_column_id=$2) source
       WHERE c.id = source.id
         AND ($4::date IS NULL OR source.chat_at >= ($4::date)::timestamp AT TIME ZONE $6)
         AND ($5::date IS NULL OR source.chat_at < ($5::date + 1)::timestamp AT TIME ZONE $6)`,
      [organizationId, sourceColumnId, data.targetColumnId, data.from || null, data.to || null, timezone],
    );
    return moved.rowCount;
  });
  await realtime.publish(organizationId, 'lead.bulk_moved');
  return { sourceColumnId, targetColumnId: data.targetColumnId, movedLeads, from: data.from || null, to: data.to || null };
};

// An unmatched customer message should be visible to a human. The column is
// intentionally looked up by name so each organization retains control of its
// own pipeline IDs and can still rename/reorder all other columns freely.
// Movimiento automático (atención humana, R-HOT…).
const autoMove = async (organizationId, conversationId, columnId) => {
  const moved = await db.query(
    'UPDATE conversations SET lead_column_id=$3, updated_at=now() WHERE id=$1 AND organization_id=$2 RETURNING id',
    [conversationId, organizationId, columnId],
  );
  if (!moved.rows[0]) return false;
  await realtime.publish(organizationId, 'lead.moved', conversationId);
  return true;
};
exports.autoMove = autoMove;

// Columnas especiales («Requiere atención», «R-HOT»): solo las del dashboard donde está el chat,
// para no sacar al lead de su campaña (si ese dashboard no la tiene, el lead se queda donde está).
// Un chat sin columna usa las del dashboard principal.
const specialColumns = (organizationId, conversationId) => db.query(`
  SELECT column_row.id, column_row.name
  FROM lead_columns column_row JOIN lead_boards board ON board.id = column_row.board_id
  LEFT JOIN LATERAL (
    SELECT current_column.board_id FROM conversations c JOIN lead_columns current_column ON current_column.id = c.lead_column_id
    WHERE c.id = $2 AND c.organization_id = $1
  ) current ON true
  WHERE column_row.organization_id = $1
    AND (column_row.board_id = current.board_id OR (current.board_id IS NULL AND board.is_default))
  ORDER BY column_row.position
`, [organizationId, conversationId]);

exports.moveToAttention = async (organizationId, conversationId) => {
  const columns = await specialColumns(organizationId, conversationId);
  const target = columns.rows.find((column) => normalizedColumnName(column.name) === 'requiereatencion');
  if (!target) return false;
  return autoMove(organizationId, conversationId, target.id);
};

// R-HOT is a commercial outcome, not an automation state: a customer who
// answers a campaign or an approved template is explicitly showing renewed
// interest and should be surfaced in the pipeline immediately.
exports.moveToRemarketingHot = async (organizationId, conversationId) => {
  const columns = await specialColumns(organizationId, conversationId);
  const target = columns.rows.find((column) => normalizedColumnName(column.name) === 'rhot');
  if (!target) return false;
  const current = await db.query('SELECT lead_column_id FROM conversations WHERE id=$1 AND organization_id=$2', [conversationId, organizationId]);
  if (!current.rows[0] || current.rows[0].lead_column_id === target.id) return false;
  return autoMove(organizationId, conversationId, target.id);
};
