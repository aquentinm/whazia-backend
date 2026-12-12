const request = require('supertest');
const { app, db, resetDb, registerMerchant, mockMeta } = require('./helpers');

beforeEach(resetDb);
afterAll(() => db.pool.end());

describe('auth', () => {
  test('inscription, connexion, profil', async () => {
    const { auth } = await registerMerchant('Ma Boutique', 'a@test.cd');
    const login = await request(app).post('/api/v1/auth/login').send({ email: 'A@test.cd', password: 'motdepasse123' });
    expect(login.status).toBe(200);
    const me = await request(app).get('/api/v1/auth/me').set(auth);
    expect(me.body).toMatchObject({ name: 'Ma Boutique', email: 'a@test.cd' });
    expect(me.body.password_hash).toBeUndefined();
  });

  test('email en double et mauvais mot de passe', async () => {
    await registerMerchant('A', 'dup@test.cd');
    const dup = await request(app).post('/api/v1/auth/register').send({ name: 'B', email: 'dup@test.cd', password: 'motdepasse123' });
    expect(dup.status).toBe(409);
    const bad = await request(app).post('/api/v1/auth/login').send({ email: 'dup@test.cd', password: 'nope' });
    expect(bad.status).toBe(401);
  });

  test('route protégée sans token', async () => {
    expect((await request(app).get('/api/v1/products')).status).toBe(401);
  });
});

describe('isolation multi-tenant', () => {
  test("un marchand ne voit ni ne modifie les données d'un autre", async () => {
    const a = await registerMerchant('A');
    const b = await registerMerchant('B');
    const p = await request(app).post('/api/v1/products').set(a.auth).send({ name: 'Robe wax', price: 25000, currency: 'xaf' });
    expect(p.status).toBe(201);
    expect(p.body.currency).toBe('XAF');

    expect((await request(app).get('/api/v1/products').set(b.auth)).body).toHaveLength(0);
    expect((await request(app).patch(`/api/v1/products/${p.body.id}`).set(b.auth).send({ price: 1 })).status).toBe(404);
    expect((await request(app).delete(`/api/v1/products/${p.body.id}`).set(b.auth)).status).toBe(404);
    expect((await request(app).get('/api/v1/products').set(a.auth)).body[0].price).toBe('25000.00');
  });

  test('champs inconnus refusés', async () => {
    const a = await registerMerchant();
    const res = await request(app).post('/api/v1/products').set(a.auth).send({ name: 'X', merchant_id: 'hack' });
    expect(res.status).toBe(400);
  });
});

describe('agent et base de connaissances', () => {
  test("configuration de l'agent et FAQ", async () => {
    const a = await registerMerchant();
    const agent = await request(app).patch('/api/v1/agent').set(a.auth)
      .send({ name: 'Awa', escalation_keywords: ['avocat'] });
    expect(agent.body).toMatchObject({ name: 'Awa', escalation_keywords: ['avocat'], enabled: true });
    const kb = await request(app).post('/api/v1/knowledge').set(a.auth)
      .send({ title: 'Livraison', content: 'Kinshasa en 24 h, 3 000 CDF.' });
    expect(kb.status).toBe(201);
    expect((await request(app).get('/api/v1/knowledge').set(a.auth)).body).toHaveLength(1);
  });
});

