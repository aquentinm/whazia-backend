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

describe('connexion par code SMS (numéro hébergé sur le WABA de Whazia)', () => {
  const config = require('../src/config');
  afterEach(() => { delete config.HOST_WABA_ID; delete config.HOST_ACCESS_TOKEN; delete config.SALES_WHATSAPP_NUMBERS; });

  test('numéro, code SMS, validation : numéro actif', async () => {
    config.HOST_WABA_ID = '700';
    config.HOST_ACCESS_TOKEN = 'EAAG_token_whazia_permanent';
    const a = await registerMerchant('Wax Shop');
    let meta = mockMeta();
    const start = await request(app).post('/api/v1/whatsapp-numbers/hosted').set(a.auth).send({ cc: '242', number: '061234567' });
    meta.restore();
    expect(start.status).toBe(201);
    expect(start.body).toMatchObject({ phone_number_id: '901', display_phone_number: '+242 061234567', connected_via: 'hosted', registered: false, warning: null });
    const add = meta.calls.find((c) => c.url.endsWith('/700/phone_numbers'));
    expect(add.body).toEqual({ cc: '242', phone_number: '061234567', verified_name: 'Wax Shop' });
    expect(meta.calls.find((c) => c.url.endsWith('/901/request_code')).body).toEqual({ code_method: 'SMS', language: 'fr' });

    meta = mockMeta({ verifyFails: true });
    const bad = await request(app).post(`/api/v1/whatsapp-numbers/${start.body.id}/hosted/verify`).set(a.auth).send({ code: '000000' });
    meta.restore();
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/incorrect/);

    meta = mockMeta();
    const ok = await request(app).post(`/api/v1/whatsapp-numbers/${start.body.id}/hosted/verify`).set(a.auth).send({ code: '123456' });
    meta.restore();
    expect(ok.body).toMatchObject({ registered: true, webhook_subscribed: true });
    expect(meta.calls.find((c) => c.url.endsWith('/901/verify_code')).body).toEqual({ code: '123456' });
    expect(meta.calls.find((c) => c.url.endsWith('/901/register')).body.pin).toMatch(/^\d{6}$/);

    meta = mockMeta();
    const resend = await request(app).post(`/api/v1/whatsapp-numbers/${start.body.id}/hosted/resend`).set(a.auth).send({ method: 'VOICE' });
    meta.restore();
    expect(resend.status).toBe(200);
    expect(meta.calls[0].body.code_method).toBe('VOICE');

    const b = await registerMerchant('B');
    meta = mockMeta();
    const steal = await request(app).post('/api/v1/whatsapp-numbers/hosted').set(b.auth).send({ cc: '242', number: '061234567' });
    meta.restore();
    expect(steal.status).toBe(409);
  });

  test("sans variables : WABA et token du numéro de Whazia ; nouvel essai sur un numéro déjà ajouté", async () => {
    const whazia = await registerMerchant('Whazia');
    let meta = mockMeta({ wabas: { 222: ['111'] } });
    await request(app).post('/api/v1/whatsapp-numbers').set(whazia.auth)
      .send({ phone_number_id: '111', waba_id: '222', access_token: 'EAAG_token_whazia_123456' });
    meta.restore();
    config.SALES_WHATSAPP_NUMBERS = '111';

    const a = await registerMerchant('Boutique');
    // le numéro existe déjà dans le WABA : on le retrouve par son numéro affiché
    const spy = jest.spyOn(global, 'fetch').mockImplementation(async (url, opts = {}) => {
      const u = String(url);
      const json = (d, st = 200) => new Response(JSON.stringify(d), { status: st, headers: { 'Content-Type': 'application/json' } });
      if (opts.method === 'POST' && u.endsWith('/222/phone_numbers')) return json({ error: { message: 'already added' } }, 400);
      if (u.includes('/222/phone_numbers')) return json({ data: [{ id: '902', display_phone_number: '+242 06 999 9999' }] });
      return json({ success: true });
    });
    const res = await request(app).post('/api/v1/whatsapp-numbers/hosted').set(a.auth).send({ cc: '242', number: '069999999' });
    const auth = spy.mock.calls.map(([, o]) => o?.headers?.Authorization).filter(Boolean);
    spy.mockRestore();
    expect(res.status).toBe(201);
    // l'ID du WABA de Whazia n'est jamais renvoyé au marchand, mais il est enregistré
    expect(res.body).toMatchObject({ phone_number_id: '902', waba_id: null });
    expect((await db.query("SELECT waba_id FROM whatsapp_numbers WHERE phone_number_id = '902'")).rows[0].waba_id).toBe('222');
    expect(auth.every((h) => h === 'Bearer EAAG_token_whazia_123456')).toBe(true);
  });

  test('connexion désactivée sans compte hôte', async () => {
    const a = await registerMerchant();
    const res = await request(app).post('/api/v1/whatsapp-numbers/hosted').set(a.auth).send({ cc: '242', number: '061234567' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/pas encore activée/);
  });
});


