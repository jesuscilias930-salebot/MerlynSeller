const crypto = require('node:crypto');
const { z } = require('zod');
const db = require('../lib/db');

const purchaseSchema = z.object({
  // Sin venta registrada (compra marcada desde el chat): se reporta una por chat al día.
  saleId: z.union([z.string().trim().min(1).max(120), z.number().int().positive()]).optional(),
  value: z.coerce.number().finite().positive().max(10_000_000),
  currency: z.string().trim().length(3).optional().default('MXN'),
  itemCount: z.coerce.number().int().positive().max(100_000),
});

const enabled = () => process.env.META_CAPI_ENABLED === 'true';
const config = () => ({
  token: process.env.META_CAPI_ACCESS_TOKEN,
  datasetId: process.env.META_CAPI_DATASET_ID,
  pageId: process.env.META_CAPI_PAGE_ID,
  graphVersion: process.env.META_CAPI_GRAPH_API_VERSION || process.env.WHATSAPP_GRAPH_API_VERSION || 'v25.0',
  testEventCode: process.env.META_CAPI_TEST_EVENT_CODE,
  // WhatsApp: cuenta de WhatsApp Business (opcional, recomendada por Meta junto con ctwa_clid).
  wabaId: process.env.META_CAPI_WABA_ID,
  // Dataset ligado a la cuenta de WhatsApp Business. Si no se indica, se obtiene de Meta con la WABA.
  whatsappDatasetId: process.env.META_CAPI_WHATSAPP_DATASET_ID,
  // Messenger e Instagram usan el dataset ligado a su página o cuenta; si no se indica, el general.
  messengerDatasetId: process.env.META_CAPI_MESSENGER_DATASET_ID,
  instagramDatasetId: process.env.META_CAPI_INSTAGRAM_DATASET_ID,
  instagramAccountId: process.env.META_CAPI_INSTAGRAM_ACCOUNT_ID,
});

const clean = (value) => typeof value === 'string' && value.trim() ? value.trim() : null;
const eventTime = () => Math.floor(Date.now() / 1000);

const configured = () => {
  const current = config();
  return Boolean(enabled() && current.token && current.datasetId && current.pageId);
};

// Meta's business-messaging CAPI accepts ctwa_clid as the identifying signal
// for Click-to-WhatsApp measurement. It is deliberately not a general CRM
// import: a phone hash or WhatsApp sender id must not be substituted here.
const userData = ({ ctwaClid, pageId }) => ({
  ...(clean(ctwaClid) ? { ctwa_clid: clean(ctwaClid) } : {}),
  ...(clean(pageId) ? { page_id: clean(pageId) } : {}),
});

const endpoint = (datasetId = config().datasetId, token = config().token) => {
  const current = config();
  return `https://graph.facebook.com/${current.graphVersion}/${encodeURIComponent(datasetId)}/events?access_token=${encodeURIComponent(token)}`;
};

// Meta liga un solo dataset a cada cuenta de WhatsApp Business; POST /{WABA}/dataset devuelve el que ya
// tiene (o lo crea). Se pide una vez por proceso y se reutiliza.
const datasetCache = new Map();
// Cuentas de WhatsApp y tokens a probar: los de la API de conversiones y, si no alcanzan, los mismos con
// los que el backend ya manda mensajes y sincroniza plantillas (WHATSAPP_*), que sí tienen acceso a la WABA.
const unique = (values) => [...new Set(values.map(clean).filter(Boolean))];
const whatsappCandidates = () => ({
  wabaIds: unique([config().wabaId, process.env.WHATSAPP_BUSINESS_ACCOUNT_ID]),
  tokens: unique([config().token, process.env.WHATSAPP_ACCESS_TOKEN]),
});

