const request = require('supertest');
const { app, db, resetDb, registerMerchant } = require('./helpers');
const config = require('../src/config');
const gmail = require('../src/services/gmail');
const notices = require('../src/services/payment-notices');
const proof = require('../src/services/payment-proof');
const alerts = require('../src/services/alerts');

const ADMIN = { Authorization: 'Bearer admin_token_de_test_0123456789' };
const DKIM = 'mx.google.com;\r\n  dkim=pass header.i=@goespay.io header.s=s1 header.b=abc;\r\n  spf=pass smtp.mailfrom=x@goespay.io';
let inbox;
let reads;
let proofAlert;
let lostAlert;
let m;

function mail(id, text, { from = 'GoesPay <no-reply@goespay.io>', auth = DKIM, at = Date.now(), read = {} } = {}) {
  const amount = Number((text.match(/([\d ]+) FCFA/) || [])[1]?.replace(/ /g, '')) || null;
  reads.push({ type: 'paiement_recu', montant: amount, reference: text.match(/réf (\S+)/)?.[1] ?? null, telephone: text.match(/tél (\d+)/)?.[1] ?? null, ...read });
  inbox.unshift({
    id, threadId: id, internalDate: String(at), labelIds: ['INBOX'],
    payload: {
      mimeType: 'text/plain', body: { data: Buffer.from(text).toString('base64url') },
      headers: [{ name: 'Authentication-Results', value: auth }, { name: 'From', value: from }, { name: 'Subject', value: 'Paiement reçu' }],
    },
  });
}

beforeEach(async () => {
  await resetDb();
  await db.query("DELETE FROM app_settings WHERE key LIKE 'gmail_%'");
  Object.assign(config, { PAYMENT_PROVIDER: 'goespay', GMAIL_CLIENT_ID: 'id', GMAIL_CLIENT_SECRET: 's', APP_URL: 'https://whazia.test' });
  gmail._reset();
  inbox = [];
  reads = [];
  const { encrypt } = require('../src/lib/crypto');
  await db.query("INSERT INTO app_settings (key, value) VALUES ('gmail_address','contact@test.cd'), ('gmail_connected_at',$1), ('gmail_refresh_token',$2)",
    [new Date(Date.now() - 86400000).toISOString(), encrypt('rt')]);
  jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
    const u = String(url);
    const json = (d) => new Response(JSON.stringify(d), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (u.includes('oauth2')) return json({ access_token: 'a', expires_in: 3600 });
    if (u.includes('?q=')) return json({ messages: inbox.map((x) => ({ id: x.id })) });
    return json(inbox.find((x) => u.includes(`/messages/${x.id}?`)));
  });
  // Les e-mails authentifiés sont lus dans l'ordre d'arrivée.
  notices.setClient({ beta: { messages: { create: async () => {
    const r = reads.shift();
    if (r instanceof Error) throw r;
    return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(r) }] };
  } } } });
  proofAlert = jest.spyOn(alerts, 'paymentProof').mockResolvedValue({ sent: true });
  lostAlert = jest.spyOn(alerts, 'unmatchedPayment').mockResolvedValue({ sent: true });
  m = await registerMerchant('Wax Shop');
});
afterEach(() => jest.restoreAllMocks());
afterAll(() => db.pool.end());

const checkout = async (who = m, plan = 'starter', phone) => (await request(app).post('/api/v1/billing/checkout').set(who.auth).send({ plan, phone })).body;
const sub = async (who = m) => (await request(app).get('/api/v1/billing').set(who.auth)).body.subscription;
const receipt = (over = {}) => proof.setClient({ beta: { messages: { create: async () => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({
  est_un_recu: true, statut: 'reussi', montant: 11900, devise: 'FCFA', date_heure: new Date().toISOString().slice(0, 16),
  beneficiaire: 'GOESPAY', reference: 'GP-TX-000111', anomalies: [], ...over,
}) }] }) } } });
const capture = async (p, who = m) => {
  const image = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(p.id.padEnd(200, 'x'))]).toString('base64');
  return (await request(app).post(`/api/v1/billing/payments/${p.id}/proof`).set(who.auth).send({ image })).body;
};

test('notification GoesPay : le seul client en attente de ce montant est activé, sans capture ni action', async () => {
  await checkout();
  mail('n1', 'Vous avez reçu 11 900 FCFA réf GP-TX-000111');
  expect(await notices.pollNotices()).toMatchObject({ matched: 1 });
  const s = await sub();
  expect(s).toMatchObject({ status: 'active', plan: { id: 'starter' }, can_start_conversation: true });
  // Relever de nouveau ne prolonge pas l'abonnement.
  expect(await notices.pollNotices()).toMatchObject({ matched: 0 });
  expect((await sub()).paid_until).toBe(s.paid_until);
  const list = await request(app).get('/api/v1/admin/notices').set(ADMIN);
  expect(list.body).toMatchObject({ active: true, recent: [{ status: 'matched', merchant_name: 'Wax Shop' }] });
});

