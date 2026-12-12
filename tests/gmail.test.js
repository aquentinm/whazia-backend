process.env.GMAIL_CLIENT_ID = 'client-id.apps.googleusercontent.com';
process.env.GMAIL_CLIENT_SECRET = 'client-secret';
process.env.APP_URL = 'https://whazia.test';

const request = require('supertest');
const { app, db } = require('./helpers');
const { migrate } = require('../src/db/migrate');
const sales = require('../src/services/sales-assistant');
const gmail = require('../src/services/gmail');

const ADMIN = { Authorization: 'Bearer admin_token_de_test_0123456789' };
const OWN = 'whazia01@gmail.com';
const b64 = (s) => Buffer.from(s).toString('base64url');

afterAll(() => db.pool.end());
afterEach(() => jest.restoreAllMocks());
beforeEach(async () => {
  await migrate();
  await db.query('TRUNCATE app_settings, email_replies');
  gmail._reset();
});

function msg(id, { threadId = 't1', from = 'Awa Diallo <awa@boutique.cg>', subject = 'Tarifs', text = 'Bonjour, combien coûte Whazia ?', headers = [], labels = ['INBOX'] } = {}) {
  return {
    id,
    threadId,
    labelIds: labels,
    payload: {
      mimeType: 'multipart/alternative',
      headers: [{ name: 'From', value: from }, { name: 'Subject', value: subject }, { name: 'Message-ID', value: `<${id}@mail>` }, ...headers],
      parts: [{ mimeType: 'text/plain', body: { data: b64(text) } }, { mimeType: 'text/html', body: { data: b64(`<p>${text}</p>`) } }],
    },
  };
}

// Simule Google (OAuth + API Gmail) et enregistre les appels.
function mockGoogle({ inbox = [], threads = {} } = {}) {
  const calls = [];
  const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
  jest.spyOn(global, 'fetch').mockImplementation(async (url, opts = {}) => {
    const u = String(url);
    calls.push({ url: u, method: opts.method || 'GET', body: opts.body });
    if (u.startsWith('https://oauth2.googleapis.com/token')) {
      const p = new URLSearchParams(opts.body);
      if (p.get('grant_type') === 'authorization_code') {
        return json({ access_token: 'at1', refresh_token: 'rt1', expires_in: 3600, scope: 'https://www.googleapis.com/auth/gmail.modify' });
      }
      return json({ access_token: 'at2', expires_in: 3600 });
    }
    if (u.endsWith('/profile')) return json({ emailAddress: OWN });
    if (u.includes('/messages?q=')) return json({ messages: inbox.map((m) => ({ id: m.id, threadId: m.threadId })) });
    const one = u.match(/\/messages\/(\w+)\?format=full/);
    if (one) return json(inbox.find((m) => m.id === one[1]));
    const th = u.match(/\/threads\/(\w+)\?format=full/);
    if (th) return json({ id: th[1], messages: threads[th[1]] || inbox.filter((m) => m.threadId === th[1]) });
    if (u.endsWith('/messages/send')) return json({ id: `sent${calls.length}`, threadId: JSON.parse(opts.body).threadId });
    if (u.includes('/modify')) return json({});
    return json({ error: { message: `inattendu ${u}` } }, 404);
  });
  return calls;
}

function fakeJulie(reply) {
  const requests = [];
  sales.setClient({ messages: { create: async (params) => { requests.push(params); return { stop_reason: 'end_turn', content: [{ type: 'text', text: reply }] }; } } });
  return requests;
}

async function connect() {
  mockGoogle();
  const { body } = await request(app).post('/api/v1/admin/gmail/connect').set(ADMIN).expect(200);
  const url = new URL(body.url);
  expect(url.searchParams.get('redirect_uri')).toBe('https://whazia.test/api/v1/gmail/callback');
  expect(url.searchParams.get('access_type')).toBe('offline');
  const res = await request(app).get('/api/v1/gmail/callback').query({ code: 'c', state: url.searchParams.get('state') });
  expect(res.status).toBe(302);
  expect(res.headers.location).toContain('gmail=ok');
  // Les e-mails arrivés avant la connexion sont ignorés : on recule la date pour les tests.
  await db.query("UPDATE app_settings SET value = '2026-01-01T00:00:00Z' WHERE key = 'gmail_connected_at'");
  jest.restoreAllMocks();
  gmail._reset();
}

test('connexion : état signé obligatoire, jeton chiffré en base', async () => {
  const bad = await request(app).get('/api/v1/gmail/callback').query({ code: 'c', state: '9999999999999.faux' });
  expect(bad.headers.location).toContain('gmail=error');
  await connect();
  const { rows } = await db.query("SELECT value FROM app_settings WHERE key = 'gmail_refresh_token'");
  expect(rows[0].value).not.toContain('rt1');
  const st = await request(app).get('/api/v1/admin/gmail').set(ADMIN).expect(200);
  expect(st.body).toMatchObject({ configured: true, connected: true, address: OWN });
});

