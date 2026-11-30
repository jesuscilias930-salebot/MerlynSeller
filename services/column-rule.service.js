const { z } = require('zod');
const db = require('../lib/db');
const realtime = require('../lib/realtime');
const { normalize } = require('./text-match');

// «Si llega este mensaje → mover a esta columna». La primera regla activa que coincide
// mueve el lead (sin fijarlo: escenarios y automatizaciones lo pueden seguir moviendo). Una regla puede limitarse a ciertas ladas (p. ej. 272, 55) y,
// si tiene ladas, puede no llevar frases: entonces aplica a cualquier mensaje de esas ladas.
const phrase = z.string().transform((value) => value.trim().replace(/\s+/g, ' ')).refine((value) => value.length >= 1 && value.length <= 120, 'Cada frase admite de 1 a 120 caracteres');
const schema = z.object({
  name: z.string().transform((value) => value.trim()).refine((value) => value.length >= 1 && value.length <= 80, 'Escribe un nombre de hasta 80 caracteres'),
  phrases: z.array(phrase).max(50, 'Máximo 50 frases').default([]),
  areaCodes: z.array(z.string().max(20)).max(100, 'Máximo 100 ladas').default([]),
  matchMode: z.enum(['contains', 'exact']).default('contains'),
  columnId: z.string().uuid('Elige la columna'),
  isActive: z.boolean().default(true),
  // Anuncio de origen: palabra del título/texto del anuncio (p. ej. «120») o su id. Vacío = no importa el anuncio.
  adMatch: z.string().trim().max(500, 'Los anuncios admiten máximo 500 caracteres').nullable().optional().transform((value) => value || null),
  // Paquete (bundle de Control) con el que abrirá el cotizador del chat que esta regla mueva. Null = no lo cambia.
  quoteBundle: z
    .object({ id: z.union([z.string().trim().min(1).max(80), z.number().int().positive()]).transform(String), name: z.string().trim().min(1).max(160) })
    .nullable()
    .optional()
    .transform((value) => value || null),
});
const orderSchema = z.object({ ruleIds: z.array(z.string().uuid()).min(1).max(200) });
const fail = (status, message) => { const error = new Error(message); error.status = status; throw error; };
const uuid = (value) => z.string().uuid().safeParse(value).success;
const parse = (input) => {
  const parsed = schema.safeParse(input);
  if (!parsed.success) fail(400, parsed.error.issues[0].message);
  const seen = new Set();
  const phrases = parsed.data.phrases.filter((item) => { const key = normalize(item); if (!key || seen.has(key)) return false; seen.add(key); return true; });
  const areaCodes = [];
  for (const item of parsed.data.areaCodes) {
    const code = String(item).replace(/\D/g, '');
    if (!code && !String(item).trim()) continue;
    if (!/^\d{2,3}$/.test(code)) fail(400, `«${String(item).trim()}» no es una lada válida: escribe 2 o 3 dígitos, p. ej. 272 o 55`);
    if (!areaCodes.includes(code)) areaCodes.push(code);
  }
  if (parsed.data.adMatch && !normalize(parsed.data.adMatch)) fail(400, 'Escribe una palabra o el id del anuncio');
  if (!phrases.length && !areaCodes.length && !parsed.data.adMatch) fail(400, parsed.data.phrases.length ? 'Agrega al menos una frase con letras o números' : 'Agrega al menos una frase, una lada o un anuncio');
  return { ...parsed.data, phrases, areaCodes };
};
const COLUMNS = `rule.id, rule.name, rule.phrases, rule.area_codes AS "areaCodes", rule.match_mode AS "matchMode", rule.column_id AS "columnId", column_row.name AS "columnName",
  rule.is_active AS "isActive", rule.ad_match AS "adMatch", rule.quote_bundle AS "quoteBundle", rule.position, rule.updated_at AS "updatedAt"`;