// Devuelve { id, wabaId, token } o { error }: con WABA nunca se manda al dataset general (Meta lo rechaza).
const whatsappDataset = async () => {
  const current = config();
  const { wabaIds, tokens } = whatsappCandidates();
  if (clean(current.whatsappDatasetId)) return { id: clean(current.whatsappDatasetId), wabaId: wabaIds[0] || null, token: current.token };
  if (!wabaIds.length) return { id: current.datasetId, wabaId: null, token: current.token };
  if (datasetCache.has('whatsapp')) return datasetCache.get('whatsapp');
  const errors = [];
  for (const wabaId of wabaIds) {
    for (const [index, token] of tokens.entries()) {
      try {
        const response = await fetch(`https://graph.facebook.com/${current.graphVersion}/${encodeURIComponent(wabaId)}/dataset?access_token=${encodeURIComponent(token)}`, { method: 'POST', signal: AbortSignal.timeout(12_000) });
        const body = await response.json().catch(() => ({}));
        if (!response.ok || !body.id) throw new Error(body.error?.error_user_msg || body.error?.message || `HTTP ${response.status}`);
        const resolved = { id: String(body.id), wabaId, token };
        datasetCache.set('whatsapp', resolved);
        console.log(JSON.stringify({ level: 'info', message: 'Meta CAPI WhatsApp dataset resolved', datasetId: resolved.id, wabaId, token: index === 0 ? 'META_CAPI_ACCESS_TOKEN' : 'WHATSAPP_ACCESS_TOKEN' }));
        return resolved;
      } catch (error) {
        errors.push(`${wabaId} con ${index === 0 ? 'META_CAPI_ACCESS_TOKEN' : 'WHATSAPP_ACCESS_TOKEN'}: ${error.message}`);
      }
    }
  }
  console.warn(JSON.stringify({ level: 'warn', message: 'Meta CAPI WhatsApp dataset could not be resolved', errors }));
  return { error: errors.join(' | ') };
};
exports.resetDatasetCache = () => datasetCache.clear();

// WhatsApp: con WABA, Meta pide ctwa_clid + whatsapp_business_account_id; page_id solo si no hay WABA.
const whatsappUserData = (ctwaClid, wabaId) => clean(wabaId)
  ? { ctwa_clid: clean(ctwaClid), whatsapp_business_account_id: clean(wabaId) }
  : userData({ ctwaClid, pageId: config().pageId });

const writeAudit = async ({ organizationId, conversationId, eventName, dedupeKey, payload, status, providerEventId, response, errorMessage }) => {
  const result = await db.query(`
    INSERT INTO meta_conversion_events
      (organization_id, conversation_id, event_name, dedupe_key, provider_event_id, payload, status, response, error_message, sent_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,CASE WHEN $7='sent' THEN now() ELSE NULL END)
    ON CONFLICT (organization_id, dedupe_key) DO UPDATE
      SET provider_event_id=EXCLUDED.provider_event_id, payload=EXCLUDED.payload, status=EXCLUDED.status, response=NULL, error_message=NULL
      WHERE meta_conversion_events.status='failed'
    RETURNING id
  `, [organizationId, conversationId, eventName, dedupeKey, providerEventId, JSON.stringify(payload), status, response ? JSON.stringify(response) : null, errorMessage || null]);
  return result.rowCount > 0;
};