test('Julie répond dans le même fil, avec le prompt e-mail', async () => {
  await connect();
  const requests = fakeJulie('Bonjour Awa,\n\nLa formule Starter coûte 9 900 FCFA par mois.\n\nJulie\nConseillère clientèle, Whazia');
  const calls = mockGoogle({ inbox: [msg('m1')] });
  const out = await gmail.pollInbox();
  expect(out).toMatchObject({ replied: 1, error: 0 });

  const system = requests[0].system[0].text;
  expect(system).toContain("e-mails envoyés à l'adresse de contact");
  expect(system).toContain('[HUMAIN]');
  expect(requests[0].messages[0].content).toContain('Objet : Tarifs');
  expect(requests[0].messages[0].content).toContain('combien coûte Whazia');

  const send = calls.find((c) => c.url.endsWith('/messages/send'));
  const body = JSON.parse(send.body);
  expect(body.threadId).toBe('t1');
  const raw = Buffer.from(body.raw, 'base64url').toString();
  expect(raw).toContain('To: awa@boutique.cg');
  expect(raw).toContain('Subject: Re: Tarifs');
  expect(raw).toContain('In-Reply-To: <m1@mail>');
  expect(Buffer.from(raw.split('\r\n\r\n')[1].replace(/\r\n/g, ''), 'base64').toString()).toContain('9 900 FCFA');

  // Un e-mail n'est traité qu'une fois.
  const again = mockGoogle({ inbox: [msg('m1')] });
  await gmail.pollInbox();
  expect(again.some((c) => c.url.endsWith('/messages/send'))).toBe(false);
});

test('envois automatiques et listes de diffusion : pas de réponse', async () => {
  await connect();
  const requests = fakeJulie('ne doit pas partir');
  const calls = mockGoogle({
    inbox: [
      msg('a1', { threadId: 'ta', from: 'Google <no-reply@accounts.google.com>' }),
      msg('a2', { threadId: 'tb', headers: [{ name: 'Auto-Submitted', value: 'auto-replied' }] }),
      msg('a3', { threadId: 'tc', headers: [{ name: 'List-Unsubscribe', value: '<mailto:x@y>' }] }),
      msg('a4', { threadId: 'td', labels: ['INBOX', 'CATEGORY_PROMOTIONS'] }),
    ],
  });
  expect(await gmail.pollInbox()).toMatchObject({ skipped: 4, replied: 0 });
  expect(requests).toHaveLength(0);
  expect(calls.some((c) => c.url.endsWith('/messages/send'))).toBe(false);
});

test("balise [HUMAIN] : réponse d'attente, fil étoilé, alerte à l'équipe, Julie se retire du fil", async () => {
  await connect();
  const config = require('../src/config');
  config.CONTACT_EMAIL = OWN; // alerte envoyée à la boîte elle-même
  fakeJulie('[HUMAIN] Bonjour, un membre de l\'équipe vous répond très vite.\n\nJulie');
  const calls = mockGoogle({ inbox: [msg('h1', { threadId: 'th', text: 'Mon paiement a été débité deux fois !' })] });
  expect(await gmail.pollInbox()).toMatchObject({ human: 1 });
  const raw = Buffer.from(JSON.parse(calls.find((c) => c.url.endsWith('/messages/send')).body).raw, 'base64url').toString();
  expect(Buffer.from(raw.split('\r\n\r\n')[1].replace(/\r\n/g, ''), 'base64').toString()).not.toContain('[HUMAIN]');
  const modify = calls.find((c) => c.url.includes('/threads/th/modify'));
  expect(JSON.parse(modify.body).addLabelIds).toContain('STARRED');
  const sends = calls.filter((c) => c.url.endsWith('/messages/send'));
  expect(sends).toHaveLength(2);
  const alert = Buffer.from(JSON.parse(sends[1].body).raw, 'base64url').toString();
  expect(alert).toContain(`To: ${OWN}`);
  expect(Buffer.from(alert.split('\r\n\r\n')[1].replace(/\r\n/g, ''), 'base64').toString()).toContain('débité deux fois');
  config.CONTACT_EMAIL = undefined;

  // L'alerte reçue dans la boîte n'est pas traitée par Julie (pas de boucle).
  const loop = fakeJulie('ne doit pas partir');
  mockGoogle({ inbox: [msg('al1', { threadId: 'tal', from: `Julie - Whazia <${OWN}>`, subject: 'Julie vous transfère un e-mail' })] });
  expect(await gmail.pollInbox()).toMatchObject({ skipped: 1, replied: 0 });
  expect(loop).toHaveLength(0);

  const requests = fakeJulie('ne doit pas partir');
  mockGoogle({ inbox: [msg('h2', { threadId: 'th', text: 'Alors ?' })] });
  expect(await gmail.pollInbox()).toMatchObject({ skipped: 1 });
  expect(requests).toHaveLength(0);
});

test("pas de réponse si l'équipe a déjà répondu à la main dans le fil", async () => {
  await connect();
  const requests = fakeJulie('ne doit pas partir');
  const first = msg('x1', { threadId: 'tx' });
  const manual = msg('x2', { threadId: 'tx', from: `Whazia <${OWN}>`, text: 'Je vous rappelle.' });
  const follow = msg('x3', { threadId: 'tx', text: 'Merci, à quelle heure ?' });
  mockGoogle({ inbox: [follow], threads: { tx: [first, manual, follow] } });
  expect(await gmail.pollInbox()).toMatchObject({ skipped: 1 });
  expect(requests).toHaveLength(0);
});

test('le texte cité des messages précédents est retiré', () => {
  const text = 'Merci pour votre réponse.\n\nLe ven. 12 déc. 2026 à 09:00, Julie <whazia01@gmail.com> a\nécrit :\n> ancien message';
  expect(gmail.bodyText(msg('q', { text }))).toBe('Merci pour votre réponse.');
});