test('deux clients en attente : rien n’est activé, puis la capture désigne le bon', async () => {
  const other = await registerMerchant('Autre');
  await checkout(other);
  const p = await checkout();
  mail('n1', 'Vous avez reçu 11 900 FCFA réf GP-TX-000111');
  expect(await notices.pollNotices()).toMatchObject({ unmatched: 1 });
  expect(lostAlert).toHaveBeenCalledTimes(1);
  receipt();
  expect(await capture(p)).toMatchObject({ result: 'activated' });
  expect(await sub()).toMatchObject({ status: 'active', can_start_conversation: true });
  expect((await sub(other)).status).toBe('trialing');
  const { rows: [row] } = await db.query('SELECT proof_status, probation_until FROM payments WHERE id = $1', [p.id]);
  expect(row).toEqual({ proof_status: 'verified', probation_until: null });
});

test('deux clients en attente : le numéro ou la référence Whazia suffit', async () => {
  const other = await registerMerchant('Autre');
  const q = await checkout(other);
  await checkout(m, 'starter', '061234567');
  mail('n1', 'Vous avez reçu 11 900 FCFA tél 242061234567 réf GP-TX-000111');
  expect(await notices.pollNotices()).toMatchObject({ matched: 1 });
  expect((await sub()).status).toBe('active');
  await checkout();
  mail('n2', `Vous avez reçu 11 900 FCFA réf GP-TX-000222 motif ${q.reference}`);
  await notices.pollNotices();
  expect((await sub(other)).status).toBe('active');
});

test('capture d’abord : la notification lève le plafond, et une capture seule ne suffit plus ensuite', async () => {
  receipt();
  const p = await checkout();
  expect((await capture(p)).result).toBe('activated');
  mail('n1', 'Vous avez reçu 11 900 FCFA réf GP-TX-000111');
  await notices.pollNotices();
  const { rows: [row] } = await db.query('SELECT proof_status FROM payments WHERE id = $1', [p.id]);
  expect(row.proof_status).toBe('verified');

  const other = await registerMerchant('Fausse capture');
  receipt({ reference: 'GP-TX-000999' });
  const f = await checkout(other);
  const r = await capture(f, other);
  expect(r.result).toBe('review');
  expect(r.message).toMatch(/GoesPay confirmera/);
  expect((await sub(other)).status).toBe('trialing');
  // La notification d'un autre paiement ne l'active pas ; la sienne, oui.
  mail('n2', 'Vous avez reçu 11 900 FCFA réf GP-TX-000555');
  await notices.pollNotices();
  expect((await sub(other)).status).toBe('trialing');
  mail('n3', 'Vous avez reçu 11 900 FCFA réf GP-TX-000999');
  await notices.pollNotices();
  expect((await sub(other)).status).toBe('active');
});

test('même transaction annoncée deux fois : un seul abonnement', async () => {
  await checkout();
  mail('n1', 'Vous avez reçu 11 900 FCFA réf GP-TX-000111');
  await notices.pollNotices();
  const other = await registerMerchant('Autre');
  await checkout(other);
  mail('n2', 'Rappel : 11 900 FCFA réf GP-TX-000111');
  expect(await notices.pollNotices()).toMatchObject({ unmatched: 1 });
  mail('n3', 'Vous avez reçu 11 900 FCFA');
  expect(await notices.pollNotices()).toMatchObject({ unmatched: 1 });
  expect((await sub(other)).status).toBe('trialing');
});

test.each([
  ['sans signature', { auth: 'mx.google.com; spf=pass smtp.mailfrom=x@goespay.io' }],
  ['signature échouée', { auth: 'mx.google.com; dkim=fail header.i=@goespay.io' }],
  ['signée par un autre domaine', { auth: 'mx.google.com; dkim=pass header.i=@pirate.com' }],
  ['domaine ressemblant', { auth: 'mx.google.com; dkim=pass header.i=@fauxgoespay.io' }],
  ['résultat écrit par un autre serveur', { auth: DKIM.replace('mx.google.com', 'mail.pirate.com') }],
  ['autre expéditeur', { from: '"no-reply@goespay.io" <x@pirate.com>' }],
])('fausse notification (%s) : refusée sans être lue', async (_, over) => {
  await checkout();
  mail('n1', 'Vous avez reçu 11 900 FCFA réf GP-TX-000111', over);
  expect(await notices.pollNotices()).toMatchObject({ unauthenticated: 1 });
  expect(reads).toHaveLength(1);
  expect((await sub()).status).toBe('trialing');
});

test('retrait, autre montant, montant absent de l’e-mail ou panne : rien n’est activé', async () => {
  await checkout();
  mail('n1', 'Retrait de 11 900 FCFA', { read: { type: 'autre' } });
  mail('n2', 'Vous avez reçu 9 900 FCFA réf GP-TX-000333');
  mail('n3', 'Vous avez reçu un paiement', { read: { montant: 11900 } });
  expect(await notices.pollNotices()).toMatchObject({ ignored: 2, unmatched: 1 });
  mail('n4', 'Vous avez reçu 11 900 FCFA réf GP-TX-000444');
  reads.unshift(new Error('panne'));
  expect(await notices.pollNotices()).toMatchObject({ error: 1 });
  expect((await sub()).status).toBe('trialing');
  expect(await notices.pollNotices()).toMatchObject({ matched: 1 }); // relue ensuite
});
