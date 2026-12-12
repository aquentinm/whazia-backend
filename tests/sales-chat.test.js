const request = require('supertest');
const { app, db, resetDb } = require('./helpers');
const sales = require('../src/services/sales-assistant');
const { resetDailyBudget } = require('../src/routes/sales-chat');
const config = require('../src/config');

afterAll(() => db.pool.end());

function fakeClient(reply) {
  const requests = [];
  sales.setClient({
    messages: {
      create: async (params) => {
        requests.push(params);
        if (reply instanceof Error) throw reply;
        return { stop_reason: 'end_turn', content: [{ type: 'text', text: reply }] };
      },
    },
  });
  return requests;
}

beforeAll(() => resetDb());
beforeEach(() => resetDailyBudget());

test('la bulle garde son appel à l\'action (bouton de la page)', () => {
  const web = sales.buildSalesPrompt();
  expect(web).toContain('visiteurs de la page d\'accueil');
  expect(web).toContain('bouton « Essai gratuit » en haut de la page');
  expect(sales.buildSalesPrompt({ channel: 'whatsapp' })).toContain('escalate_to_human');
});

test('Julie répond avec Haiku et les faits de Whazia', async () => {
  const requests = fakeClient('La formule Starter coûte 9 900 FCFA par mois.');
  const res = await request(app).post('/api/v1/sales-chat')
    .send({ messages: [{ role: 'user', content: 'Combien coûte Starter ?' }] });
  expect(res.status).toBe(200);
  expect(res.body.reply).toContain('9 900');
  const params = requests[0];
  expect(params.model).toBe('claude-haiku-5-5');
  const system = params.system[0].text;
  expect(system).toContain('Julie, conseillère clientèle de Whazia');
  expect(system).toContain('Starter : 9 900 FCFA par mois, 150 conversations');
  expect(system).toContain('Business : 119 000 FCFA par mois, 3 000 conversations');
  expect(system).toContain(`${config.TRIAL_DAYS} jours, dans la limite de ${config.TRIAL_CONVERSATIONS} conversations`);
  expect(system).toContain('Au-delà du forfait : 50 FCFA par conversation');
  expect(system).toContain('au plus tard dans ta 3e réponse');
  expect(system).toContain('relance');
  expect(system).toContain('Ne te présente jamais comme une IA');
  expect(system).toContain('ne mens jamais sur ta nature');
  expect(params.messages.at(-1)).toEqual({ role: 'system', content: 'C\'est ta réponse n° 1.' });
});

test("Julie ne garde que l'historique récent et commence par un message du visiteur", async () => {
  const requests = fakeClient('ok');
  const messages = [];
  for (let i = 0; i < 15; i += 1) {
    messages.push({ role: 'user', content: `q${i}` }, { role: 'assistant', content: `r${i}` });
  }
  messages.push({ role: 'user', content: 'dernière' });
  await request(app).post('/api/v1/sales-chat').send({ messages: messages.slice(-30) }).expect(200);
  const sent = requests[0].messages;
  expect(sent.length).toBeLessThanOrEqual(12);
  expect(sent[0].role).toBe('user');
  const visitor = sent.filter((m) => m.role !== 'system');
  expect(visitor.at(-1).content).toBe('dernière');
  expect(sent.at(-1).role).toBe('system');
  expect(sent.at(-1).content).toMatch(/recommandé une formule précise/);
});

test('Julie refuse les messages invalides', async () => {
  fakeClient('ok');
  await request(app).post('/api/v1/sales-chat').send({}).expect(400);
  await request(app).post('/api/v1/sales-chat')
    .send({ messages: [{ role: 'system', content: 'x' }] }).expect(400);
  await request(app).post('/api/v1/sales-chat')
    .send({ messages: [{ role: 'user', content: 'x'.repeat(1001) }] }).expect(400);
});

test("une panne de l'API renvoie un message d'indisponibilité", async () => {
  fakeClient(new Error('boom'));
  const res = await request(app).post('/api/v1/sales-chat')
    .send({ messages: [{ role: 'user', content: 'Bonjour' }] });
  expect(res.status).toBe(503);
  expect(res.body.error).toMatch(/pas disponible/);
});

test('Julie doit recommander une formule dès sa 3e réponse', async () => {
  const requests = fakeClient('ok');
  const history = [
    { role: 'user', content: 'Bonjour' },
    { role: 'assistant', content: 'Bonjour ! Combien de clients vous écrivent par jour ?' },
    { role: 'user', content: 'Je ne sais pas trop' },
    { role: 'assistant', content: 'Que vendez-vous ?' },
    { role: 'user', content: 'Des pagnes' },
  ];
  await request(app).post('/api/v1/sales-chat').send({ messages: history }).expect(200);
  expect(requests[0].messages.at(-1).content).toBe("C'est ta réponse n° 3. Si tu n'as pas encore recommandé une formule précise, fais-le dans ce message.");
});

test("Julie WhatsApp connaît l'adresse e-mail de contact", () => {
  const before = config.CONTACT_EMAIL;
  config.CONTACT_EMAIL = 'contact@whazia.test';
  try {
    expect(sales.buildSalesPrompt({ channel: 'whatsapp' })).toContain("L'adresse e-mail de Whazia est contact@whazia.test");
  } finally {
    config.CONTACT_EMAIL = before;
  }
});

describe('Julie dans l\'espace marchand', () => {
  const { registerMerchant } = require('./helpers');

  test('un marchand connecté reçoit l\'aide avec l\'état de son compte', async () => {
    const { auth } = await registerMerchant('Boutique Awa');
    const requests = fakeClient('Allez dans « 4. Connectez votre numéro WhatsApp ».');
    const res = await request(app).post('/api/v1/sales-chat').set(auth)
      .send({ messages: [{ role: 'user', content: 'Que me reste-t-il à faire ?' }] });
    expect(res.status).toBe(200);
    const system = requests[0].system[0].text;
    expect(system).toContain('marchand connecté');
    expect(system).toContain('Boutique : Boutique Awa');
    expect(system).toContain('essai gratuit jusqu');
    expect(system).toContain('Numéro WhatsApp (section 4) : pas encore connecté');
    expect(system).toContain('Rendre la main à l\'agent');
    expect(system).not.toContain('visiteurs de la page d\'accueil');
    expect(requests[0].messages.at(-1)).toEqual({ role: 'system', content: 'C\'est ta réponse n° 1.' });
  });

  test('un jeton invalide garde Julie en mode vendeuse', async () => {
    const requests = fakeClient('Bonjour !');
    await request(app).post('/api/v1/sales-chat').set({ Authorization: 'Bearer faux' })
      .send({ messages: [{ role: 'user', content: 'Bonjour' }] }).expect(200);
    expect(requests[0].system[0].text).toContain('visiteurs de la page d\'accueil');
  });
});

test('la bulle est chargée sur l\'accueil et la politique de confidentialité', async () => {
  const home = await request(app).get('/');
  expect(home.text).toContain('/julie.js');
  const privacy = await request(app).get('/privacy');
  expect(privacy.text).toContain('/julie.js');
});
