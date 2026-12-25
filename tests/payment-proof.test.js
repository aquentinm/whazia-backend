const request = require('supertest');
const { app, db, resetDb, registerMerchant } = require('./helpers');
const config = require('../src/config');
const billing = require('../src/services/billing');
const proof = require('../src/services/payment-proof');
const alerts = require('../src/services/alerts');

const ADMIN = { Authorization: 'Bearer admin_token_de_test_0123456789' };
const image = (seed) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(String(seed).padEnd(200, 'x'))]).toString('base64');
const local = (offset = 0) => new Date(Date.now() + offset).toISOString().slice(0, 16);
const good = (over = {}) => ({
  est_un_recu: true, statut: 'reussi', montant: 11900, devise: 'FCFA', date_heure: local(),
  beneficiaire: 'GOESPAY SARL', reference: 'GP-2612-ABC123', anomalies: [], ...over,
});

let requests;
let next;
let sent;
let m;
beforeEach(async () => {
  await resetDb();
  Object.assign(config, { PAYMENT_PROVIDER: 'goespay', RECEIPT_AUTO_ACTIVATE: true, RECEIPT_DAILY_LIMIT: 10 });
  requests = [];
  next = good();
  proof.setClient({ beta: { messages: { create: async (p) => {
    requests.push(p);
    if (next instanceof Error) throw next;
    return next.stop_reason ? next : { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(next) }] };
  } } } });
  sent = jest.spyOn(alerts, 'paymentProof').mockResolvedValue({ sent: true });
  m = await registerMerchant('Wax Shop');
});
afterEach(() => sent.mockRestore());
afterAll(() => db.pool.end());

const checkout = async (who = m, plan = 'starter') => (await request(app).post('/api/v1/billing/checkout').set(who.auth).send({ plan })).body;
const send = (id, who = m, img = image(id)) => request(app).post(`/api/v1/billing/payments/${id}/proof`).set(who.auth).send({ image: img });
const sub = async (who = m) => (await request(app).get('/api/v1/billing').set(who.auth)).body.subscription;

test('reçu cohérent : abonnement activé, équipe alertée, paiement à contrôler', async () => {
  const p = await checkout();
  const r = await send(p.id);
  expect(r.body).toMatchObject({ result: 'activated' });
  expect(requests[0].messages[0].content[0]).toMatchObject({ type: 'image', source: { media_type: 'image/jpeg' } });
  expect(await sub()).toMatchObject({ status: 'active', plan: { id: 'starter' } });
  expect(sent.mock.calls[0][0]).toMatchObject({ activated: true, merchant: { name: 'Wax Shop' } });
  const list = await request(app).get('/api/v1/admin/payments?proof=accepted').set(ADMIN);
  expect(list.body).toHaveLength(1);
  expect(list.body[0]).toMatchObject({ id: p.id, proof_ref: 'GP2612ABC123', has_proof: true });
  expect(list.body[0].proof_image).toBeUndefined();
  const img = await request(app).get(`/api/v1/admin/payments/${p.id}/proof`).set(ADMIN);
  expect(img.body.image).toBe(`data:image/jpeg;base64,${image(p.id)}`);
});

test.each([
  ['mauvais montant', { montant: 1190 }],
  ['montant illisible', { montant: null }],
  ['paiement en attente', { statut: 'en_attente' }],
  ['pas un reçu', { est_un_recu: false }],
  ['autre devise', { devise: 'USD' }],
  ['autre bénéficiaire', { beneficiaire: 'Jean K.' }],
  ['sans référence', { reference: null }],
  ['sans date', { date_heure: null }],
  ['ancien reçu', { date_heure: local(-5 * 3600 * 1000) }],
  ['reçu daté du futur', { date_heure: local(5 * 3600 * 1000) }],
  ['image retouchée', { anomalies: ['chiffres du montant dans une autre police'] }],
])('reçu douteux (%s) : rien n’est activé, l’équipe décide', async (_, over) => {
  next = good(over);
  const p = await checkout();
  expect((await send(p.id)).body.result).toBe('review');
  expect((await sub()).status).toBe('trialing');
  const list = await request(app).get('/api/v1/admin/payments?status=pending').set(ADMIN);
  expect(list.body[0].proof_reasons.length).toBeGreaterThan(0);
  await request(app).post(`/api/v1/admin/payments/${p.id}/confirm`).set(ADMIN).send({});
  expect((await sub()).status).toBe('active');
});

test('lecture impossible, refus du modèle ou fonction coupée : contrôle humain', async () => {
  const p = await checkout();
  next = new Error('panne');
  expect((await send(p.id)).body.result).toBe('review');
  next = { stop_reason: 'refusal', content: [] };
  expect((await send(p.id)).body.result).toBe('review');
  next = good();
  config.RECEIPT_AUTO_ACTIVATE = false;
  expect((await send(p.id)).body.result).toBe('review');
  config.RECEIPT_AUTO_ACTIVATE = true;
  // Une meilleure capture du même paiement reste acceptée.
  expect((await send(p.id)).body.result).toBe('activated');
});

