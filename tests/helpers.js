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
// wabas : WABA accessibles au token -> numéros qu'ils contiennent.
function mockMeta({ wabas = { 222: ['111'] }, subscribeFails = false, debugFails = false, businesses = {}, registerFails = false, codeFails = false, addFails = false, verifyFails = false } = {}) {
  const calls = [];
  let n = 0;
  const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
  const spy = jest.spyOn(global, 'fetch').mockImplementation(async (url, opts = {}) => {
    const u = String(url);
    const body = typeof opts.body === 'string' ? JSON.parse(opts.body) : null;
    calls.push({ url: u, method: opts.method, body });
    // Médias reçus : /{media-id} → URL temporaire, puis le fichier ; transcription Groq.
    if (u.includes('/media-file/')) return new Response(Buffer.from(`bytes-${u.split('/').pop()}`), { headers: { 'Content-Type': 'image/jpeg' } });
    const media = u.match(/\/(media\.[\w.-]+)$/);
    if (media) return json({ url: `https://lookaside.test/media-file/${media[1]}`, mime_type: media[1].includes('audio') ? 'audio/ogg; codecs=opus' : 'image/jpeg', file_size: 1000 });
    if (u.includes('/audio/transcriptions')) return json({ text: 'Bonjour, je veux la robe wax en taille M' });
    if (u.includes('/oauth/access_token')) {
      if (codeFails) return json({ error: { message: 'This authorization code has expired.' } }, 400);
      return json({ access_token: 'EAAG_business_token_123456', token_type: 'bearer' });
    }
    if (u.endsWith('/register')) {
      return registerFails ? json({ error: { message: 'Two step verification PIN mismatch', code: 133005 } }, 400) : json({ success: true });
    }
    if (opts.method === 'POST' && /\/\w+\/phone_numbers$/.test(u)) {
      return addFails ? json({ error: { message: 'Phone number already in use', code: 100 } }, 400) : json({ id: '901' });
    }
    if (u.endsWith('/request_code')) return json({ success: true });
    if (u.endsWith('/verify_code')) {
      return verifyFails ? json({ error: { message: 'Code invalide', error_user_msg: 'Le code saisi est incorrect.', code: 136025 } }, 400) : json({ success: true });
    }
    if (u.includes('/debug_token')) {
      if (debugFails) return json({ error: { message: '(#100) You must provide an app access token', code: 100 } }, 400);
      return json({ data: { granular_scopes: [{ scope: 'whatsapp_business_management', target_ids: Object.keys(wabas) }] } });
    }
    if (u.includes('/me/businesses')) return json({ data: Object.keys(businesses).map((id) => ({ id })) });
    const biz = u.match(/\/(\w+)\/(owned|client)_whatsapp_business_accounts/);
    if (biz) return json({ data: biz[2] === 'owned' ? (businesses[biz[1]] ?? []).map((id) => ({ id })) : [] });
    const pn = u.match(/\/(\w+)\/phone_numbers/);
    if (pn) {
      if (!wabas[pn[1]]) return json({ error: { message: 'Invalid parameter' } }, 400);
      return json({ data: wabas[pn[1]].map((id) => ({ id })) });
    }
    if (u.includes('/subscribed_apps')) {
      return subscribeFails ? json({ error: { message: 'Invalid parameter' } }, 400) : json({ success: true });
    }
    if (u.includes('/messages') && ['text', 'interactive'].includes(body?.type)) return json({ messages: [{ id: `wamid.out.${++n}` }] });
    if (opts.method === 'GET') return json({ display_phone_number: '+243 900 000 000', verified_name: 'Boutique Test' });
    return json({ success: true });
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

function inboundPayload({ phoneNumberId = '111', from = '243810000001', text = 'Bonjour', id = `wamid.in.${Math.random()}`, name = 'Client', message } = {}) {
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
          messages: [{ from, id, timestamp: String(Math.floor(Date.now() / 1000)), ...(message ?? { type: 'text', text: { body: text } }) }],
        },
      }],
    }],
  };
}

const sign = (raw) => `sha256=${crypto.createHmac('sha256', 'meta_app_secret').update(raw).digest('hex')}`;

module.exports = { app, db, resetDb, registerMerchant, mockMeta, fakeClaude, textReply, inboundPayload, sign };
