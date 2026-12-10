const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../lib/db');
const queue = require('../lib/queue');
const realtime = require('../lib/realtime');
const remarketing = require('../services/remarketing.service');
// Sin horario de pausa en estas pruebas: los envíos salen al momento.
require('../services/remarketing-schedule.service').deferUntil = async () => null;

const columnId = '22222222-2222-4222-8222-222222222222';
const templateId = '44444444-4444-4444-8444-444444444444';
const templateRow = { id: templateId, name: 'catalogo_mayoreo', language: 'es_MX', status: 'APPROVED', components: [{ type: 'BODY', text: 'Hola {{1}}, actualizamos el catálogo.' }], variable_mappings: [{ component: 'body', position: 1, source: 'contact.name' }] };

test('resume a quién se envía y por qué se omite al resto', () => {
  const rows = [
    { id: 'a', channel: 'whatsapp', recent: false }, { id: 'b', channel: 'whatsapp', recent: true },
    { id: 'c', channel: 'messenger', recent: false }, { id: 'd', channel: 'whatsapp', recent: false },
  ];
  const saved = process.env.REMARKETING_TEMPLATE_MAX; process.env.REMARKETING_TEMPLATE_MAX = '1';
  try {
    const summary = remarketing.audienceSummary(rows);
    assert.deepEqual({ ...summary, recipients: summary.recipients.map((row) => row.id) }, { total: 4, scenariosPaused: 0, eligible: 1, inWindow: 0, otherChannel: 1, already: 0, recent: 1, overLimit: 1, max: 1, recipients: ['a'] });
  } finally { if (saved === undefined) delete process.env.REMARKETING_TEMPLATE_MAX; else process.env.REMARKETING_TEMPLATE_MAX = saved; }
});

test('encola la plantilla con el nombre de cada lead y omite a quien no tiene el dato', async () => {
  const calls = []; const jobs = [];
  const client = { query: async (sql, args) => {
    calls.push({ sql, args });
    if (sql.startsWith('SELECT id FROM lead_columns')) return { rows: [{ id: columnId }] };
    if (sql.includes('FROM whatsapp_templates')) return { rows: [templateRow] };
    if (sql.includes('FROM conversations c JOIN contacts')) return { rows: [{ id: 'c1', name: 'Ana', phone_number: '521', channel: 'whatsapp', recent: false }, { id: 'c2', name: null, phone_number: '522', channel: 'whatsapp', recent: false }] };
    if (sql.includes('INSERT INTO remarketing_campaigns')) return { rows: [{ id: 'camp' }] };
    if (sql.includes('INSERT INTO messages')) return { rows: [{ id: `m${calls.length}` }] };
    return { rows: [] };
  } };
  const original = { transaction: db.transaction, queue: queue.outboundQueue, publish: realtime.publish };
  db.transaction = (fn) => fn(client);
  queue.outboundQueue = () => ({ add: async (...args) => jobs.push(args) });
  realtime.publish = async () => {};
  try {
    const result = await remarketing.queueTemplateCampaign('org', { columnId, templateId });
    assert.equal(result.queued, 1);
    assert.equal(result.skipped.missingData, 1);
    const message = calls.find((call) => call.sql.includes('INSERT INTO messages'));
    assert.deepEqual(JSON.parse(message.args[2]).components, [{ type: 'body', parameters: [{ type: 'text', text: 'Ana' }] }]);
    assert.equal(jobs.length, 1);
    assert.equal(result.scenariosEnabled, 0);
    assert.ok(!calls.some((call) => call.sql.includes('SET scenario_enabled')), 'sin la casilla no toca los escenarios');
  } finally { db.transaction = original.transaction; queue.outboundQueue = original.queue; realtime.publish = original.publish; }
});

