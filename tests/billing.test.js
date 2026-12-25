const fs = require('node:fs');
const path = require('node:path');
const request = require('supertest');
const {
  app, db, resetDb, registerMerchant, mockMeta, fakeClaude, textReply, inboundPayload,
} = require('./helpers');
const config = require('../src/config');
const billing = require('../src/services/billing');
const { processWebhook } = require('../src/services/conversations');
const chariow = require('../src/services/payments/chariow');
const { buildSalesPrompt } = require('../src/services/sales-assistant');
const { runReminders, message } = require('../src/services/reminders');
const { normalizeCongoPhone, detectOperator } = require('../src/services/payments/phone');

const ADMIN = { Authorization: 'Bearer admin_token_de_test_0123456789' };
const DAY = billing.DAY;

let merchant;
let meta;

beforeEach(async () => {
  await resetDb();
  config.PAYMENT_PROVIDER = 'manual';
  meta = mockMeta();
  merchant = await registerMerchant('Wax Shop');
  await request(app).post('/api/v1/whatsapp-numbers').set(merchant.auth)
    .send({ phone_number_id: '111', access_token: 'EAAG_token_de_test_123456' });
  meta.calls.length = 0;
});
afterEach(() => meta.restore());
afterAll(() => db.pool.end());

const getBilling = async (m = merchant) => (await request(app).get('/api/v1/billing').set(m.auth)).body;
const mid = () => merchant.merchant.id;

// Ajoute n conversations facturées à une date donnée.
async function addUsage(n, at = new Date()) {
  await db.query(
    `INSERT INTO usage_events (merchant_id, created_at) SELECT $1, $2 FROM generate_series(1, $3)`, [mid(), at, n],
  );
}

async function activate(plan = 'starter', months = 1) {
  const res = await request(app).post(`/api/v1/admin/merchants/${mid()}/activate`).set(ADMIN).send({ plan, months });
  expect(res.status).toBe(201);
  return res.body;
}

describe('essai gratuit', () => {
  test('un nouveau compte démarre en essai avec les deux formules proposées', async () => {
    const b = await getBilling();
    expect(b.subscription).toMatchObject({ status: 'trialing', plan: null, alert: null });
    expect(b.subscription.usage).toMatchObject({ used: 0, included: config.TRIAL_CONVERSATIONS });
    const ends = new Date(b.subscription.trial_ends_at) - Date.now();
    expect(Math.round(ends / DAY)).toBe(config.TRIAL_DAYS);
    expect(b.plans.map((p) => [p.id, p.price, p.conversations])).toEqual([
      ['starter', 11900, 100], ['business', 34900, 300],
    ]);
    expect(b.plans[0].overage_price).toBe(50);
  });

  test("une conversation n'est comptée qu'une fois par 24 h", async () => {
    fakeClaude(textReply('a'), textReply('b'), textReply('c'));
    await processWebhook(inboundPayload({ text: 'Bonjour' }));
    await processWebhook(inboundPayload({ text: 'Encore moi' }));
    await processWebhook(inboundPayload({ from: '242060000002', text: 'Autre client' }));
    expect(meta.sent()).toHaveLength(3);
    expect((await getBilling()).subscription.usage.used).toBe(2);
  });

  test("essai terminé : l'agent se tait, le message reste visible", async () => {
    await db.query("UPDATE subscriptions SET trial_ends_at = now() - interval '1 minute'");
    const reqs = fakeClaude();
    await processWebhook(inboundPayload());
    expect(reqs).toHaveLength(0);
    expect(meta.sent()).toHaveLength(0);
    const convs = (await request(app).get('/api/v1/conversations').set(merchant.auth)).body;
    expect(convs).toHaveLength(1);
    expect((await getBilling()).subscription).toMatchObject({ status: 'trial_ended', alert: 'trial_ended' });
  });

  test("quota d'essai atteint : pas de nouvelle conversation, mais celle en cours continue", async () => {
    fakeClaude(textReply('a'), textReply('b'), textReply('c'));
    await processWebhook(inboundPayload({ from: '242060000001' }));
    await addUsage(config.TRIAL_CONVERSATIONS - 1);
    await processWebhook(inboundPayload({ from: '242060000002' }));
    expect(meta.sent()).toHaveLength(1);
    await processWebhook(inboundPayload({ from: '242060000001', text: 'Et la livraison ?' }));
    expect(meta.sent()).toHaveLength(2);
    expect((await getBilling()).subscription.alert).toBe('trial_quota_reached');
  });

  test("l'essai ne peut pas être prolongé depuis l'admin", async () => {
    const before = (await getBilling()).subscription.trial_ends_at;
    const res = await request(app).post(`/api/v1/admin/merchants/${mid()}/trial`).set(ADMIN).send({ days: 7 });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect((await getBilling()).subscription.trial_ends_at).toBe(before);
  });
});

