// Sécurité de la connexion des numéros : appartenance, demandes en attente,
// routage des messages, token de Whazia, limites et isolation entre marchands.
// Base PostgreSQL locale et API Meta simulée uniquement.
const request = require('supertest');
const { app, db, resetDb, registerMerchant, mockMeta, fakeClaude, textReply, inboundPayload } = require('./helpers');
const config = require('../src/config');
const { processWebhook, getNumberWithToken } = require('../src/services/conversations');

beforeEach(resetDb);
afterAll(() => db.pool.end());

const N = '/api/v1/whatsapp-numbers';
const host = () => Object.assign(config, { HOST_WABA_ID: '700', HOST_ACCESS_TOKEN: 'EAAG_token_whazia_permanent' });
afterEach(() => {
  for (const k of ['HOST_WABA_ID', 'HOST_ACCESS_TOKEN', 'META_APP_ID', 'META_ES_CONFIG_ID', 'SALES_WHATSAPP_NUMBERS']) delete config[k];
});

async function startHosted(m, number = '061234567', opts) {
  const meta = mockMeta(opts);
  const res = await request(app).post(`${N}/hosted`).set(m.auth).send({ cc: '242', number });
  meta.restore();
  return res;
}
async function verify(m, id, code = '123456') {
  const meta = mockMeta();
  const res = await request(app).post(`${N}/${id}/hosted/verify`).set(m.auth).send({ code });
  meta.restore();
  return res;
}
const rowsFor = async (phone) => (await db.query(
  'SELECT merchant_id, pin_encrypted IS NOT NULL AS active FROM whatsapp_numbers WHERE phone_number_id = $1 ORDER BY created_at', [phone],
)).rows;

describe('connexion par code SMS : une demande en attente ne réserve pas le numéro', () => {
  test("la demande d'un autre marchand ne bloque pas le propriétaire ; le code SMS tranche", async () => {
    host();
    const squatter = await registerMerchant('Squatteur');
    const owner = await registerMerchant('Propriétaire');
    const s = await startHosted(squatter);
    expect(s.status).toBe(201);

    const o = await startHosted(owner);
    expect(o.status).toBe(201);
    expect(await rowsFor('901')).toHaveLength(2);

    const ok = await verify(owner, o.body.id);
    expect(ok.body).toMatchObject({ registered: true });
    expect(await rowsFor('901')).toEqual([{ merchant_id: owner.merchant.id, active: true }]);

    // la demande du squatteur a disparu ; et un numéro actif bloque bien les autres
    expect((await verify(squatter, s.body.id)).status).toBe(404);
    expect((await startHosted(squatter)).status).toBe(409);
  });

  test('une demande expirée (24 h) est refusée puis nettoyée', async () => {
    host();
    const a = await registerMerchant('A');
    const s = await startHosted(a);
    await db.query("UPDATE whatsapp_numbers SET created_at = now() - interval '25 hours'");
    const v = await verify(a, s.body.id);
    expect(v.status).toBe(410);
    expect(await rowsFor('901')).toHaveLength(0);

    const b = await registerMerchant('B');
    const s2 = await startHosted(b);
    await db.query("UPDATE whatsapp_numbers SET created_at = now() - interval '25 hours'");
    await startHosted(await registerMerchant('C'), '069999999');
    expect((await db.query('SELECT 1 FROM whatsapp_numbers WHERE id = $1', [s2.body.id])).rowCount).toBe(0);
  });

  test("un nouvel essai du même marchand sur son numéro déjà actif ne renvoie pas de code", async () => {
    host();
    const a = await registerMerchant('A');
    const s = await startHosted(a);
    await verify(a, s.body.id);
    const meta = mockMeta();
    const again = await request(app).post(`${N}/hosted`).set(a.auth).send({ cc: '242', number: '061234567' });
    meta.restore();
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ id: s.body.id, registered: true });
    expect(meta.calls.some((c) => c.url.endsWith('/request_code'))).toBe(false);
  });

  test("l'ID du WABA de Whazia n'est jamais renvoyé", async () => {
    host();
    const a = await registerMerchant('A');
    const s = await startHosted(a);
    expect(s.body.waba_id).toBeNull();
    const v = await verify(a, s.body.id);
    expect(v.body.waba_id).toBeNull();
    const list = await request(app).get(N).set(a.auth);
    expect(JSON.stringify(list.body)).not.toContain('"700"');
  });
});