describe('token du numéro de Whazia', () => {
  const config = require('../src/config');
  afterEach(() => { delete config.HOST_WABA_ID; delete config.HOST_ACCESS_TOKEN; });

  test("un numéro saisi à la main sur le WABA hôte garde son propre token (le waba_id ne suffit pas)", async () => {
    const { getNumberWithToken } = require('../src/services/conversations');
    const a = await registerMerchant('Boutique');
    const meta = mockMeta({ wabas: { 222: ['111'] } });
    const n = await request(app).post('/api/v1/whatsapp-numbers').set(a.auth)
      .send({ phone_number_id: '111', waba_id: '222', access_token: 'EAAG_token_du_marchand_123' });
    meta.restore();
    config.HOST_WABA_ID = '222';
    config.HOST_ACCESS_TOKEN = 'EAAG_token_permanent';
    expect((await getNumberWithToken(n.body.id)).token).toBe('EAAG_token_du_marchand_123');
  });
});

test('le numéro de Whazia (SALES_WHATSAPP_NUMBERS) connecté avec son jeton répond avec ce jeton, pas HOST_ACCESS_TOKEN', async () => {
  const config = require('../src/config');
  const { getNumberWithToken } = require('../src/services/conversations');
  const a = await registerMerchant('Whazia');
  const meta = mockMeta({ wabas: { 333: ['111'] } });
  const n = await request(app).post('/api/v1/whatsapp-numbers').set(a.auth)
    .send({ phone_number_id: '111', waba_id: '333', access_token: 'EAAG_token_permanent_du_numero' });
  meta.restore();
  Object.assign(config, { HOST_WABA_ID: '222', HOST_ACCESS_TOKEN: 'EAAG_token_hote_refuse', SALES_WHATSAPP_NUMBERS: '111' });
  const token = (await getNumberWithToken(n.body.id)).token;
  delete config.HOST_WABA_ID; delete config.HOST_ACCESS_TOKEN; delete config.SALES_WHATSAPP_NUMBERS;
  expect(token).toBe('EAAG_token_permanent_du_numero');
});

