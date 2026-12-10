const crypto = require('node:crypto');
const request = require('supertest');
const { createApp } = require('../src/app');
const { migrate } = require('../src/db/migrate');
const db = require('../src/db/pool');
const agentService = require('../src/services/agent');

const app = createApp();

async function resetDb() {
  await migrate();
  await db.query('TRUNCATE merchants CASCADE');
}

async function registerMerchant(name = 'Boutique Test', email = `m${Date.now()}${Math.random()}@test.cd`) {
  const res = await request(app).post('/api/v1/auth/register')
    .send({ name, email, password: 'motdepasse123', sector: 'Mode' });
  if (res.status !== 201) throw new Error(JSON.stringify(res.body));
  return { token: res.body.token, merchant: res.body.merchant, auth: { Authorization: `Bearer ${res.body.token}` } };
}

// Simule l'API Graph de Meta et enregistre les appels.
function mockMeta() {
  const calls = [];
  let n = 0;
  const spy = jest.spyOn(global, 'fetch').mockImplementation(async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ url: String(url), method: opts.method, body });
    let data = { success: true };
    if (String(url).includes('/messages') && body?.type === 'text') data = { messages: [{ id: `wamid.out.${++n}` }] };
    if (opts.method === 'GET') data = { display_phone_number: '+243 900 000 000', verified_name: 'Boutique Test' };
    return new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  return { calls, sent: () => calls.filter((c) => c.body?.type === 'text'), restore: () => spy.mockRestore() };
}

// Faux client Anthropic : renvoie les réponses fournies dans l'ordre.
function fakeClaude(...responses) {
  const requests = [];
  agentService.setClient({
    beta: {
      messages: {
        create: async (params) => {
          requests.push(params);
          const r = responses.shift();
          if (r instanceof Error) throw r;
          return r ?? { stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] };
        },
      },
    },
  });
  return requests;
}

const textReply = (text) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text }] });

function inboundPayload({ phoneNumberId = '111', from = '243810000001', text = 'Bonjour', id = `wamid.in.${Math.random()}`, name = 'Client' } = {}) {
  return {
    object: 'whatsapp_business_account',
    entry: [{
      id: 'waba',
      changes: [{
        field: 'messages',
        value: {
          messaging_product: 'whatsapp',
          metadata: { phone_number_id: phoneNumberId, display_phone_number: '243900000000' },
          contacts: [{ wa_id: from, profile: { name } }],
          messages: [{ from, id, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text } }],
        },
      }],
    }],
  };
}

const sign = (raw) => `sha256=${crypto.createHmac('sha256', 'meta_app_secret').update(raw).digest('hex')}`;

module.exports = { app, db, resetDb, registerMerchant, mockMeta, fakeClaude, textReply, inboundPayload, sign };