describe('numéros WhatsApp', () => {
  test('connexion avec vérification Meta et token chiffré', async () => {
    const meta = mockMeta();
    const a = await registerMerchant();
    const res = await request(app).post('/api/v1/whatsapp-numbers').set(a.auth)
      .send({ phone_number_id: '111', waba_id: '222', access_token: 'EAAG_token_de_test_123456' });
    meta.restore();
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ phone_number_id: '111', display_phone_number: '+243 900 000 000' });
    expect(res.body.access_token_encrypted).toBeUndefined();
    expect(meta.calls.some((c) => c.url.endsWith('/222/subscribed_apps'))).toBe(true);
    const { rows } = await db.query('SELECT access_token_encrypted FROM whatsapp_numbers');
    expect(rows[0].access_token_encrypted).not.toContain('EAAG');

    const b = await registerMerchant('B');
    const m2 = mockMeta();
    const steal = await request(app).post('/api/v1/whatsapp-numbers').set(b.auth)
      .send({ phone_number_id: '111', access_token: 'EAAG_token_de_test_123456' });
    m2.restore();
    expect(steal.status).toBe(409);
  });

  test('WABA retrouvé automatiquement quand il est absent ou faux', async () => {
    const a = await registerMerchant();
    const meta = mockMeta({ wabas: { 333: ['999'], 444: ['111'] } });
    const res = await request(app).post('/api/v1/whatsapp-numbers').set(a.auth)
      .send({ phone_number_id: '111', waba_id: '123456', access_token: 'EAAG_token_de_test_123456' });
    meta.restore();
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ waba_id: '444', webhook_subscribed: true, warning: null });
    expect(meta.calls.some((c) => c.url.endsWith('/444/subscribed_apps'))).toBe(true);
  });

  test("échec d'abonnement : numéro enregistré avec un avertissement", async () => {
    const a = await registerMerchant();
    const meta = mockMeta({ subscribeFails: true });
    const res = await request(app).post('/api/v1/whatsapp-numbers').set(a.auth)
      .send({ phone_number_id: '111', access_token: 'EAAG_token_de_test_123456' });
    meta.restore();
    expect(res.status).toBe(201);
    expect(res.body.webhook_subscribed).toBe(false);
    expect(res.body.warning).toMatch(/Invalid parameter/);
  });

  test('debug_token refusé : WABA retrouvé via le portefeuille business', async () => {
    const a = await registerMerchant();
    const meta = mockMeta({ debugFails: true, wabas: { 555: ['111'] }, businesses: { 777: ['555'] } });
    const res = await request(app).post('/api/v1/whatsapp-numbers').set(a.auth)
      .send({ phone_number_id: '111', access_token: 'EAAG_token_de_test_123456' });
    meta.restore();
    expect(res.body).toMatchObject({ waba_id: '555', webhook_subscribed: true, warning: null });
  });

  test('réessai avec ID de portefeuille et diagnostic', async () => {
    const a = await registerMerchant();
    let meta = mockMeta({ debugFails: true, wabas: { 555: ['111'] } });
    const created = await request(app).post('/api/v1/whatsapp-numbers').set(a.auth)
      .send({ phone_number_id: '111', access_token: 'EAAG_token_de_test_123456' });
    meta.restore();
    expect(created.body.webhook_subscribed).toBe(false);

    meta = mockMeta({ debugFails: true, wabas: { 555: ['111'] } });
    const diag = await request(app).get(`/api/v1/whatsapp-numbers/${created.body.id}/diagnose`).set(a.auth);
    meta.restore();
    expect(diag.body.waba_found).toBeNull();
    expect(diag.body.trace[0]).toMatchObject({ ok: false, code: 100 });
    expect(JSON.stringify(diag.body)).not.toContain('EAAG');

    meta = mockMeta({ debugFails: true, wabas: { 555: ['111'] }, businesses: { 888: ['555'] } });
    const retry = await request(app).post(`/api/v1/whatsapp-numbers/${created.body.id}/retry`).set(a.auth)
      .send({ business_id: '999' });
    meta.restore();
    expect(retry.body).toMatchObject({ waba_id: '555', webhook_subscribed: true, warning: null });
  });

  test('WABA introuvable : numéro enregistré avec un avertissement', async () => {
    const a = await registerMerchant();
    const meta = mockMeta({ wabas: {} });
    const res = await request(app).post('/api/v1/whatsapp-numbers').set(a.auth)
      .send({ phone_number_id: '111', access_token: 'EAAG_token_de_test_123456' });
    meta.restore();
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ waba_id: null, webhook_subscribed: false });
    expect(res.body.warning).toMatch(/introuvable/);
  });
});