const send = async ({ organizationId, conversationId, eventName, dedupeKey, payload, providerEventId, datasetId, token }) => {
  if (!configured()) {
    console.warn(JSON.stringify({ level: 'warn', message: 'Meta CAPI event skipped: configuration is incomplete or disabled', eventName, conversationId }));
    return { sent: false, skipped: true, reason: 'configuration' };
  }

  // Reserve the dedupe key before calling Meta. Browser retries can therefore
  // never report a purchase twice. Failed events remain visible in the audit.
  const reserved = await writeAudit({ organizationId, conversationId, eventName, dedupeKey, payload, providerEventId, status: 'pending' });
  if (!reserved) return { sent: false, duplicate: true };

  const body = { data: [payload] };
  if (config().testEventCode) body.test_event_code = config().testEventCode;
  try {
    const response = await fetch(endpoint(datasetId || config().datasetId, token || config().token), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(12_000),
    });
    const responseBody = await response.json().catch(() => ({}));
    if (!response.ok) {
      const metaError = responseBody.error || {};
      // El detalle de Meta (mensaje + código) se guarda y se muestra para poder corregir la configuración.
      const detail = [metaError.error_user_title, metaError.error_user_msg || metaError.message].filter(Boolean).join(': ') || `Meta CAPI responded with HTTP ${response.status}`;
      const codes = [metaError.code && `código ${metaError.code}`, metaError.error_subcode && `subcódigo ${metaError.error_subcode}`].filter(Boolean).join(', ');
      throw Object.assign(new Error(codes ? `${detail} (${codes})` : detail), { responseBody });
    }
    await db.query("UPDATE meta_conversion_events SET status='sent',response=$2,sent_at=now() WHERE organization_id=$1 AND dedupe_key=$3", [organizationId, JSON.stringify(responseBody), dedupeKey]);
    console.log(JSON.stringify({ level: 'info', message: 'Meta CAPI event sent', eventName, conversationId }));
    return { sent: true };
  } catch (error) {
    await db.query("UPDATE meta_conversion_events SET status='failed',error_message=$2 WHERE organization_id=$1 AND dedupe_key=$3", [organizationId, String(error.message || 'Unknown Meta CAPI error').slice(0, 900), dedupeKey]);
    console.error(JSON.stringify({ level: 'warn', message: 'Meta CAPI event failed', eventName, conversationId, errorMessage: error.message }));
    return { sent: false, error: `Meta no aceptó el evento: ${String(error.message || 'error desconocido').slice(0, 400)}` };
  }
};

exports.captureInboundReferral = async (organizationId, conversationId, message) => {
  const referral = message?.referral && typeof message.referral === 'object' ? message.referral : null;
  // ctwa_clid is supplied by Meta only for a Click-to-WhatsApp origin. Do not
  // substitute source_id: it identifies the ad source, not the click itself.
  const ctwaClid = clean(referral?.ctwa_clid || referral?.ctwaClid);
  const pageScopedUserId = clean(message?.from);
  if (!ctwaClid) return { sent: false, skipped: true, reason: 'not_attributed_to_ctwa' };

  const result = await db.query(`
    UPDATE conversations SET meta_ctwa_clid=$3,meta_page_scoped_user_id=$4,meta_referral=$5,updated_at=now()
    WHERE id=$1 AND organization_id=$2
    RETURNING id
  `, [conversationId, organizationId, ctwaClid, pageScopedUserId, JSON.stringify(referral)]);
  if (!result.rows[0]) return { sent: false, skipped: true, reason: 'conversation_not_found' };

  const contact = await db.query(`
    SELECT ct.phone_number,c.meta_ctwa_clid,c.meta_page_scoped_user_id
    FROM conversations c JOIN contacts ct ON ct.id=c.contact_id
    WHERE c.id=$1 AND c.organization_id=$2
  `, [conversationId, organizationId]);
  const row = contact.rows[0];
  if (!row) return { sent: false, skipped: true, reason: 'contact_not_found' };
  const providerEventId = crypto.randomUUID();
  const payload = {
    event_name: 'LeadSubmitted',
    event_time: eventTime(),
    event_id: providerEventId,
    action_source: 'business_messaging',
    messaging_channel: 'whatsapp',
  };
  const dataset = configured() ? await whatsappDataset() : { id: config().datasetId, wabaId: clean(config().wabaId) };
  if (dataset.error) return { sent: false, skipped: true, reason: 'whatsapp_dataset' };
  payload.user_data = whatsappUserData(row.meta_ctwa_clid, dataset.wabaId);
  const outcome = await send({ organizationId, conversationId, eventName: 'LeadSubmitted', dedupeKey: `lead:${conversationId}`, payload, providerEventId, datasetId: dataset.id, token: dataset.token });
  if (outcome.sent) await db.query('UPDATE conversations SET meta_lead_submitted_at=now() WHERE id=$1 AND organization_id=$2', [conversationId, organizationId]);
  return outcome;
};

// Canal del chat: Messenger e Instagram guardan el contacto como «fb:<PSID>» / «ig:<IGSID>».
const channelOf = (phone) => {
  const raw = String(phone || '');
  if (raw.startsWith('ig:')) return { channel: 'instagram', userId: raw.slice(3) };
  if (raw.startsWith('fb:')) return { channel: 'messenger', userId: raw.slice(3) };
  return { channel: 'whatsapp', userId: null };
};
exports.channelOf = channelOf;

