const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../lib/db');
const capi = require('../services/meta-conversions.service');

const env = { META_CAPI_ENABLED: 'true', META_CAPI_ACCESS_TOKEN: 't', META_CAPI_DATASET_ID: 'ds', META_CAPI_PAGE_ID: 'page1', META_CAPI_WABA_ID: 'waba1', META_CAPI_INSTAGRAM_ACCOUNT_ID: 'ig1', META_CAPI_INSTAGRAM_DATASET_ID: 'dsig' };
const withMeta = async (phone, ctwa, fn) => {
  const saved = { ...process.env }; Object.assign(process.env, env);
  const original = { query: db.query, fetch: global.fetch };
  const calls = { audit: [], fetch: [] };
  db.query = async (sql, args) => {
    if (sql.includes('FROM conversations c JOIN contacts')) return { rows: [{ id: 'c', meta_ctwa_clid: ctwa, phone_number: phone }] };
    if (sql.includes('INSERT INTO meta_conversion_events')) { calls.audit.push({ sql, args }); return { rowCount: 1, rows: [{ id: 'e' }] }; }
    return { rows: [] };
  };
  capi.resetDatasetCache();
  global.fetch = async (url, init) => {
    if (url.includes('/dataset?')) return { ok: true, json: async () => ({ id: 'ds' }) };
    calls.fetch.push({ url, body: JSON.parse(init.body) }); return { ok: true, json: async () => ({ events_received: 1 }) };
  };
  try { await fn(calls); } finally { db.query = original.query; global.fetch = original.fetch; process.env = saved; }
};

test('compra marcada desde el chat de WhatsApp: ctwa_clid + WABA, una por chat al día', () => withMeta('5212761320660', 'clid-1', async (calls) => {
  const result = await capi.reportPurchase('org', 'c', { value: 1029.2, itemCount: 120 });
  assert.equal(result.sent, true);
  const event = calls.fetch[0].body.data[0];
  assert.equal(event.event_name, 'Purchase');
  assert.equal(event.messaging_channel, 'whatsapp');
  assert.deepEqual(event.user_data, { ctwa_clid: 'clid-1', whatsapp_business_account_id: 'waba1' });
  assert.equal(event.custom_data.value, 1029.2);
  assert.match(calls.audit[0].args[3], /^purchase:chat:c:\d{4}-\d{2}-\d{2}$/);
  assert.ok(calls.audit[0].sql.includes("WHERE meta_conversion_events.status='failed'"), 'un intento fallido se puede reintentar');
}));

test('WhatsApp sin anuncio no se reporta', () => withMeta('5212761320660', null, async (calls) => {
  assert.deepEqual(await capi.reportPurchase('org', 'c', { value: 829.2, itemCount: 120 }), { sent: false, skipped: true, reason: 'not_attributed_to_ctwa' });
  assert.equal(calls.fetch.length, 0);
}));

test('Messenger usa página + PSID e Instagram cuenta + IGSID con su dataset', async () => {
  await withMeta('fb:psid9', null, async (calls) => {
    await capi.reportPurchase('org', 'c', { value: 829.2, itemCount: 120 });
    const event = calls.fetch[0].body.data[0];
    assert.equal(event.messaging_channel, 'messenger');
    assert.deepEqual(event.user_data, { page_id: 'page1', page_scoped_user_id: 'psid9' });
    assert.match(calls.fetch[0].url, /\/ds\/events/);
  });
  await withMeta('ig:igsid7', null, async (calls) => {
    await capi.reportPurchase('org', 'c', { value: 829.2, itemCount: 120, saleId: 55 });
    const event = calls.fetch[0].body.data[0];
    assert.equal(event.messaging_channel, 'instagram');
    assert.deepEqual(event.user_data, { instagram_business_account_id: 'ig1', ig_sid: 'igsid7' });
    assert.match(calls.fetch[0].url, /\/dsig\/events/);
    assert.equal(calls.audit[0].args[3], 'purchase:55');
  });
});