const requireColumn = async (organizationId, columnId) => {
  const found = await db.query('SELECT 1 FROM lead_columns WHERE id=$1 AND organization_id=$2', [columnId, organizationId]);
  if (!found.rows[0]) fail(400, 'La columna elegida ya no existe');
};
const byId = async (organizationId, id) => (await db.query(
  `SELECT ${COLUMNS} FROM column_rules rule JOIN lead_columns column_row ON column_row.id=rule.column_id WHERE rule.id=$1 AND rule.organization_id=$2`,
  [id, organizationId],
)).rows[0];

exports.list = async (organizationId) => (await db.query(
  `SELECT ${COLUMNS} FROM column_rules rule JOIN lead_columns column_row ON column_row.id=rule.column_id
   WHERE rule.organization_id=$1 ORDER BY rule.position, rule.created_at`,
  [organizationId],
)).rows;

exports.create = async (organizationId, input) => {
  const value = parse(input);
  await requireColumn(organizationId, value.columnId);
  const row = await db.query(
    `INSERT INTO column_rules (organization_id, name, phrases, match_mode, column_id, is_active, area_codes, ad_match, quote_bundle, position)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,COALESCE((SELECT MAX(position)+1 FROM column_rules WHERE organization_id=$1),0)) RETURNING id`,
    [organizationId, value.name, value.phrases, value.matchMode, value.columnId, value.isActive, value.areaCodes, value.adMatch, value.quoteBundle ? JSON.stringify(value.quoteBundle) : null],
  );
  return byId(organizationId, row.rows[0].id);
};

exports.update = async (organizationId, id, input) => {
  if (!uuid(id)) fail(404, 'Regla no encontrada');
  const value = parse(input);
  await requireColumn(organizationId, value.columnId);
  const row = await db.query(
    `UPDATE column_rules SET name=$3, phrases=$4, match_mode=$5, column_id=$6, is_active=$7, area_codes=$8, ad_match=$9, quote_bundle=$10, updated_at=now()
     WHERE id=$1 AND organization_id=$2 RETURNING id`,
    [id, organizationId, value.name, value.phrases, value.matchMode, value.columnId, value.isActive, value.areaCodes, value.adMatch, value.quoteBundle ? JSON.stringify(value.quoteBundle) : null],
  );
  if (!row.rows[0]) fail(404, 'Regla no encontrada');
  return byId(organizationId, id);
};

exports.remove = async (organizationId, id) => {
  if (!uuid(id)) fail(404, 'Regla no encontrada');
  const row = await db.query('DELETE FROM column_rules WHERE id=$1 AND organization_id=$2 RETURNING id', [id, organizationId]);
  if (!row.rows[0]) fail(404, 'Regla no encontrada');
  return { id };
};

/** La primera regla tiene prioridad cuando un mensaje coincide con varias. */
exports.reorder = async (organizationId, input) => {
  const parsed = orderSchema.safeParse(input);
  if (!parsed.success) fail(400, 'Orden inválido');
  await db.query(
    `UPDATE column_rules rule SET position=ordered.ord - 1, updated_at=now()
     FROM unnest($2::uuid[]) WITH ORDINALITY AS ordered(id, ord) WHERE rule.id=ordered.id AND rule.organization_id=$1`,
    [organizationId, parsed.data.ruleIds],
  );
  return exports.list(organizationId);
};

/** Texto del cliente: mensaje, opción elegida o descripción de una foto/video/documento. */
const messageText = (message) => message?.text?.body
  || message?.interactive?.button_reply?.title || message?.interactive?.list_reply?.title
  || message?.button?.text || message?.image?.caption || message?.video?.caption || message?.document?.caption || '';

/** Número nacional (10 dígitos) de un teléfono mexicano: 52 + 1 + 10, 52 + 10 o 10 dígitos. Messenger/IG no tienen. */
const nationalNumber = (phone) => {
  const raw = String(phone || '');
  if (!raw || /^(fb|ig):/.test(raw)) return null;
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 13 && digits.startsWith('521')) return digits.slice(3);
  if (digits.length === 12 && digits.startsWith('52')) return digits.slice(2);
  if (digits.length === 10) return digits;
  return null;
};
exports.nationalNumber = nationalNumber;