/**
 * Qué mandar a Meta según el canal (Conversions API for Business Messaging):
 * WhatsApp → ctwa_clid (+ WABA y página); Messenger → página + PSID; Instagram → cuenta + IGSID.
 * Devuelve { skip } cuando no hay con qué atribuir la compra.
 */
const purchaseTarget = async (row) => {
  const current = config();
  const { channel, userId } = channelOf(row.phone_number);
  if (channel === 'whatsapp') {
    // Sin ctwa_clid la compra no se puede atribuir a un anuncio de clic a WhatsApp.
    if (!clean(row.meta_ctwa_clid)) return { skip: 'not_attributed_to_ctwa' };
    const dataset = configured() ? await whatsappDataset() : { id: current.datasetId, wabaId: clean(current.wabaId) };
    if (dataset.error) return { error: `Meta no dio el conjunto de datos de tu cuenta de WhatsApp Business. Intentos: ${dataset.error}. Revisa que el token tenga los permisos whatsapp_business_management y whatsapp_business_manage_events.` };
    return { channel, datasetId: dataset.id, token: dataset.token, userData: whatsappUserData(row.meta_ctwa_clid, dataset.wabaId) };
  }
  if (channel === 'messenger') {
    if (!clean(current.pageId) || !clean(userId)) return { skip: 'configuration' };
    return { channel, datasetId: current.messengerDatasetId || current.datasetId, userData: { page_id: clean(current.pageId), page_scoped_user_id: clean(userId) } };
  }
  if (!clean(current.instagramAccountId) || !clean(userId)) return { skip: 'configuration' };
  return { channel, datasetId: current.instagramDatasetId || current.datasetId, userData: { instagram_business_account_id: clean(current.instagramAccountId), ig_sid: clean(userId) } };
};

// Fecha local de México para el «una compra por chat al día» de las compras marcadas sin venta.
const mexicoDay = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

exports.reportPurchase = async (organizationId, conversationId, input) => {
  const parsed = purchaseSchema.safeParse(input);
  if (!parsed.success) {
    const error = new Error(parsed.error.issues[0].message);
    error.status = 400;
    throw error;
  }
  const data = parsed.data;
  const conversation = await db.query(`
    SELECT c.id,c.meta_ctwa_clid,c.meta_page_scoped_user_id,ct.phone_number
    FROM conversations c JOIN contacts ct ON ct.id=c.contact_id
    WHERE c.id=$1 AND c.organization_id=$2
  `, [conversationId, organizationId]);
  const row = conversation.rows[0];
  if (!row) {
    const error = new Error('Conversation not found');
    error.status = 404;
    throw error;
  }
  const target = await purchaseTarget(row);
  if (target.error) {
    console.warn(JSON.stringify({ level: 'warn', message: 'Meta CAPI Purchase not sent', conversationId, errorMessage: target.error }));
    return { sent: false, error: target.error };
  }
  if (target.skip) {
    console.info(JSON.stringify({ level: 'info', message: 'Meta CAPI Purchase skipped', reason: target.skip, conversationId }));
    return { sent: false, skipped: true, reason: target.skip };
  }
  const providerEventId = crypto.randomUUID();
  const orderId = data.saleId !== undefined ? String(data.saleId) : `chat:${conversationId}:${mexicoDay()}`;
  const payload = {
    event_name: 'Purchase',
    event_time: eventTime(),
    event_id: providerEventId,
    action_source: 'business_messaging',
    messaging_channel: target.channel,
    user_data: target.userData,
    custom_data: {
      currency: data.currency.toUpperCase(),
      value: Number(data.value.toFixed(2)),
      num_items: data.itemCount,
      order_id: orderId,
    },
  };
  const outcome = await send({ organizationId, conversationId, eventName: 'Purchase', dedupeKey: `purchase:${orderId}`, payload, providerEventId, datasetId: target.datasetId, token: target.token });
  return { ...outcome, channel: target.channel };
};
