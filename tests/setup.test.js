const request = require('supertest');
const { app, db, resetDb, registerMerchant } = require('./helpers');
const setup = require('../src/services/setup-assistant');

afterAll(() => db.pool.end());
beforeAll(resetDb);

// Faux client Anthropic : messages.create pour Julie, beta.messages.create pour Julien.
function fakeClient({ julie = [], julien = [] } = {}) {
  const calls = { julie: [], julien: [] };
  const next = (list) => {
    const r = list.shift();
    if (r instanceof Error) throw r;
    return r;
  };
  setup.setClient({
    messages: { create: async (p) => { calls.julie.push(p); return next(julie); } },
    beta: { messages: { create: async (p) => { calls.julien.push(p); return next(julien); } } },
  });
  return calls;
}

const text = (t) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: t }] });

const DOSSIER = {
  activite: 'Pagnes et robes en wax, marché Total, Brazzaville',
  produits_et_prix: 'Pagne 6 yards 15 000 FCFA ; robe sur mesure à partir de 25 000',
  livraison: 'Brazzaville 24 h, 1 000 FCFA',
  paiement: 'MTN MoMo ou espèces à la livraison',
  boutique: 'Lundi-samedi 8 h-18 h',
  consignes: 'Jamais de remise',
  transfert: 'Commandes sur mesure',
  prenom_agent: 'Grâce',
  ton: 'chaleureux',
  clients_par_jour: '10',
  formule_recommandee: 'essentiel',
};

const JULIEN_OUTPUT = {
  agent: {
    name: 'Grâce',
    tone: 'chaleureux et professionnel',
    instructions: 'Tu conseilles les clientes de la boutique de pagnes. Ne propose jamais de remise.',
    escalation_keywords: ['conseiller', 'sur mesure', 'réclamation'],
    handoff_message: 'Je vous mets en relation avec la boutique.',
  },
  knowledge: [{ title: 'Livraison', content: 'Brazzaville en 24 h, 1 000 FCFA.' }],
  products: [
    { name: 'Pagne 6 yards', description: '', price: 15000, currency: 'fcf', in_stock: true },
    { name: 'Robe sur mesure', description: 'À partir de 25 000 FCFA selon le modèle.', price: null, currency: 'XAF', in_stock: true },
  ],
  a_completer: ['Adresse exacte de la boutique'],
};

test("l'entretien est réservé aux marchands connectés", async () => {
  await request(app).post('/api/v1/setup/chat').send({ messages: [{ role: 'user', content: 'Bonjour' }] }).expect(401);
  await request(app).post('/api/v1/setup/apply').send({}).expect(401);
});

test('Julie mène l\'entretien avec le prompt de configuration', async () => {
  const { auth } = await registerMerchant('Wax Mama');
  const calls = fakeClient({ julie: [text('Très bien ! Quels sont vos produits principaux, avec leurs prix ?')] });
  const res = await request(app).post('/api/v1/setup/chat').set(auth)
    .send({ messages: [{ role: 'user', content: 'Des pagnes à Brazzaville' }] });
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ reply: 'Très bien ! Quels sont vos produits principaux, avec leurs prix ?' });
  const p = calls.julie[0];
  expect(p.model).toBe('claude-haiku-5-5');
  expect(p.tools[0].name).toBe('transmettre_a_julien');
  expect(p.tool_choice).toEqual({ type: 'auto' });
  const system = p.system[0].text;
  expect(system).toContain('« Wax Mama »');
  expect(system).toContain('secteur indiqué à l\'inscription : Mode');
  expect(system).toContain(setup.WELCOME);
  expect(system).toContain('Essentiel : 19 900 FCFA par mois, 400 conversations');
  expect(system).toContain('6 à 13 clients par jour → Essentiel');
  expect(p.messages.at(-1)).toEqual({ role: 'system', content: "C'est ta réponse n° 1." });
});

test('Julie transmet le dossier et la formule conseillée', async () => {
  const { auth } = await registerMerchant();
  fakeClient({
    julie: [{
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: 't1', name: 'transmettre_a_julien', input: { ...DOSSIER, message_au_marchand: 'Merci ! Julien prépare votre agent.' } }],
    }],
  });
  const res = await request(app).post('/api/v1/setup/chat').set(auth)
    .send({ messages: [{ role: 'user', content: 'Oui, transmettez' }] });
  expect(res.status).toBe(200);
  expect(res.body.reply).toBe('Merci ! Julien prépare votre agent.');
  expect(res.body.dossier).toEqual(DOSSIER);
  expect(res.body.plan).toEqual({ id: 'essentiel', name: 'Essentiel', price: 19900, conversations: 400 });
});