test('un reçu ne sert qu’une fois : même référence ou même image sur un autre compte', async () => {
  const a = await checkout();
  await send(a.id, m, image('A'));
  const other = await registerMerchant('Copieur');
  const b = await checkout(other);
  next = good({ reference: 'gp 2612 abc123' });
  expect((await send(b.id, other, image('B'))).body.result).toBe('review');
  next = good({ reference: 'AUTRE-REF-99' });
  expect((await send(b.id, other, image('A'))).body.result).toBe('review');
  expect((await sub(other)).status).toBe('trialing');
});

test('deux comptes envoient le même reçu en même temps : une seule activation', async () => {
  const other = await registerMerchant('Copieur');
  const [a, b] = [await checkout(), await checkout(other)];
  const r = await Promise.all([send(a.id, m, image('A')), send(b.id, other, image('B'))]);
  expect(r.map((x) => x.body.result).sort()).toEqual(['activated', 'review']);
});

test('contrôle : nouvelles conversations plafonnées, plafond levé une fois l’argent reçu ou après 3 jours', async () => {
  const p = await checkout();
  await send(p.id);
  const id = m.merchant.id;
  await db.query("INSERT INTO usage_events (merchant_id, created_at) SELECT $1, now() + interval '1 second' FROM generate_series(1, 20)", [id]);
  const s = await sub();
  expect(s).toMatchObject({ alert: 'probation_quota', can_start_conversation: false, can_continue_conversation: true });
  expect((await billing.getState(id, new Date(Date.now() + 3.1 * billing.DAY))).can_start_conversation).toBe(true);
  expect((await request(app).post(`/api/v1/admin/payments/${p.id}/proof/verify`).set(ADMIN)).status).toBe(200);
  expect((await sub()).can_start_conversation).toBe(true);
});

test('sans action de l’équipe : abonnement complet après le délai et renouvellement automatique', async () => {
  const p = await checkout();
  await send(p.id);
  const second = await checkout();
  next = good({ reference: 'RENOUVELLEMENT-1' });
  expect((await send(second.id)).body.result).toBe('review'); // encore en période de contrôle
  await db.query("UPDATE payments SET probation_until = now() - interval '1 minute' WHERE id = $1", [p.id]);
  expect((await send(second.id)).body.result).toBe('activated');
});

test('nouveau nom de bénéficiaire : une seule confirmation, puis activation automatique', async () => {
  next = good({ beneficiaire: 'Boutique du Fleuve' });
  const a = await checkout();
  expect((await send(a.id)).body.result).toBe('review');
  const other = await registerMerchant('Deuxième');
  const b = await checkout(other);
  next = good({ beneficiaire: 'BOUTIQUE DU FLEUVE', reference: 'REF-DEUXIEME' });
  expect((await send(b.id, other)).body.result).toBe('review');
  await request(app).post(`/api/v1/admin/payments/${a.id}/confirm`).set(ADMIN).send({});
  expect((await send(b.id, other)).body.result).toBe('activated');
});

test('argent non reçu : retour à l’état d’avant, puis plus d’activation automatique pour ce compte', async () => {
  const first = await checkout();
  await request(app).post(`/api/v1/admin/payments/${first.id}/confirm`).set(ADMIN).send({});
  const before = await sub();
  const p = await checkout(m, 'business');
  next = good({ montant: 34900 });
  expect((await send(p.id)).body.result).toBe('activated');
  expect((await sub()).plan.id).toBe('business');
  expect((await request(app).post(`/api/v1/admin/payments/${p.id}/proof/revoke`).set(ADMIN)).status).toBe(200);
  expect(await sub()).toMatchObject({ status: 'active', plan: { id: 'starter' }, paid_until: before.paid_until });
  expect((await request(app).post(`/api/v1/admin/payments/${p.id}/proof/revoke`).set(ADMIN)).status).toBe(409);
  const again = await checkout();
  next = good({ reference: 'NOUVELLE-REF-1' });
  expect((await send(again.id)).body.result).toBe('review');
});

test('plafond du jour, essais limités, cloisonnement et format', async () => {
  const p = await checkout();
  config.RECEIPT_DAILY_LIMIT = 0;
  for (let i = 0; i < 5; i += 1) expect((await send(p.id)).body.result).toBe('review');
  expect((await send(p.id)).status).toBe(409);
  const other = await registerMerchant('Autre');
  expect((await send(p.id, other)).status).toBe(409);
  expect((await send((await checkout(other)).id, other, Buffer.from('x'.repeat(300)).toString('base64'))).status).toBe(400);
  expect((await send('nimporte', other)).status).toBe(404);
  expect((await request(app).post(`/api/v1/admin/payments/${p.id}/proof/revoke`).set(other.auth)).status).toBe(401);
});