describe('rappels 24 h avant la fin', () => {
  let mails;
  beforeEach(() => {
    meta.restore();
    Object.assign(config, { RESEND_API_KEY: 're_test', MAIL_FROM: 'Whazia <rappels@whazia.test>' });
    mails = [];
    const spy = jest.spyOn(global, 'fetch').mockImplementation(async (url, opts) => {
      mails.push({ url: String(url), body: JSON.parse(opts.body), headers: opts.headers });
      return new Response('{"id":"m1"}', { status: 200 });
    });
    meta = { restore: () => spy.mockRestore() };
  });
  afterEach(() => { Object.assign(config, { RESEND_API_KEY: undefined, MAIL_FROM: undefined }); });

  test("l'essai dure 3 jours, jamais plus", () => {
    expect(config.TRIAL_DAYS).toBe(3);
    process.env.TRIAL_DAYS = '14';
    jest.isolateModules(() => { expect(require('../src/config').TRIAL_DAYS).toBe(3); });
    delete process.env.TRIAL_DAYS;
  });

  test("un essai enregistré trop long s'affiche à 3 jours au plus", async () => {
    await db.query("UPDATE subscriptions SET trial_ends_at = created_at + interval '7 days'");
    const ends = new Date((await getBilling()).subscription.trial_ends_at) - Date.now();
    expect(Math.ceil(ends / DAY)).toBe(3);
  });

  test("fin d'essai : un seul email, envoyé moins de 24 h avant, et bandeau rouge", async () => {
    expect((await runReminders()).due).toBe(0); // essai de 3 jours : trop tôt
    await db.query("UPDATE subscriptions SET trial_ends_at = now() + interval '20 hours'");
    expect(await runReminders()).toEqual({ due: 1, sent: 1 });
    expect(await runReminders()).toEqual({ due: 1, sent: 0 }); // pas de doublon
    expect(mails).toHaveLength(1);
    expect(mails[0].url).toBe('https://api.resend.com/emails');
    expect(mails[0].headers.Authorization).toBe('Bearer re_test');
    expect(mails[0].body).toMatchObject({ to: [merchant.merchant.email], subject: 'Votre essai Whazia se termine demain' });
    expect(mails[0].body.text).toContain('Wax Shop');
    expect((await getBilling()).subscription.alert).toBe('trial_ending');
  });

  test("fin d'abonnement payé : rappel la veille, puis un nouveau rappel à l'échéance suivante", async () => {
    await activate('business');
    await db.query("UPDATE subscriptions SET paid_until = now() + interval '10 hours'");
    expect((await runReminders()).sent).toBe(1);
    expect(mails[0].body.subject).toBe('Votre abonnement Whazia arrive à échéance demain');
    expect(mails[0].body.text).toContain('Business');
    expect((await getBilling()).subscription.alert).toBe('renew_tomorrow');
    // Renouvelé puis de nouveau proche de l'échéance : nouveau rappel.
    await db.query("UPDATE subscriptions SET paid_until = now() + interval '12 hours'");
    expect((await runReminders()).sent).toBe(1);
  });

  test("échec d'envoi : réessayé au passage suivant", async () => {
    await db.query("UPDATE subscriptions SET trial_ends_at = now() + interval '5 hours'");
    global.fetch.mockImplementationOnce(async () => new Response('down', { status: 500 }));
    expect((await runReminders()).sent).toBe(0);
    expect((await runReminders()).sent).toBe(1);
  });

  test('sans clé Resend : rien envoyé, le bandeau prévient', async () => {
    Object.assign(config, { RESEND_API_KEY: undefined });
    await db.query("UPDATE subscriptions SET trial_ends_at = now() + interval '5 hours'");
    await runReminders();
    expect(mails).toHaveLength(0);
    const { rows } = await db.query('SELECT channel FROM billing_reminders');
    expect(rows[0].channel).toBe('dashboard');
  });
});