describe('routage des messages entrants', () => {
  test('un numéro hébergé non validé ne reçoit aucun message', async () => {
    host();
    const a = await registerMerchant('A');
    await startHosted(a);
    const requests = fakeClaude(textReply('Bonjour'));
    const meta = mockMeta();
    await processWebhook(inboundPayload({ phoneNumberId: '901', text: 'Ma commande ?' }));
    meta.restore();
    expect(requests).toHaveLength(0);
    expect(meta.sent()).toHaveLength(0);
    expect((await db.query('SELECT 1 FROM conversations')).rowCount).toBe(0);
  });

  test("numéro supprimé puis redemandé par un autre marchand : rien sans le code, tout après", async () => {
    host();
    const owner = await registerMerchant('Propriétaire');
    const s = await startHosted(owner);
    await verify(owner, s.body.id);
    await request(app).delete(`${N}/${s.body.id}`).set(owner.auth);

    const other = await registerMerchant('Autre');
    // Meta renvoie le même phone_number_id (901), toujours actif sur le WABA de Whazia
    const p = await startHosted(other);
    expect(p.status).toBe(201);
    expect(p.body.registered).toBe(false);

    let requests = fakeClaude(textReply('Bonjour'));
    let meta = mockMeta();
    await processWebhook(inboundPayload({ phoneNumberId: '901', text: 'Ma commande 42 ?' }));
    meta.restore();
    expect(requests).toHaveLength(0);
    expect(meta.sent()).toHaveLength(0);
    expect((await db.query('SELECT 1 FROM conversations')).rowCount).toBe(0);

    await verify(other, p.body.id);
    requests = fakeClaude(textReply('Bonjour, ici la boutique'));
    meta = mockMeta();
    await processWebhook(inboundPayload({ phoneNumberId: '901', text: 'Ma commande 42 ?' }));
    meta.restore();
    expect(requests).toHaveLength(1);
    const { rows } = await db.query('SELECT merchant_id FROM conversations');
    expect(rows).toEqual([{ merchant_id: other.merchant.id }]);
  });
});

describe('Embedded Signup : appartenance vérifiée côté serveur', () => {
  beforeEach(() => Object.assign(config, { META_APP_ID: '1', META_ES_CONFIG_ID: '2' }));
  const signup = async (m, body, opts) => {
    const meta = mockMeta(opts);
    const res = await request(app).post(`${N}/embedded-signup`).set(m.auth).send({ code: 'AQBcode_de_test', ...body });
    meta.restore();
    return { res, meta };
  };
  const noRows = async () => expect((await db.query('SELECT 1 FROM whatsapp_numbers')).rowCount).toBe(0);

  test('numéro absent du WABA autorisé : refusé, rien enregistré', async () => {
    const a = await registerMerchant();
    const { res, meta } = await signup(a, { phone_number_id: '999', waba_id: '222' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/n'appartient pas/);
    expect(meta.calls.some((c) => c.url.endsWith('/register') || c.url.endsWith('/subscribed_apps'))).toBe(false);
    await noRows();
  });

  test('WABA non partagé avec le token : refusé, rien enregistré', async () => {
    const a = await registerMerchant();
    const { res } = await signup(a, { phone_number_id: '111', waba_id: '333' });
    expect(res.status).toBe(400);
    await noRows();
  });

  test('WABA de Whazia : refusé', async () => {
    host();
    const a = await registerMerchant();
    const { res } = await signup(a, { phone_number_id: '111', waba_id: '700' }, { wabas: { 222: ['111'], 700: ['111'] } });
    expect(res.status).toBe(400);
    await noRows();
  });

  test('debug_token indisponible : la liste des numéros du WABA suffit comme preuve', async () => {
    const a = await registerMerchant();
    const { res } = await signup(a, { phone_number_id: '111', waba_id: '222' }, { debugFails: true });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ phone_number_id: '111', waba_id: '222' });
  });

  test('le numéro déjà actif chez un autre marchand reste protégé', async () => {
    const a = await registerMerchant('A');
    const b = await registerMerchant('B');
    expect((await signup(a, { phone_number_id: '111', waba_id: '222' })).res.status).toBe(201);
    expect((await signup(b, { phone_number_id: '111', waba_id: '222' })).res.status).toBe(409);
  });
});

describe('token et WABA enregistrés', () => {
  test('saisie manuelle : un WABA introuvable ne garde pas la valeur saisie', async () => {
    const a = await registerMerchant();
    const meta = mockMeta({ wabas: {} });
    const res = await request(app).post(N).set(a.auth)
      .send({ phone_number_id: '111', waba_id: '700', access_token: 'EAAG_token_de_test_123456' });
    meta.restore();
    expect(res.body.waba_id).toBeNull();
    host();
    expect((await getNumberWithToken(res.body.id)).token).toBe('EAAG_token_de_test_123456');
  });

  test('numéro hébergé validé : token de Whazia', async () => {
    host();
    const a = await registerMerchant();
    const s = await startHosted(a);
    await verify(a, s.body.id);
    expect((await getNumberWithToken(s.body.id)).token).toBe('EAAG_token_whazia_permanent');
  });
});