describe('admin : connecter un numéro existant', () => {
  const ADMIN = { Authorization: 'Bearer admin_token_de_test_0123456789' };

  test('relie le numéro au marchand désigné par e-mail, token vérifié et chiffré', async () => {
    const { getNumberWithToken } = require('../src/services/conversations');
    await registerMerchant('BOUTIQUE TEST', 'boutique@test.cd');
    const meta = mockMeta({ wabas: { 333: ['111'] } });
    const res = await request(app).post('/api/v1/admin/whatsapp-numbers').set(ADMIN)
      .send({ email: 'Boutique@test.cd', phone_number_id: '111', waba_id: '333', access_token: 'EAAG_token_permanent_du_numero' });
    meta.restore();
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ phone_number_id: '111', waba_id: '333', webhook_subscribed: true, connected_via: 'manual' });
    expect(res.body.access_token_encrypted).toBeUndefined();
    expect(meta.calls.some((c) => c.url.includes('333/subscribed_apps'))).toBe(true);
    const { rows: [row] } = await db.query("SELECT id, access_token_encrypted FROM whatsapp_numbers WHERE phone_number_id = '111'");
    expect(row.access_token_encrypted).not.toContain('EAAG');
    expect((await getNumberWithToken(row.id)).token).toBe('EAAG_token_permanent_du_numero');
  });

  test('WABA saisi non confirmé par Meta : abonnement tenté quand même, détail des échecs affiché', async () => {
    await registerMerchant('Whazia', 'whazia@test.cd');
    // Le token lit le numéro 111, mais aucun WABA connu de Meta ne le liste.
    const meta = mockMeta({ wabas: { 999: ['555'] }, debugFails: true });
    const ok = await request(app).post('/api/v1/admin/whatsapp-numbers').set(ADMIN)
      .send({ email: 'whazia@test.cd', phone_number_id: '111', waba_id: '444', access_token: 'EAAG_token_permanent_du_numero' });
    meta.restore();
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ waba_id: '444', webhook_subscribed: true, warning: null });
    expect(meta.calls.some((c) => c.method === 'POST' && c.url.includes('444/subscribed_apps'))).toBe(true);

    const meta2 = mockMeta({ wabas: { 999: ['555'] }, debugFails: true, subscribeFails: true });
    const ko = await request(app).post('/api/v1/admin/whatsapp-numbers').set(ADMIN)
      .send({ email: 'whazia@test.cd', phone_number_id: '111', waba_id: '444', access_token: 'EAAG_token_permanent_du_numero' });
    meta2.restore();
    expect(ko.status).toBe(201);
    expect(ko.body.webhook_subscribed).toBe(false);
    expect(ko.body.warning).toMatch(/introuvable/);
    expect(ko.body.failures.some((f) => f.startsWith('ÉCHEC 444/subscribed_apps (saisi)'))).toBe(true);
  });

  test('sans WABA : trouvé tout seul via l\'ID du portefeuille business', async () => {
    await registerMerchant('Whazia', 'whazia@test.cd');
    const meta = mockMeta({ wabas: { 777: ['111'] }, debugFails: true, businesses: { 1693: ['777'] } });
    const res = await request(app).post('/api/v1/admin/whatsapp-numbers').set(ADMIN)
      .send({ email: 'whazia@test.cd', phone_number_id: '111', business_id: '1693', access_token: 'EAAG_token_permanent_du_numero' });
    meta.restore();
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ waba_id: '777', webhook_subscribed: true, warning: null });
  });

  test('côté marchand, un WABA saisi non confirmé n\'est jamais abonné ni enregistré', async () => {
    const a = await registerMerchant('M');
    const meta = mockMeta({ wabas: { 999: ['555'] }, debugFails: true });
    const res = await request(app).post('/api/v1/whatsapp-numbers').set(a.auth)
      .send({ phone_number_id: '111', waba_id: '444', access_token: 'EAAG_token_permanent_du_numero' });
    meta.restore();
    expect(res.body.waba_id).toBeNull();
    expect(res.body.failures).toBeUndefined();
    expect(meta.calls.some((c) => c.url.includes('444/subscribed_apps'))).toBe(false);
  });

  test('refuse sans jeton admin, e-mail inconnu, ou numéro déjà pris par un autre marchand', async () => {
    const body = { email: 'x@test.cd', phone_number_id: '111', waba_id: '333', access_token: 'EAAG_token_permanent_du_numero' };
    expect((await request(app).post('/api/v1/admin/whatsapp-numbers').send(body)).status).toBe(401);
    expect((await request(app).post('/api/v1/admin/whatsapp-numbers').set(ADMIN).send(body)).status).toBe(400);

    const a = await registerMerchant('A', 'a@test.cd');
    await registerMerchant('B', 'b@test.cd');
    const meta = mockMeta({ wabas: { 333: ['111'] } });
    await request(app).post('/api/v1/whatsapp-numbers').set(a.auth).send({ phone_number_id: '111', waba_id: '333', access_token: body.access_token });
    const taken = await request(app).post('/api/v1/admin/whatsapp-numbers').set(ADMIN).send({ ...body, email: 'b@test.cd' });
    meta.restore();
    expect(taken.status).toBe(409);
  });
});