describe('paiement manuel et activation par l’admin', () => {
  test('demande de paiement, confirmation par l’admin, abonnement actif', async () => {
    const checkout = await request(app).post('/api/v1/billing/checkout').set(merchant.auth).send({ plan: 'business', months: 3 });
    expect(checkout.status).toBe(201);
    expect(checkout.body).toMatchObject({ status: 'pending', provider: 'manual', amount: 104700, plan: 'business' });
    expect(checkout.body.reference).toMatch(/^WZ-[A-Z0-9]{6}$/);
    expect(checkout.body.instructions).toContain(checkout.body.reference);

    const b = await getBilling();
    expect(b.pending_payment.instructions).toContain('104');

    const pending = await request(app).get('/api/v1/admin/payments?status=pending').set(ADMIN);
    expect(pending.body).toHaveLength(1);
    expect(pending.body[0]).toMatchObject({ merchant_name: 'Wax Shop', amount: 104700 });

    const ok = await request(app).post(`/api/v1/admin/payments/${checkout.body.id}/confirm`).set(ADMIN).send({ provider_ref: 'MP2612' });
    expect(ok.body.status).toBe('completed');
    // Une deuxième confirmation ne prolonge pas deux fois.
    await request(app).post(`/api/v1/admin/payments/${checkout.body.id}/confirm`).set(ADMIN).send({});

    const s = (await getBilling()).subscription;
    expect(s).toMatchObject({ status: 'active', plan: { id: 'business', conversations: 300 } });
    expect(Math.round((new Date(s.paid_until) - Date.now()) / DAY)).toBe(90);
  });

  test('un nouveau paiement annule le précédent en attente', async () => {
    const a = await request(app).post('/api/v1/billing/checkout').set(merchant.auth).send({ plan: 'starter' });
    await request(app).post('/api/v1/billing/checkout').set(merchant.auth).send({ plan: 'business' });
    const history = (await request(app).get('/api/v1/billing/payments').set(merchant.auth)).body;
    expect(history.map((p) => p.status)).toEqual(['pending', 'canceled']);
    expect(history[1].id).toBe(a.body.id);
  });

  test("refus d'un paiement par l'admin", async () => {
    const c = await request(app).post('/api/v1/billing/checkout').set(merchant.auth).send({ plan: 'starter' });
    const r = await request(app).post(`/api/v1/admin/payments/${c.body.id}/reject`).set(ADMIN).send({ reason: 'Non reçu' });
    expect(r.body).toMatchObject({ status: 'failed', failure_reason: 'Non reçu' });
    expect((await getBilling()).subscription.status).toBe('trialing');
  });

  test('routes admin protégées par ADMIN_TOKEN', async () => {
    expect((await request(app).get('/api/v1/admin/merchants')).status).toBe(401);
    expect((await request(app).get('/api/v1/admin/merchants').set({ Authorization: 'Bearer faux' })).status).toBe(401);
    expect((await request(app).get('/api/v1/admin/merchants').set(merchant.auth)).status).toBe(401);
    const list = await request(app).get('/api/v1/admin/merchants').set(ADMIN);
    expect(list.body[0]).toMatchObject({ name: 'Wax Shop', status: 'trialing' });
    expect((await request(app).get('/admin')).text).toContain('Administration');
  });

  test("un marchand ne voit pas les paiements d'un autre", async () => {
    const c = await request(app).post('/api/v1/billing/checkout').set(merchant.auth).send({ plan: 'starter' });
    const other = await registerMerchant('Autre');
    expect((await request(app).get(`/api/v1/billing/payments/${c.body.id}`).set(other.auth)).status).toBe(404);
    expect((await request(app).get('/api/v1/billing/payments').set(other.auth)).body).toHaveLength(0);
  });

  test('formule inconnue refusée', async () => {
    const res = await request(app).post('/api/v1/billing/checkout').set(merchant.auth).send({ plan: 'gold' });
    expect(res.status).toBe(400);
  });
});