describe('limites et isolation', () => {
  test('renvoi du code : 5 par heure et par numéro', async () => {
    host();
    const a = await registerMerchant();
    const s = await startHosted(a);
    const meta = mockMeta();
    const codes = [];
    for (let i = 0; i < 6; i += 1) {
      codes.push((await request(app).post(`${N}/${s.body.id}/hosted/resend`).set(a.auth).send({})).status);
    }
    meta.restore();
    expect(codes).toEqual([200, 200, 200, 200, 200, 429]);
  });

  test('saisie du code : 10 essais par heure et par numéro', async () => {
    host();
    const a = await registerMerchant();
    const s = await startHosted(a);
    const meta = mockMeta({ verifyFails: true });
    const codes = [];
    for (let i = 0; i < 11; i += 1) {
      codes.push((await request(app).post(`${N}/${s.body.id}/hosted/verify`).set(a.auth).send({ code: '000000' })).status);
    }
    meta.restore();
    expect(codes.slice(0, 10).every((c) => c === 400)).toBe(true);
    expect(codes[10]).toBe(429);
  });

  test("un marchand ne peut rien faire sur le numéro d'un autre", async () => {
    host();
    const a = await registerMerchant('A');
    const b = await registerMerchant('B');
    const s = await startHosted(a);
    const meta = mockMeta();
    const id = s.body.id;
    const statuses = [
      (await request(app).post(`${N}/${id}/hosted/verify`).set(b.auth).send({ code: '123456' })).status,
      (await request(app).post(`${N}/${id}/hosted/resend`).set(b.auth).send({})).status,
      (await request(app).post(`${N}/${id}/retry`).set(b.auth).send({})).status,
      (await request(app).get(`${N}/${id}/diagnose`).set(b.auth)).status,
      (await request(app).delete(`${N}/${id}`).set(b.auth)).status,
    ];
    meta.restore();
    expect(statuses).toEqual([404, 404, 404, 404, 404]);
    expect(meta.calls).toHaveLength(0);
    expect((await request(app).get(N).set(b.auth)).body).toEqual([]);
  });
});

describe('suppression : le numéro hébergé est coupé chez Meta', () => {
  const deregisterCalls = (meta) => meta.calls.filter((c) => c.url.endsWith('/deregister'));

  test('numéro hébergé validé : désenregistré avec le token de Whazia', async () => {
    host();
    const a = await registerMerchant();
    const s = await startHosted(a);
    await verify(a, s.body.id);
    const meta = mockMeta();
    const res = await request(app).delete(`${N}/${s.body.id}`).set(a.auth);
    meta.restore();
    expect(res.status).toBe(204);
    expect(deregisterCalls(meta)).toHaveLength(1);
    expect(deregisterCalls(meta)[0]).toMatchObject({ method: 'POST', url: expect.stringMatching(/\/901\/deregister$/) });
    expect((await db.query('SELECT 1 FROM whatsapp_numbers')).rowCount).toBe(0);
  });

  test("demande en attente ou numéro saisi à la main : rien n'est coupé chez Meta", async () => {
    host();
    const a = await registerMerchant();
    const s = await startHosted(a);
    let meta = mockMeta();
    expect((await request(app).delete(`${N}/${s.body.id}`).set(a.auth)).status).toBe(204);
    meta.restore();
    expect(deregisterCalls(meta)).toHaveLength(0);

    meta = mockMeta();
    const m = await request(app).post(N).set(a.auth).send({ phone_number_id: '111', access_token: 'EAAG_token_de_test_123456' });
    expect((await request(app).delete(`${N}/${m.body.id}`).set(a.auth)).status).toBe(204);
    meta.restore();
    expect(deregisterCalls(meta)).toHaveLength(0);
  });

  test('refus de Meta : le numéro est quand même supprimé', async () => {
    host();
    const a = await registerMerchant();
    const s = await startHosted(a);
    await verify(a, s.body.id);
    const spy = jest.spyOn(global, 'fetch').mockImplementation(async () => new Response(
      JSON.stringify({ error: { message: 'Unsupported post request', code: 100 } }), { status: 400, headers: { 'Content-Type': 'application/json' } },
    ));
    const res = await request(app).delete(`${N}/${s.body.id}`).set(a.auth);
    const called = spy.mock.calls.some(([u]) => String(u).endsWith('/901/deregister'));
    spy.mockRestore();
    expect(res.status).toBe(204);
    expect(called).toBe(true);
    expect((await db.query('SELECT 1 FROM whatsapp_numbers')).rowCount).toBe(0);
  });
});