test('vuelve a atender las respuestas a plantillas que quedaron sin respuesta', async () => {
  const automations = require('../services/automation.service');
  const original = { query: db.query, process: automations.processIncoming, publish: realtime.publish };
  const processed = []; const updates = []; let outbound = 0;
  db.query = async (sql, args) => {
    if (sql.startsWith('UPDATE conversations')) updates.push({ sql, args });
    if (sql.includes('JOIN LATERAL')) return { rows: [
      { conversationId: 'c1', botEnabled: true, scenariosEnabled: true, messageId: 'wamid.1', type: 'button', body: 'Sí, quiero ver el catálogo', metadata: { button: { text: 'Sí, quiero ver el catálogo', payload: 'si' } } },
      { conversationId: 'c2', botEnabled: false, scenariosEnabled: true, messageId: 'wamid.2', type: 'button', body: 'Sí', metadata: null },
    ] };
    if (sql.includes("direction='outbound'")) return { rows: [{ n: outbound }] };
    return { rows: [] };
  };
  automations.processIncoming = async (...args) => { processed.push(args); outbound += 1; };
  realtime.publish = async () => {};
  try {
    assert.deepEqual(await remarketing.pendingTemplateReplies('org', {}), { hours: 72, pending: 2, ready: 1, botPaused: 1, scenariosPaused: 0, bothPaused: 0 });
    assert.deepEqual(await remarketing.reprocessTemplateReplies('org', {}), { processed: 1, answered: 1, unanswered: 0, scenariosEnabled: 0, botEnabled: 0, skipped: 1 });
    const [, conversationId, message, options] = processed[0];
    assert.equal(conversationId, 'c1');
    assert.match(message.id, /^reprocess:wamid\.1:/, 'id propio para no chocar con el mensaje original');
    assert.deepEqual({ ...message, id: undefined }, { id: undefined, type: 'button', button: { text: 'Sí, quiero ver el catálogo', payload: 'si' } });
    assert.deepEqual(options, { reprocess: true });
    processed.length = 0;
    assert.deepEqual(await remarketing.reprocessTemplateReplies('org', { enableBot: true }), { processed: 2, answered: 2, unanswered: 0, scenariosEnabled: 0, botEnabled: 1, skipped: 0 });
    assert.ok(updates.some((call) => call.sql.includes('SET auto_reply_enabled = true') && call.args[1].join() === 'c2'), 'solo enciende el bot en el chat pausado');
  } finally { db.query = original.query; automations.processIncoming = original.process; realtime.publish = original.publish; }
});

test('con «Encender escenarios para todos» prende solo los chats de la columna que los tienen pausados', async () => {
  const calls = [];
  const client = { query: async (sql, args) => {
    calls.push({ sql, args });
    if (sql.startsWith('SELECT id FROM lead_columns')) return { rows: [{ id: columnId }] };
    if (sql.includes('SET scenario_enabled = true')) return { rows: [{ id: 'c2' }, { id: 'c3' }], rowCount: 2 };
    if (sql.includes('FROM whatsapp_templates')) return { rows: [templateRow] };
    if (sql.includes('FROM conversations c JOIN contacts')) return { rows: [{ id: 'c1', name: 'Ana', phone_number: '521', channel: 'whatsapp', recent: false }] };
    if (sql.includes('INSERT INTO remarketing_campaigns')) return { rows: [{ id: 'camp' }] };
    if (sql.includes('INSERT INTO messages')) return { rows: [{ id: 'm1' }] };
    return { rows: [] };
  } };
  const original = { transaction: db.transaction, queue: queue.outboundQueue, publish: realtime.publish };
  db.transaction = (fn) => fn(client);
  queue.outboundQueue = () => ({ add: async () => {} });
  realtime.publish = async () => {};
  try {
    const result = await remarketing.queueTemplateCampaign('org', { columnId, templateId, enableScenarios: true });
    assert.equal(result.scenariosEnabled, 2);
    const update = calls.find((call) => call.sql.includes('SET scenario_enabled = true'));
    assert.match(update.sql, /lead_column_id = \$2 AND scenario_enabled = false/);
    assert.deepEqual(update.args, ['org', columnId]);
  } finally { db.transaction = original.transaction; queue.outboundQueue = original.queue; realtime.publish = original.publish; }
});

test('gratis con botones: ventana abierta al momento de salir (si queda programado, a la hora de reanudar)', () => {
  const now = new Date('2026-11-27T22:00:00Z');
  const row = { lastInboundAt: '2026-11-27T10:00:00Z' }; // hace 12 h
  assert.equal(remarketing.inWindowAt(row, now), true);
  assert.equal(remarketing.inWindowAt(row, new Date('2026-11-28T09:30:00Z')), false, 'programado para la mañana: ya pasaron 23 h');
  assert.equal(remarketing.inWindowAt({ lastInboundAt: null }, now), false, 'nunca escribió');
});

test('no se repite la misma plantilla en la misma columna', () => {
  const rows = [
    { id: 'a', channel: 'whatsapp', recent: false, sameHere: true }, { id: 'b', channel: 'whatsapp', recent: false, sameHere: false },
    { id: 'c', channel: 'whatsapp', recent: true, sameHere: false },
  ];
  const summary = remarketing.audienceSummary(rows);
  assert.deepEqual(summary.recipients.map((row) => row.id), ['b']);
  assert.equal(summary.already, 1);
  assert.equal(summary.recent, 1);
});

test('la vista previa dice cuántos respondieron al remarketing de la columna', async () => {
  const db = require('../lib/db');
  const original = db.query;
  db.query = async (sql) => sql.includes('WITH last AS')
    ? { rows: [{ sent: 12, replied: 3, noReply: 9, noReplyOver48h: 7 }] }
    : { rows: [{ total: 20, eligible: 4, already: 2 }] };
  try {
    const preview = await remarketing.previewCampaign('org', '11111111-1111-4111-8111-111111111111');
    assert.deepEqual(preview, { total: 20, eligible: 4, already: 2, responses: { sent: 12, replied: 3, noReply: 9, noReplyOver48h: 7 } });
  } finally { db.query = original; }
});