describe('quotas et dépassement', () => {
  test("au-delà du quota l'agent continue et le dépassement est compté", async () => {
    await activate('starter');
    await addUsage(100);
    fakeClaude(textReply('ok'));
    await processWebhook(inboundPayload());
    expect(meta.sent()).toHaveLength(1);
    const s = (await getBilling()).subscription;
    expect(s.usage).toMatchObject({ used: 101, included: 100, overage: 1 });
    expect(s.alert).toBe('over_quota');
  });

  test('le dépassement du cycle terminé est ajouté au renouvellement, une seule fois', async () => {
    await activate('starter');
    await addUsage(110, new Date(Date.now() + 1000));
    const later = new Date(Date.now() + 31 * DAY);
    const state = await billing.getState(mid(), later);
    expect(state.usage.used).toBe(0);
    expect(state.overage_due).toEqual({ units: 10, amount: 500 });

    const p = await billing.createPayment({ merchantId: mid(), planId: 'starter', now: later });
    expect(p).toMatchObject({ amount: 12400, overage_units: 10, overage_amount: 500, plan_amount: 11900 });
    await billing.completePayment(p.id, { now: later });
    expect((await billing.getState(mid(), later)).overage_due.units).toBe(0);
  });

  test('renouvellement anticipé : la durée s’ajoute à la date de fin', async () => {
    const first = await activate('starter');
    await activate('starter');
    const s = (await getBilling()).subscription;
    expect(new Date(s.paid_until) - new Date(first.subscription.paid_until)).toBe(30 * DAY);
  });

  test("échu : sursis de quelques jours, puis l'agent s'arrête", async () => {
    await activate('starter');
    await db.query("UPDATE subscriptions SET paid_until = now() - interval '1 day'");
    fakeClaude(textReply('ok'), textReply('ok'));
    await processWebhook(inboundPayload({ from: '242060000001' }));
    expect(meta.sent()).toHaveLength(1);
    expect((await getBilling()).subscription.status).toBe('past_due');

    await db.query('UPDATE subscriptions SET paid_until = now() - make_interval(days => $1 + 1)', [config.GRACE_DAYS]);
    await processWebhook(inboundPayload({ from: '242060000002' }));
    expect(meta.sent()).toHaveLength(1);
    expect((await getBilling()).subscription).toMatchObject({ status: 'expired', alert: 'expired' });

    // Réactivation : nouveau cycle à partir d'aujourd'hui.
    await activate('business');
    const s = (await getBilling()).subscription;
    expect(s).toMatchObject({ status: 'active', plan: { id: 'business' } });
    expect(Math.round((new Date(s.paid_until) - Date.now()) / DAY)).toBe(30);
  });
});