test('Julien rédige un brouillon structuré à relire', async () => {
  const { auth } = await registerMerchant('Wax Mama');
  const calls = fakeClient({ julien: [text(JSON.stringify(JULIEN_OUTPUT))] });
  const res = await request(app).post('/api/v1/setup/draft').set(auth)
    .send({ dossier: DOSSIER, messages: [{ role: 'user', content: 'Je vends des pagnes' }, { role: 'assistant', content: 'Vos prix ?' }] });
  expect(res.status).toBe(200);
  expect(res.body.todo).toEqual(['Adresse exacte de la boutique']);
  expect(res.body.draft.agent.name).toBe('Grâce');
  expect(res.body.draft.products[0]).toEqual({ name: 'Pagne 6 yards', description: '', price: 15000, currency: 'XAF', in_stock: true });
  expect(res.body.draft.products[1].price).toBeNull();
  expect(res.body.draft).not.toHaveProperty('a_completer');

  const p = calls.julien[0];
  expect(p.model).toBe('claude-opus-5-5');
  expect(p.fallbacks).toBe('default');
  expect(p.output_config.format.type).toBe('json_schema');
  const input = p.messages[0].content;
  expect(input).toContain('« Wax Mama »');
  expect(input).toContain('- Produits et prix : Pagne 6 yards 15 000 FCFA');
  expect(input).toContain('Commerçant : Je vends des pagnes');
  expect(input).toContain('Julie : Vos prix ?');
});

test("une panne de Julien renvoie un message clair", async () => {
  const { auth } = await registerMerchant();
  fakeClient({ julien: [text('pas du json')] });
  const res = await request(app).post('/api/v1/setup/draft').set(auth).send({ dossier: DOSSIER });
  expect(res.status).toBe(503);
  expect(res.body.error).toMatch(/Julien/);
});

test('le brouillon validé remplit l\'agent, la boutique et les produits sans doublon', async () => {
  const { auth } = await registerMerchant();
  // Saisie manuelle existante : elle doit rester.
  await request(app).post('/api/v1/products').set(auth).send({ name: 'Foulard', price: 3000 }).expect(201);
  await request(app).post('/api/v1/products').set(auth).send({ name: 'pagne 6 yards', price: 12000 }).expect(201);

  const { draft } = setup.normalizeDraft(JULIEN_OUTPUT);
  const res = await request(app).post('/api/v1/setup/apply').set(auth).send({ draft });
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ ok: true, knowledge: 1, products: 2 });

  const agent = (await request(app).get('/api/v1/agent').set(auth)).body;
  expect(agent.name).toBe('Grâce');
  expect(agent.instructions).toContain('Ne propose jamais de remise');
  expect(agent.escalation_keywords).toEqual(['conseiller', 'sur mesure', 'réclamation']);
  expect(agent.enabled).toBe(true);

  // Deuxième validation : mises à jour, pas de doublon.
  draft.knowledge[0].content = 'Brazzaville en 24 h, 1 500 FCFA.';
  await request(app).post('/api/v1/setup/apply').set(auth).send({ draft }).expect(200);

  const kb = (await request(app).get('/api/v1/knowledge').set(auth)).body;
  expect(kb).toHaveLength(1);
  expect(kb[0].content).toBe('Brazzaville en 24 h, 1 500 FCFA.');
  const products = (await request(app).get('/api/v1/products').set(auth)).body;
  expect(products.map((p) => p.name).sort()).toEqual(['Foulard', 'Robe sur mesure', 'pagne 6 yards']);
  expect(Number(products.find((p) => p.name === 'pagne 6 yards').price)).toBe(15000);
  expect(products.find((p) => p.name === 'Robe sur mesure').price).toBeNull();
});

test('un brouillon invalide est refusé', async () => {
  const { auth } = await registerMerchant();
  const { draft } = setup.normalizeDraft(JULIEN_OUTPUT);
  await request(app).post('/api/v1/setup/apply').set(auth).send({ draft: { ...draft, agent: { ...draft.agent, name: '' } } }).expect(400);
  await request(app).post('/api/v1/setup/apply').set(auth)
    .send({ draft: { ...draft, products: [{ ...draft.products[0], currency: 'FRANCS' }] } }).expect(400);
});

test("l'espace marchand propose « Configurer mon agent »", async () => {
  const res = await request(app).get('/');
  expect(res.text).toContain('id="setup-open"');
  expect(res.text).toContain('id="agent-form"');
  expect((await request(app).get('/setup.js')).status).toBe(200);
});