test('si Meta rechaza, se muestra su mensaje y código', () => withMeta('5212761320660', 'clid-1', async () => {
  global.fetch = async (url) => url.includes('/dataset?') ? { ok: true, json: async () => ({ id: 'ds' }) } : ({ ok: false, status: 400, json: async () => ({ error: { message: 'Invalid parameter', code: 100, error_subcode: 2804003, error_user_msg: 'Falta whatsapp_business_account_id' } }) });
  const result = await capi.reportPurchase('org', 'c', { value: 829.2, itemCount: 1 });
  assert.equal(result.sent, false);
  assert.equal(result.error, 'Meta no aceptó el evento: Falta whatsapp_business_account_id (código 100, subcódigo 2804003)');
}));

test('WhatsApp: usa el dataset ligado a la WABA (POST /{WABA}/dataset), una sola vez', () => withMeta('5219871139658', 'clid-9', async (calls) => {
  capi.resetDatasetCache();
  const urls = [];
  global.fetch = async (url, init) => {
    urls.push(url);
    if (url.includes('/waba1/dataset')) return { ok: true, json: async () => ({ id: 'dswaba' }) };
    calls.fetch.push({ url, body: JSON.parse(init.body) });
    return { ok: true, json: async () => ({ events_received: 1 }) };
  };
  await capi.reportPurchase('org', 'c', { value: 1029.2, itemCount: 1, saleId: 'a' });
  await capi.reportPurchase('org', 'c', { value: 1029.2, itemCount: 1, saleId: 'b' });
  assert.equal(urls.filter((url) => url.includes('/dataset?')).length, 1, 'se pide una vez');
  assert.ok(calls.fetch.every((call) => /\/dswaba\/events/.test(call.url)));
  capi.resetDatasetCache();
  process.env.META_CAPI_WHATSAPP_DATASET_ID = 'dsfijo';
  await capi.reportPurchase('org', 'c', { value: 1, itemCount: 1, saleId: 'c' });
  assert.match(calls.fetch.at(-1).url, /\/dsfijo\/events/, 'la variable manda');
}));

test('WhatsApp: si Meta no da el dataset de la WABA, no se manda al general y se explica por qué', () => withMeta('5219871139658', 'clid-9', async (calls) => {
  capi.resetDatasetCache();
  global.fetch = async (url, init) => {
    if (url.includes('/dataset?')) return { ok: false, status: 403, json: async () => ({ error: { message: 'Permissions error', code: 200 } }) };
    calls.fetch.push({ url, body: JSON.parse(init.body) });
    return { ok: true, json: async () => ({}) };
  };
  const result = await capi.reportPurchase('org', 'c', { value: 1, itemCount: 1, saleId: 'z' });
  assert.equal(result.sent, false);
  assert.match(result.error, /Permissions error/);
  assert.match(result.error, /whatsapp_business_manage_events/);
  assert.equal(calls.fetch.length, 0, 'no se mandó al dataset equivocado');
}));

test('WhatsApp: si el token de conversiones no puede, usa la WABA y el token con los que ya se mandan mensajes', () => withMeta('5219871139658', 'clid-9', async (calls) => {
  capi.resetDatasetCache();
  process.env.WHATSAPP_BUSINESS_ACCOUNT_ID = 'wabaReal';
  process.env.WHATSAPP_ACCESS_TOKEN = 'tokenWA';
  global.fetch = async (url, init) => {
    if (url.includes('/dataset?')) {
      return url.includes('/wabaReal/') && url.includes('access_token=tokenWA')
        ? { ok: true, json: async () => ({ id: 'dsReal' }) }
        : { ok: false, status: 400, json: async () => ({ error: { message: 'Unsupported post request' } }) };
    }
    calls.fetch.push({ url, body: JSON.parse(init.body) });
    return { ok: true, json: async () => ({}) };
  };
  const result = await capi.reportPurchase('org', 'c', { value: 1, itemCount: 1, saleId: 'w' });
  assert.equal(result.sent, true);
  assert.match(calls.fetch[0].url, /\/dsReal\/events\?access_token=tokenWA/);
  assert.equal(calls.fetch[0].body.data[0].user_data.whatsapp_business_account_id, 'wabaReal');
}));