describe('anciennes formules', () => {
  const migration = fs.readFileSync(path.join(__dirname, '../src/db/migrations/012_two_plans.sql'), 'utf8');

  test("un abonné garde son quota jusqu'à l'échéance, puis choisit une formule en vente", async () => {
    await activate('business');
    const pending = await request(app).post('/api/v1/billing/checkout').set(merchant.auth).send({ plan: 'business' });
    await db.query(migration);
    const b = await getBilling();
    expect(b.subscription).toMatchObject({ plan: { id: 'business_2026', name: 'Business' }, usage: { included: 3000 } });
    expect(b.plans.map((p) => p.id)).toEqual(['starter', 'business']);

    // Paiement lancé avant le changement : l'ancienne formule est honorée.
    await request(app).post(`/api/v1/admin/payments/${pending.body.id}/confirm`).set(ADMIN).send({});
    expect((await getBilling()).subscription.plan.conversations).toBe(3000);

    expect((await request(app).post('/api/v1/billing/checkout').set(merchant.auth).send({ plan: 'business_2026' })).status).toBe(400);
    // Les 800 conversations de l'ancien forfait ne deviennent pas un dépassement du nouveau.
    await addUsage(800, new Date(Date.now() - 1000));
    await activate('business');
    expect((await getBilling()).subscription.usage).toMatchObject({ used: 0, included: 300, overage: 0 });
    expect((await billing.getState(mid(), new Date(Date.now() + 31 * DAY))).overage_due.units).toBe(0);
  });

  test("rappel d'échéance : propose les formules en vente", () => {
    const row = { name: 'Wax Shop', due_at: new Date(), plan: 'pro' };
    const { text } = message('subscription_end', row);
    expect(text).toMatch(/formule Pro arrive.*n'est plus proposée.*Starter \(11\s900 FCFA par mois\) ou Business \(34\s900 FCFA/s);
  });
});

describe('liens de paiement GoesPay', () => {
  beforeEach(() => { config.PAYMENT_PROVIDER = 'goespay'; });

  test('chaque formule renvoie vers son lien ; confirmation par l’admin', async () => {
    const b = await getBilling();
    expect(b).toMatchObject({ payment_provider: 'goespay', fixed_amount: true });
    expect(b.plans.find((p) => p.id === 'starter').payment_url).toBe('https://goespay.io/pay/JCU597K2');

    const c = await request(app).post('/api/v1/billing/checkout').set(merchant.auth).send({ plan: 'starter', months: 6 });
    expect(c.body).toMatchObject({
      status: 'pending', provider: 'goespay', amount: 11900, months: 1, payment_url: 'https://goespay.io/pay/JCU597K2',
    });
    expect(c.body.instructions).toContain(c.body.reference);
    expect((await getBilling()).pending_payment.payment_url).toBe('https://goespay.io/pay/JCU597K2');

    await request(app).post(`/api/v1/admin/payments/${c.body.id}/confirm`).set(ADMIN).send({});
    expect((await getBilling()).subscription).toMatchObject({ status: 'active', plan: { id: 'starter', conversations: 100 } });
  });

  test('montant fixe : le dépassement reste dû et n’est pas marqué comme réglé', async () => {
    await activate('starter');
    await addUsage(110, new Date(Date.now() + 1000));
    const later = new Date(Date.now() + 31 * DAY);
    const p = await billing.createPayment({ merchantId: mid(), planId: 'starter', now: later });
    expect(p).toMatchObject({ amount: 11900, overage_units: 0 });
    await billing.completePayment(p.id, { now: later });
    expect((await billing.getState(mid(), later)).overage_due.units).toBe(10);
  });
});

describe('Chariow (activation automatique)', () => {
  const crypto = require('node:crypto');
  let calls;
  let sale;
  let products;
  const product = (id, name, value, extra = {}) => ({
    id, name, type: 'license', status: 'published', has_variant_pricing: false,
    pricing: { type: 'one_time', current_price: { value, currency: 'XAF' } }, ...extra,
  });
  const pulse = (body, secret = 'whsec_test') => request(app).post('/api/v1/payments/callback/chariow')
    .set('Content-Type', 'application/json')
    .set('x-chariow-signature', `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`)
    .send(body);

  beforeEach(() => {
    meta.restore();
    Object.assign(config, {
      PAYMENT_PROVIDER: 'chariow', CHARIOW_API_KEY: 'sk_test', CHARIOW_PULSE_SECRET: 'whsec_test',
      CHARIOW_PRODUCT_STARTER: undefined, CHARIOW_PRODUCT_BUSINESS: undefined,
    });
    chariow.resetLinks();
    products = [product('prd_starter', 'Whazia Starter', 11900), product('prd_biz', 'Whazia BUSINESS', 34900)];
    calls = [];
    sale = { id: 'sal_1', status: 'awaiting_payment', product: { id: 'prd_biz' } };
    const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
    const spy = jest.spyOn(global, 'fetch').mockImplementation(async (url, opts = {}) => {
      const body = opts.body ? JSON.parse(opts.body) : null;
      calls.push({ url: String(url), method: opts.method, body, headers: opts.headers });
      if (opts.method === 'POST') {
        return json({ data: { step: 'payment', purchase: { id: 'sal_1' }, payment: { checkout_url: 'https://pay.chariow.com/c/abc' } } });
      }
      if (String(url).includes('/products')) return json({ data: products, pagination: { next_cursor: null } });
      return json({ data: sale });
    });
    meta = { restore: () => spy.mockRestore() };
  });

  test('paiement confirmé par un Pulse signé : abonnement activé sans intervention', async () => {
    const b = await getBilling();
    expect(b).toMatchObject({ payment_provider: 'chariow', fixed_amount: true, needs_phone: true });
    expect((await request(app).post('/api/v1/billing/checkout').set(merchant.auth).send({ plan: 'business' })).status).toBe(400);

    const c = await request(app).post('/api/v1/billing/checkout').set(merchant.auth).send({ plan: 'business', phone: '06 123 45 67' });
    expect(c.body).toMatchObject({
      status: 'pending', provider: 'chariow', amount: 34900, provider_ref: 'sal_1', payment_url: 'https://pay.chariow.com/c/abc',
    });
    const checkout = calls.find((x) => x.method === 'POST');
    expect(checkout.url).toBe('https://api.chariow.com/v1/checkout');
    expect(checkout.headers.Authorization).toBe('Bearer sk_test');
    expect(checkout.body).toMatchObject({
      product_id: 'prd_biz', first_name: 'Wax', last_name: 'Shop', phone: { number: '061234567', country_code: 'CG' },
      custom_metadata: { whazia_payment_id: c.body.id, whazia_reference: c.body.reference },
    });

    const event = JSON.stringify({ event: 'successful.sale', sale: { id: 'sal_1', custom_metadata: { whazia_payment_id: c.body.id } } });
    // Signature fausse : refusé.
    expect((await pulse(event, 'autre_secret')).status).toBe(401);
    // Signature valide mais la vente n'est pas payée selon l'API : rien n'est activé.
    expect((await pulse(event)).status).toBe(200);
    expect((await getBilling()).subscription.status).toBe('trialing');

    sale.status = 'completed';
    expect((await pulse(event)).status).toBe(200);
    expect(calls.at(-1).url).toBe('https://api.chariow.com/v1/sales/sal_1');
    expect((await getBilling()).subscription).toMatchObject({ status: 'active', plan: { id: 'business', conversations: 300 } });
    // Renvoi du même Pulse : pas de double prolongation.
    await pulse(event);
    const s = (await getBilling()).subscription;
    expect(Math.round((new Date(s.paid_until) - Date.now()) / DAY)).toBe(30);
  });

  test('vente abandonnée puis payée : activée au Pulse suivant', async () => {
    const c = await request(app).post('/api/v1/billing/checkout').set(merchant.auth).send({ plan: 'business', phone: '06 123 45 67' });
    sale.status = 'abandoned';
    expect((await request(app).get(`/api/v1/billing/payments/${c.body.id}`).set(merchant.auth)).body.status).toBe('failed');
    sale.status = 'completed';
    await pulse(JSON.stringify({ event: 'successful.sale', sale: { id: 'sal_1', custom_metadata: { whazia_payment_id: c.body.id } } }));
    expect((await getBilling()).subscription.status).toBe('active');
  });

  test('produit Chariow différent de la formule : refusé', async () => {
    const c = await request(app).post('/api/v1/billing/checkout').set(merchant.auth).send({ plan: 'starter', phone: '06 123 45 67' });
    sale.status = 'completed';
    await pulse(JSON.stringify({ event: 'successful.sale', sale: { id: 'sal_1', custom_metadata: { whazia_payment_id: c.body.id } } }));
    expect((await getBilling()).subscription.status).toBe('trialing');
  });

  test.each([
    ['produit absent', () => []],
    ['ancien prix, même désigné par la variable', () => { config.CHARIOW_PRODUCT_BUSINESS = 'prd_biz'; return [product('prd_biz', 'Business', 119000)]; }],
    ['brouillon', () => [product('prd_biz', 'Business', 34900, { status: 'draft' })]],
    ['pas une licence', () => [product('prd_biz', 'Business', 34900, { type: 'downloadable' })]],
    ['nom sans la formule', () => [product('prd_x', 'Coaching', 34900)]],
  ])('formule sans produit Chariow valable (%s) : repli sur GoesPay', async (_, list) => {
    products = list();
    const c = await request(app).post('/api/v1/billing/checkout').set(merchant.auth).send({ plan: 'business', phone: '06 123 45 67' });
    expect(c.body).toMatchObject({ provider: 'goespay', status: 'pending', payment_url: 'https://goespay.io/pay/HZNXU5JB' });
    expect(calls.some((x) => x.method === 'POST')).toBe(false);
  });

  test('clé sans droit de lecture des produits : repli sur GoesPay', async () => {
    global.fetch.mockImplementationOnce(async () => new Response('{}', { status: 403 }));
    const c = await request(app).post('/api/v1/billing/checkout').set(merchant.auth).send({ plan: 'starter', phone: '06 123 45 67' });
    expect(c.body).toMatchObject({ provider: 'goespay', payment_url: 'https://goespay.io/pay/JCU597K2' });
  });

  test('Pulse jamais reçu : la relecture périodique active la vente, même annulée côté Whazia', async () => {
    await request(app).post('/api/v1/billing/checkout').set(merchant.auth).send({ plan: 'business', phone: '06 123 45 67' });
    await billing.syncPayments('chariow');
    expect((await getBilling()).subscription.status).toBe('trialing');
    await db.query("UPDATE payments SET status = 'canceled'");
    sale.status = 'completed';
    await billing.syncPayments('chariow');
    await billing.syncPayments('chariow');
    const s = (await getBilling()).subscription;
    expect(s).toMatchObject({ status: 'active', plan: { id: 'business' } });
    expect(Math.round((new Date(s.paid_until) - Date.now()) / DAY)).toBe(30);
  });

  test("Julie n'annonce l'activation automatique que si toutes les formules sont reliées", async () => {
    products = products.slice(0, 1);
    await chariow.refreshLinks({ force: true });
    expect(buildSalesPrompt()).toContain('Ne promets pas une activation sans capture');
    products = [product('prd_starter', 'Starter', 11900), product('prd_biz', 'Business', 34900)];
    await chariow.refreshLinks({ force: true });
    expect(buildSalesPrompt()).toContain("s'active automatiquement");
  });

  test('refus de Chariow à la création : la vraie raison est affichée', async () => {
    await chariow.refreshLinks();
    global.fetch.mockImplementationOnce(async () => new Response(JSON.stringify({
      message: 'The given data was invalid.', errors: { product_id: ['The product is not published.'] },
    }), { status: 422 }));
    const c = await request(app).post('/api/v1/billing/checkout').set(merchant.auth).send({ plan: 'business', phone: '06 123 45 67' });
    expect(c.body.status).toBe('failed');
    expect(c.body.failure_reason).toBe('Paiement refusé par Chariow : The given data was invalid. : The product is not published.');

    global.fetch.mockImplementationOnce(async () => new Response('{}', { status: 401 }));
    const d = await request(app).post('/api/v1/billing/checkout').set(merchant.auth).send({ plan: 'business', phone: '06 123 45 67' });
    expect(d.body.failure_reason).toBe('Paiement refusé par Chariow : clé API Chariow refusée');
  });

  test("API Chariow indisponible pendant le Pulse : 500 pour qu'il soit renvoyé", async () => {
    const c = await request(app).post('/api/v1/billing/checkout').set(merchant.auth).send({ plan: 'business', phone: '06 123 45 67' });
    global.fetch.mockImplementationOnce(async () => new Response('{}', { status: 503 }));
    const r = await pulse(JSON.stringify({ event: 'successful.sale', sale: { id: 'sal_1', custom_metadata: { whazia_payment_id: c.body.id } } }));
    expect(r.status).toBe(500);
  });
});

describe('pawaPay (Mobile Money)', () => {
  let calls;
  let depositStatus;
  beforeEach(() => {
    meta.restore();
    config.PAYMENT_PROVIDER = 'pawapay';
    config.PAWAPAY_API_TOKEN = 'pawapay_test_token';
    calls = [];
    depositStatus = 'PROCESSING';
    const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
    const spy = jest.spyOn(global, 'fetch').mockImplementation(async (url, opts = {}) => {
      const body = opts.body ? JSON.parse(opts.body) : null;
      calls.push({ url: String(url), method: opts.method, body, headers: opts.headers });
      if (opts.method === 'POST') return json({ depositId: body.depositId, status: 'ACCEPTED', created: new Date().toISOString() });
      const id = String(url).split('/').pop();
      return json({ status: 'FOUND', data: { depositId: id, status: depositStatus, providerTransactionId: 'MTN123' } });
    });
    meta = { restore: () => spy.mockRestore() };
  });

  test('paiement MTN : demande envoyée au téléphone, callback vérifié, abonnement actif', async () => {
    const c = await request(app).post('/api/v1/billing/checkout').set(merchant.auth)
      .send({ plan: 'starter', phone: '06 123 45 67' });
    expect(c.status).toBe(201);
    expect(c.body).toMatchObject({ status: 'pending', provider: 'pawapay', operator: 'mtn', phone: '242061234567' });
    const deposit = calls[0];
    expect(deposit.url).toBe('https://api.sandbox.pawapay.io/v2/deposits');
    expect(deposit.headers.Authorization).toBe('Bearer pawapay_test_token');
    expect(deposit.body).toMatchObject({
      depositId: c.body.id, amount: '11900', currency: 'XAF',
      payer: { type: 'MMO', accountDetails: { phoneNumber: '242061234567', provider: 'MTN_MOMO_COG' } },
    });

    // Tant que pawaPay n'a pas confirmé, rien n'est activé (même si le callback ment).
    await request(app).post('/api/v1/payments/callback/pawapay').send({ depositId: c.body.id, status: 'COMPLETED' });
    expect((await getBilling()).subscription.status).toBe('trialing');

    depositStatus = 'COMPLETED';
    await request(app).post('/api/v1/payments/callback/pawapay').send({ depositId: c.body.id, status: 'COMPLETED' });
    await new Promise((r) => { setTimeout(r, 100); });
    expect(calls.at(-1).url).toBe(`https://api.sandbox.pawapay.io/v2/deposits/${c.body.id}`);
    expect((await getBilling()).subscription).toMatchObject({ status: 'active', plan: { id: 'starter' } });
  });

  test('paiement Airtel refusé : statut échoué visible par le marchand', async () => {
    const c = await request(app).post('/api/v1/billing/checkout').set(merchant.auth)
      .send({ plan: 'business', phone: '+242 05 062 1003' });
    expect(c.body.operator).toBe('airtel');
    expect(calls[0].body.payer.accountDetails.provider).toBe('AIRTEL_COG');
    depositStatus = 'FAILED';
    const p = await request(app).get(`/api/v1/billing/payments/${c.body.id}`).set(merchant.auth);
    expect(p.body.status).toBe('failed');
  });

  test('numéro obligatoire et valide', async () => {
    expect((await request(app).post('/api/v1/billing/checkout').set(merchant.auth).send({ plan: 'business' })).status).toBe(400);
    expect((await request(app).post('/api/v1/billing/checkout').set(merchant.auth).send({ plan: 'business', phone: '123' })).status).toBe(400);
  });
});

describe('OpenPay (MTN et Airtel Congo)', () => {
  let calls;
  let tx;
  let outage;
  beforeEach(() => {
    meta.restore();
    Object.assign(config, { PAYMENT_PROVIDER: 'openpay', OPENPAY_API_KEY: 'op_test' });
    calls = [];
    outage = 0;
    const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
    const spy = jest.spyOn(global, 'fetch').mockImplementation(async (url, opts = {}) => {
      const body = opts.body ? JSON.parse(opts.body) : null;
      calls.push({ url: String(url), method: opts.method, body, headers: opts.headers });
      if (opts.method === 'POST') {
        tx = { reference: 'PTXN26042237B99A5D9', amount: String(body.amount), currency: 'XAF', type: 'payment', status: 'pending', metadata: body.metadata };
        if (outage) { outage -= 1; return json({ error: 'panne' }, 500); }
      }
      return json(tx);
    });
    meta = { restore: () => spy.mockRestore() };
  });
  const callback = async (body) => {
    await request(app).post('/api/v1/payments/callback/openpay').send(body).expect(200);
    await new Promise((r) => { setTimeout(r, 100); });
  };
  const pay = (phone = '06 123 45 67') => request(app).post('/api/v1/billing/checkout').set(merchant.auth).send({ plan: 'starter', phone });

  test('paiement MTN : le rappel ne suffit pas, le statut relu active l’abonnement', async () => {
    const c = await pay();
    expect(c.body).toMatchObject({ status: 'pending', provider: 'openpay', operator: 'mtn' });
    expect((await getBilling()).needs_operator).toBe(true);
    expect(calls[0].url).toBe('https://api.openpay-cg.com/v1/transaction/payment');
    expect(calls[0].headers).toMatchObject({ 'XO-API-KEY': 'op_test', 'Idempotency-Key': c.body.id });
    expect(calls[0].body).toMatchObject({ amount: 11900, payment_phone_number: '242061234567', provider: 'MTN' });
    await callback({ ...tx, status: 'success' });
    expect((await getBilling()).subscription.status).toBe('trialing');
    tx.status = 'success';
    await callback(tx);
    expect((await getBilling()).subscription).toMatchObject({ status: 'active', plan: { id: 'starter' } });
  });

  test('transaction d’un autre paiement ou d’un autre montant : rien n’est activé', async () => {
    await pay('05 062 10 03');
    expect(calls[0].body.provider).toBe('AIRTEL');
    const good = { ...tx, status: 'success' };
    tx = { ...good, amount: '100' };
    await callback(good);
    tx = { ...good, metadata: { whazia_payment_id: 'autre' } };
    await callback(good);
    expect((await getBilling()).subscription.status).toBe('trialing');
  });

  test('panne à la création : même clé, une seule demande ; rappel perdu : relu chaque minute', async () => {
    outage = 1;
    const c = await pay();
    expect(c.body.status).toBe('pending');
    expect(calls[1].headers['Idempotency-Key']).toBe(calls[0].headers['Idempotency-Key']);
    tx.status = 'success';
    await billing.syncPayments('openpay');
    expect((await getBilling()).subscription.status).toBe('active');
  });

  test('refus de l’opérateur : statut échoué', async () => {
    const c = await pay();
    tx.status = 'failed';
    const p = await request(app).get(`/api/v1/billing/payments/${c.body.id}`).set(merchant.auth);
    expect(p.body.status).toBe('failed');
  });
});

test('numéros Mobile Money du Congo-Brazzaville', () => {
  expect(normalizeCongoPhone('06 123 45 67')).toBe('242061234567');
  expect(normalizeCongoPhone('+242 05 062 1003')).toBe('242050621003');
  expect(normalizeCongoPhone('00242 04 444 44 44')).toBe('242044444444');
  expect(normalizeCongoPhone('243 81 000 0001')).toBeNull();
  expect(detectOperator('242061234567')).toBe('mtn');
  expect(detectOperator('242050621003')).toBe('airtel');
  expect(detectOperator('242044444444')).toBe('airtel');
});