/** Regla que coincide con el texto y la lada. «Contiene» busca la frase como palabras completas;
 *  «exacto», el mensaje completo; sin frases, cualquier mensaje. Las reglas con lada van primero
 *  (son más específicas); entre iguales gana la de más arriba. */
const matchRule = (rules, text, phone, referral = null) => {
  const value = normalize(text);
  const national = nationalNumber(phone);
  const matches = (rule) => {
    if (rule.isActive === false) return false;
    if (rule.adMatch && !matchAd(rule.adMatch, referral)) return false;
    const codes = rule.areaCodes || [];
    if (codes.length && !(national && codes.some((code) => national.startsWith(code)))) return false;
    const phrases = rule.phrases || [];
    if (!phrases.length) return codes.length > 0 || Boolean(rule.adMatch);
    if (!value) return false;
    return phrases.some((item) => {
      const target = normalize(item);
      if (!target) return false;
      return rule.matchMode === 'exact' ? value === target : ` ${value} `.includes(` ${target} `);
    });
  };
  // Primero las de anuncio (las más específicas): las que además piden frases antes que las de
  // «cualquier mensaje», que funcionan como el «si no» de la campaña. Luego las de lada y al final las demás.
  return rules.find((rule) => rule.adMatch && (rule.phrases || []).length && matches(rule))
    || rules.find((rule) => rule.adMatch && !(rule.phrases || []).length && matches(rule))
    || rules.find((rule) => !rule.adMatch && (rule.areaCodes || []).length && matches(rule))
    || rules.find((rule) => !rule.adMatch && !(rule.areaCodes || []).length && matches(rule))
    || null;
};
exports.matchRule = matchRule;

/**
 * ¿El anuncio de origen coincide? Id exacto del anuncio, o la palabra/frase dentro de su título, texto o
 * enlace (palabras completas: «120» coincide con «CE120», no con «1200»). Acepta el referral de Meta o el guardado.
 */
// Separa letras de números para que «120» coincida con «CE120» o «caja120» (pero no con «1200»).
const adWords = (value) => normalize(String(value || '').replace(/(\p{L})(\d)/gu, '$1 $2').replace(/(\d)(\p{L})/gu, '$1 $2'));
// Varios anuncios en una regla: separados por coma o renglón («CE120, CE240, 1202541…»); basta con uno.
const adTerms = (adMatch) => String(adMatch || '').split(/[,\n]/).map((term) => term.trim()).filter(Boolean);
const matchAd = (adMatch, referral) => {
  if (!referral || typeof referral !== 'object') return false;
  const id = String(referral.source_id || referral.sourceId || '').trim();
  const text = adWords([referral.headline, referral.body, referral.source_url || referral.sourceUrl].filter(Boolean).join(' '));
  return adTerms(adMatch).some((term) => {
    if (id && id === term) return true;
    const target = adWords(term);
    return Boolean(target && text) && ` ${text} `.includes(` ${target} `);
  });
};
exports.matchAd = matchAd;

// Paquete del cotizador que pone la regla ($4 = id, $5 = nombre); sin paquete se conserva el del chat.
const BUNDLE_SET = `quote_bundle_id=COALESCE($4::text, quote_bundle_id), quote_bundle_name=CASE WHEN $4::text IS NULL THEN quote_bundle_name ELSE $5::text END,
  quote_bundle_updated_at=CASE WHEN $4::text IS NULL THEN quote_bundle_updated_at ELSE now() END`;
const bundleArgs = (rule) => [rule.quoteBundle?.id ? String(rule.quoteBundle.id) : null, rule.quoteBundle?.name || null];