describe('connexion WhatsApp en un clic (Embedded Signup)', () => {
  const config = require('../src/config');
  beforeAll(() => { config.META_APP_ID = '2266489434290846'; config.META_ES_CONFIG_ID = '987654321'; });
  afterAll(() => { delete config.META_APP_ID; delete config.META_ES_CONFIG_ID; });

  test('réglages du bouton', async () => {
    const a = await registerMerchant();
    const res = await request(app).get('/api/v1/whatsapp-numbers/signup-config').set(a.auth);
    expect(res.body).toMatchObject({ enabled: true, app_id: '2266489434290846', config_id: '987654321' });
  });

  test('code échangé, WABA abonné, numéro enregistré avec un PIN', async () => {
    const a = await registerMerchant();
    const meta = mockMeta();
    const res = await request(app).post('/api/v1/whatsapp-numbers/embedded-signup').set(a.auth)
      .send({ code: 'AQBcode_de_test', phone_number_id: '111', waba_id: '222', business_id: '333', event: 'FINISH' });
    meta.restore();
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      phone_number_id: '111', waba_id: '222', webhook_subscribed: true, registered: true, connected_via: 'embedded_signup', warning: null,
    });
    const exchange = meta.calls.find((c) => c.url.includes('/oauth/access_token'));
    expect(exchange.url).toContain('client_id=2266489434290846');
    expect(exchange.url).toContain('code=AQBcode_de_test');
    const reg = meta.calls.find((c) => c.url.endsWith('/111/register'));
    expect(reg.body).toMatchObject({ messaging_product: 'whatsapp' });
    expect(reg.body.pin).toMatch(/^\d{6}$/);
    expect(meta.calls.some((c) => c.url.endsWith('/222/subscribed_apps'))).toBe(true);
    const { rows: [n] } = await db.query('SELECT access_token_encrypted, pin_encrypted FROM whatsapp_numbers');
    expect(n.access_token_encrypted).not.toContain('EAAG');
    expect(n.pin_encrypted).not.toContain(reg.body.pin);
  });

  test("WABA et numéro retrouvés si la fenêtre Meta ne les a pas transmis", async () => {
    const a = await registerMerchant();
    const meta = mockMeta({ wabas: { 444: ['555'] } });
    const res = await request(app).post('/api/v1/whatsapp-numbers/embedded-signup').set(a.auth).send({ code: 'AQBcode_de_test' });
    meta.restore();
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ phone_number_id: '555', waba_id: '444' });
  });

  test("numéro de l'application WhatsApp Business : pas d'enregistrement", async () => {
    const a = await registerMerchant();
    const meta = mockMeta();
    const res = await request(app).post('/api/v1/whatsapp-numbers/embedded-signup').set(a.auth)
      .send({ code: 'AQBcode_de_test', phone_number_id: '111', waba_id: '222', event: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING' });
    meta.restore();
    expect(res.body).toMatchObject({ connected_via: 'coexistence', registered: true, warning: null });
    expect(meta.calls.some((c) => c.url.endsWith('/register'))).toBe(false);
  });

  test("activation échouée puis réussie avec « Réessayer »", async () => {
    const a = await registerMerchant();
    let meta = mockMeta({ registerFails: true });
    const res = await request(app).post('/api/v1/whatsapp-numbers/embedded-signup').set(a.auth)
      .send({ code: 'AQBcode_de_test', phone_number_id: '111', waba_id: '222' });
    meta.restore();
    expect(res.body).toMatchObject({ registered: false, webhook_subscribed: true });
    expect(res.body.warning).toMatch(/activation/);

    meta = mockMeta();
    const retry = await request(app).post(`/api/v1/whatsapp-numbers/${res.body.id}/retry`).set(a.auth).send({});
    meta.restore();
    expect(retry.body).toMatchObject({ registered: true, warning: null });
    expect(meta.calls.some((c) => c.url.endsWith('/111/register'))).toBe(true);
  });

  test('code expiré refusé, aucun numéro enregistré', async () => {
    const a = await registerMerchant();
    const meta = mockMeta({ codeFails: true });
    const res = await request(app).post('/api/v1/whatsapp-numbers/embedded-signup').set(a.auth).send({ code: 'AQBcode_de_test' });
    meta.restore();
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/expired/);
    expect((await db.query('SELECT 1 FROM whatsapp_numbers')).rowCount).toBe(0);
  });

  test('désactivé sans configuration', async () => {
    const a = await registerMerchant();
    const saved = config.META_ES_CONFIG_ID;
    delete config.META_ES_CONFIG_ID;
    const cfg = await request(app).get('/api/v1/whatsapp-numbers/signup-config').set(a.auth);
    const res = await request(app).post('/api/v1/whatsapp-numbers/embedded-signup').set(a.auth).send({ code: 'AQBcode_de_test' });
    config.META_ES_CONFIG_ID = saved;
    expect(cfg.body.enabled).toBe(false);
    expect(res.status).toBe(400);
  });
});