/** Anuncios que han traído chats en los últimos 90 días (para elegirlos en una regla). */
exports.ads = async (organizationId) => (await db.query(`
  SELECT m.referral->>'sourceId' AS "sourceId", max(m.referral->>'headline') AS headline, max(m.referral->>'body') AS body,
    max(m.referral->>'sourceUrl') AS "sourceUrl", count(DISTINCT m.conversation_id)::int AS leads, max(m.created_at) AS "lastAt"
  FROM messages m
  WHERE m.organization_id = $1 AND m.direction = 'inbound' AND m.referral IS NOT NULL AND m.created_at > now() - interval '90 days'
  GROUP BY m.referral->>'sourceId'
  ORDER BY max(m.created_at) DESC
  LIMIT 50`, [organizationId])).rows;

/**
 * Leads que YA llegaron por el anuncio de la regla y siguen fuera del dashboard de su columna destino:
 * los cuenta (dryRun) o los mueve. No toca a los que están en una columna «Descartados».
 */
exports.backfill = async (organizationId, id, { dryRun = true } = {}) => {
  if (!uuid(id)) fail(404, 'Regla no encontrada');
  const rule = await byId(organizationId, id);
  if (!rule) fail(404, 'Regla no encontrada');
  if (!rule.adMatch) fail(400, 'Esta regla no es por anuncio');
  const candidates = (await db.query(`
    SELECT DISTINCT ON (m.conversation_id) m.conversation_id, m.referral
    FROM messages m
    JOIN conversations c ON c.id = m.conversation_id AND c.organization_id = m.organization_id
    JOIN lead_columns current_column ON current_column.id = c.lead_column_id
    WHERE m.organization_id = $1 AND m.direction = 'inbound' AND m.referral IS NOT NULL
      AND current_column.board_id IS DISTINCT FROM (SELECT board_id FROM lead_columns WHERE id = $2)
      AND translate(lower(current_column.name), 'áéíóú', 'aeiou') NOT LIKE '%descartad%'
    ORDER BY m.conversation_id, m.created_at`, [organizationId, rule.columnId])).rows;
  const ids = candidates.filter((row) => matchAd(rule.adMatch, row.referral)).map((row) => row.conversation_id);
  if (dryRun || !ids.length) return { count: ids.length, moved: 0 };
  const moved = await db.query(
    `UPDATE conversations SET lead_column_id=$3, ${BUNDLE_SET}, updated_at=now() WHERE organization_id=$1 AND id = ANY($2::uuid[]) RETURNING id`,
    [organizationId, ids, rule.columnId, ...bundleArgs(rule)],
  );
  await realtime.publish(organizationId, 'lead.moved');
  console.log(JSON.stringify({ level: 'info', message: 'Column rule backfill by ad', ruleId: id, moved: moved.rowCount }));
  return { count: ids.length, moved: moved.rowCount };
};
exports.messageText = messageText;

/** Aplica las reglas a un mensaje entrante. Devuelve la regla usada o null. */
exports.applyIncoming = async (organizationId, conversationId, message) => {
  const text = messageText(message);
  const rules = (await exports.list(organizationId)).filter((rule) => rule.isActive);
  if (!rules.length) return null;
  // El teléfono solo se busca si alguna regla depende de la lada.
  const phone = rules.some((rule) => (rule.areaCodes || []).length)
    ? (await db.query('SELECT ct.phone_number FROM conversations c JOIN contacts ct ON ct.id=c.contact_id WHERE c.id=$1 AND c.organization_id=$2', [conversationId, organizationId])).rows[0]?.phone_number
    : null;
  const rule = matchRule(rules, text, phone, message?.referral || null);
  if (!rule) return null;
  await db.query(
    `UPDATE conversations SET lead_column_id=$3, column_pinned_at=NULL, column_pinned_rule_id=NULL, ${BUNDLE_SET}, updated_at=now()
     WHERE id=$1 AND organization_id=$2`,
    [conversationId, organizationId, rule.columnId, ...bundleArgs(rule)],
  );
  await realtime.publish(organizationId, 'lead.moved', conversationId);
  console.log(JSON.stringify({ level: 'info', message: 'Lead moved by column rule', conversationId, ruleId: rule.id, byAreaCode: (rule.areaCodes || []).length > 0 }));
  return rule;
};
