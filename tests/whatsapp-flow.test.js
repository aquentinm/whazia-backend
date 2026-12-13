const request = require('supertest');
const {
  app, db, resetDb, registerMerchant, mockMeta, fakeClaude, textReply, inboundPayload, sign,
} = require('./helpers');
const { processWebhook, matchKeyword } = require('../src/services/conversations');
const { buildMessages } = require('../src/services/agent');
const { linkToButton } = require('../src/services/whatsapp');

let merchant;
let meta;

beforeEach(async () => {
  await resetDb();
  meta = mockMeta();
  merchant = await registerMerchant('Wax Shop');
  await request(app).post('/api/v1/whatsapp-numbers').set(merchant.auth)
    .send({ phone_number_id: '111', access_token: 'EAAG_token_de_test_123456' });
  await request(app).post('/api/v1/knowledge').set(merchant.auth)
    .send({ title: 'Livraison', content: 'Livraison à Kinshasa en 24 h.' });
  await request(app).post('/api/v1/products').set(merchant.auth)
    .send({ name: 'Robe wax', price: 25000, currency: 'CDF' });
  meta.calls.length = 0;
});
afterEach(() => meta.restore());
afterAll(() => db.pool.end());

const conversations = async () => (await request(app).get('/api/v1/conversations').set(merchant.auth)).body;

describe('webhook Meta', () => {
  test('vérification GET', async () => {
    const ok = await request(app).get('/api/v1/webhook/whatsapp')
      .query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'verify_me', 'hub.challenge': '42' });
    expect(ok.status).toBe(200);
    expect(ok.text).toBe('42');
    const ko = await request(app).get('/api/v1/webhook/whatsapp')
      .query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'faux', 'hub.challenge': '42' });
    expect(ko.status).toBe(403);
  });

  test('signature invalide refusée, signature valide acceptée', async () => {
    const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [] });
    const bad = await request(app).post('/api/v1/webhook/whatsapp')
      .set('Content-Type', 'application/json').set('X-Hub-Signature-256', 'sha256=deadbeef').send(raw);
    expect(bad.status).toBe(401);
    const good = await request(app).post('/api/v1/webhook/whatsapp')
      .set('Content-Type', 'application/json').set('X-Hub-Signature-256', sign(raw)).send(raw);
    expect(good.status).toBe(200);
  });
});

describe('agent IA', () => {
  test('répond au client avec le contexte de la boutique', async () => {
    const reqs = fakeClaude(textReply('Oui, la robe wax est à 25 000 CDF.'));
    await processWebhook(inboundPayload({ text: 'Prix de la robe wax ?' }));

    expect(reqs).toHaveLength(1);
    const system = reqs[0].system[0].text;
    expect(system).toContain('Wax Shop');
    expect(system).toContain('Livraison à Kinshasa en 24 h.');
    expect(system).toContain('Robe wax');
    expect(reqs[0].messages).toEqual([{ role: 'user', content: 'Prix de la robe wax ?' }]);

    const sent = meta.sent();
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toMatchObject({ to: '243810000001', text: { body: 'Oui, la robe wax est à 25 000 CDF.' } });
    expect(sent[0].url).toContain('/111/messages');

    const [conv] = await conversations();
    expect(conv).toMatchObject({ status: 'ai', customer_name: 'Client', last_sender: 'ai' });
  });

  test('ignore un webhook renvoyé (déduplication)', async () => {
    const reqs = fakeClaude(textReply('a'), textReply('b'));
    const payload = inboundPayload({ id: 'wamid.same' });
    await processWebhook(payload);
    await processWebhook(payload);
    expect(reqs).toHaveLength(1);
    expect(meta.sent()).toHaveLength(1);
  });

  test("garde l'historique entre les messages", async () => {
    const reqs = fakeClaude(textReply('Bonjour !'), textReply('Elle est à 25 000 CDF.'));
    await processWebhook(inboundPayload({ text: 'Salut' }));
    await processWebhook(inboundPayload({ text: 'Et la robe ?' }));
    expect(reqs[1].messages).toEqual([
      { role: 'user', content: 'Salut' },
      { role: 'assistant', content: 'Bonjour !' },
      { role: 'user', content: 'Et la robe ?' },
    ]);
  });

  test("ignore les messages d'un numéro non connecté", async () => {
    const reqs = fakeClaude();
    await processWebhook(inboundPayload({ phoneNumberId: '999' }));
    expect(reqs).toHaveLength(0);
    expect(await conversations()).toHaveLength(0);
  });

  test("un lien dans la réponse devient un bouton « S'inscrire »", async () => {
    fakeClaude(textReply('Créez votre compte ici : https://whazia.example/inscription'));
    await processWebhook(inboundPayload({ text: 'Comment je m\'inscris ?' }));
    const [out] = meta.calls.filter((c) => c.body?.type === 'interactive');
    expect(out.body).toMatchObject({
      to: '243810000001',
      interactive: {
        type: 'cta_url',
        body: { text: 'Créez votre compte ici.' },
        action: { name: 'cta_url', parameters: { display_text: "S'inscrire", url: 'https://whazia.example/inscription' } },
      },
    });
    expect(meta.sent()).toHaveLength(0);
  });

  test('numéro de Whazia : Julie répond avec le prompt de la bulle, sans quota', async () => {
    const config = require('../src/config');
    config.SALES_WHATSAPP_NUMBERS = '+242 05 062 1003, 111';
    config.APP_URL = 'https://whazia.example';
    try {
      const reqs = fakeClaude(textReply('Je suis Julie.'), textReply('Starter vous suffit.'));
      await processWebhook(inboundPayload({ id: 'wamid.j1', text: 'Bonjour' }));
      await processWebhook(inboundPayload({ id: 'wamid.j2', text: 'Combien ça coûte ?' }));
      expect(reqs[0].model).toBe(config.SALES_CHAT_MODEL);
      const system = reqs[0].system[0].text;
      expect(system).toContain('Julie, conseillère clientèle de Whazia');
      expect(system).toContain('sur WhatsApp');
      expect(system).toContain('https://whazia.example/#compte');
      expect(system).not.toContain('Robe wax');
      expect(reqs[1].system[2].text).toBe("C'est ta réponse n° 2.");
      expect(reqs[0].tools[0].name).toBe('escalate_to_human');
      expect(system).toContain('stop_replying');
      expect(system).toContain('prix sur mesure');
      const { rows } = await db.query('SELECT count(*)::int AS n FROM usage_events');
      expect(rows[0].n).toBe(0);
    } finally {
      config.SALES_WHATSAPP_NUMBERS = undefined;
      config.APP_URL = undefined;
    }
  });

  test('agent désactivé : message stocké, pas de réponse', async () => {
    await request(app).patch('/api/v1/agent').set(merchant.auth).send({ enabled: false });
    const reqs = fakeClaude();
    await processWebhook(inboundPayload());
    expect(reqs).toHaveLength(0);
    expect(meta.sent()).toHaveLength(0);
    expect(await conversations()).toHaveLength(1);
  });
});

describe('coexistence WhatsApp Business', () => {
  const echoPayload = ({ to = '243810000001', text = 'Je vous réponds moi-même', id = 'wamid.echo1' } = {}) => ({
    object: 'whatsapp_business_account',
    entry: [{ id: 'waba', changes: [{ field: 'smb_message_echoes', value: {
      messaging_product: 'whatsapp',
      metadata: { phone_number_id: '111', display_phone_number: '243900000000' },
      message_echoes: [{ from: '243900000000', to, id, timestamp: '1', type: 'text', text: { body: text } }],
    } }] }],
  });

  test("une réponse du marchand depuis son téléphone est enregistrée et l'agent se tait", async () => {
    const reqs = fakeClaude(textReply('Bonjour !'));
    await processWebhook(inboundPayload({ text: 'Bonjour' }));
    expect(reqs).toHaveLength(1);

    await processWebhook(echoPayload());
    await processWebhook(echoPayload()); // renvoi : pas de doublon
    let [conv] = await conversations();
    expect(conv).toMatchObject({ status: 'human', escalation_reason: 'réponse depuis le téléphone' });
    const { messages: msgs } = (await request(app).get(`/api/v1/conversations/${conv.id}`).set(merchant.auth)).body;
    expect(msgs.filter((m) => m.sender === 'human').map((m) => m.body)).toEqual(['Je vous réponds moi-même']);

    await processWebhook(inboundPayload({ text: 'Merci' }));
    expect(reqs).toHaveLength(1);
    [conv] = await conversations();
    expect(conv.last_message).toBe('Merci');
  });
});

describe('escalade vers un humain', () => {
  test('mot-clé : transfert sans appeler Claude, puis IA silencieuse', async () => {
    const reqs = fakeClaude();
    await processWebhook(inboundPayload({ text: 'Je veux parler à un HUMAIN svp' }));
    expect(reqs).toHaveLength(0);
    expect(meta.sent()[0].body.text.body).toMatch(/conseiller/);
    let [conv] = await conversations();
    expect(conv).toMatchObject({ status: 'human', escalation_reason: 'mot-clé « humain »' });

    await processWebhook(inboundPayload({ text: 'Allô ?' }));
    expect(reqs).toHaveLength(0);
    expect(meta.sent()).toHaveLength(1);
    [conv] = await conversations();
    expect(conv.last_message).toBe('Allô ?');
  });

  test("décision de l'IA via l'outil escalate_to_human", async () => {
    fakeClaude({
      stop_reason: 'tool_use',
      content: [{
        type: 'tool_use', id: 't1', name: 'escalate_to_human',
        input: { reason: 'colis perdu', message_to_customer: 'Je passe le relais à un collègue.' },
      }],
    });
    await processWebhook(inboundPayload({ text: "Mon colis n'est jamais arrivé" }));
    expect(meta.sent()[0].body.text.body).toBe('Je passe le relais à un collègue.');
    const [conv] = await conversations();
    expect(conv).toMatchObject({ status: 'human', escalation_reason: 'colis perdu' });
  });

  test("numéro de Whazia : un transfert prévient l'équipe par e-mail", async () => {
    const config = require('../src/config');
    Object.assign(config, {
      SALES_WHATSAPP_NUMBERS: '111', ALERT_EMAIL: 'equipe@whazia.test', RESEND_API_KEY: 're_test', MAIL_FROM: 'Whazia <a@whazia.test>', APP_URL: 'https://whazia.example',
    });
    try {
      fakeClaude({
        stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: 't1', name: 'escalate_to_human', input: { reason: 'paiement', message_to_customer: 'Un collègue vous répond.' } }],
      });
      await processWebhook(inboundPayload({ text: 'Mon paiement a échoué' }));
      const mail = meta.calls.find((c) => c.url.includes('api.resend.com'));
      expect(mail.body.to).toEqual(['equipe@whazia.test']);
      expect(mail.body.subject).toContain('+243810000001');
      expect(mail.body.text).toContain('Mon paiement a échoué');
      expect(mail.body.text).toContain('https://whazia.example/#conversations');

      // Bouton « Rendre la main à Julie » : confirmation (GET sans effet), puis un seul usage.
      expect(mail.body.html).toContain('Rendre la main à Julie');
      const url = mail.body.text.match(/https:\/\/whazia\.example(\/rendre-la-main\/\S+)/)[1];
      const confirm = await request(app).get(url);
      expect(confirm.status).toBe(200);
      expect(confirm.text).toContain('+243810000001');
      expect((await conversations())[0].status).toBe('human');
      const done = await request(app).post(url);
      expect(done.status).toBe(200);
      expect(done.text).toContain('C’est fait');
      expect((await conversations())[0].status).toBe('ai');
      expect((await request(app).post(url)).status).toBe(409);
      expect((await request(app).get(url)).text).toContain('Déjà fait');
      // Signature modifiée : refusé.
      expect((await request(app).get(`${url.slice(0, -2)}xx`)).status).toBe(400);
    } finally {
      Object.assign(config, {
        SALES_WHATSAPP_NUMBERS: undefined, ALERT_EMAIL: undefined, RESEND_API_KEY: undefined, MAIL_FROM: undefined, APP_URL: undefined,
      });
    }
  });

  test("transfert chez un marchand : pas d'alerte à l'équipe Whazia", async () => {
    const config = require('../src/config');
    Object.assign(config, { ALERT_EMAIL: 'equipe@whazia.test', RESEND_API_KEY: 're_test', MAIL_FROM: 'Whazia <a@whazia.test>' });
    try {
      fakeClaude();
      await processWebhook(inboundPayload({ text: 'Je veux parler à un humain' }));
      expect(meta.calls.some((c) => c.url.includes('api.resend.com'))).toBe(false);
    } finally {
      Object.assign(config, { ALERT_EMAIL: undefined, RESEND_API_KEY: undefined, MAIL_FROM: undefined });
    }
  });

  test('insultes ou spam : silence sans message ni alerte', async () => {
    const config = require('../src/config');
    Object.assign(config, {
      SALES_WHATSAPP_NUMBERS: '111', ALERT_EMAIL: 'equipe@whazia.test', RESEND_API_KEY: 're_test', MAIL_FROM: 'Whazia <a@whazia.test>',
    });
    try {
      const reqs = fakeClaude({
        stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: 't1', name: 'stop_replying', input: { reason: 'insultes' } }],
      });
      await processWebhook(inboundPayload({ text: 'espèce de ...' }));
      expect(reqs[0].tools.map((t) => t.name)).toEqual(['escalate_to_human', 'stop_replying']);
      expect(meta.sent()).toHaveLength(0);
      expect(meta.calls.some((c) => c.url.includes('api.resend.com'))).toBe(false);
      const [conv] = await conversations();
      expect(conv).toMatchObject({ status: 'human', escalation_reason: 'silence : insultes' });
      await processWebhook(inboundPayload({ id: 'wamid.x2', text: 'encore' }));
      expect(reqs).toHaveLength(1);
    } finally {
      Object.assign(config, {
        SALES_WHATSAPP_NUMBERS: undefined, ALERT_EMAIL: undefined, RESEND_API_KEY: undefined, MAIL_FROM: undefined,
      });
    }
  });

  test('plafond de réponses sur 24 h : silence et alerte (Julie)', async () => {
    const config = require('../src/config');
    Object.assign(config, {
      DAILY_REPLY_CAP: 2, SALES_WHATSAPP_NUMBERS: '111', ALERT_EMAIL: 'equipe@whazia.test', RESEND_API_KEY: 're_test', MAIL_FROM: 'Whazia <a@whazia.test>',
    });
    try {
      const reqs = fakeClaude(textReply('a'), textReply('b'), textReply('c'));
      await processWebhook(inboundPayload({ id: 'wamid.c1', text: '1' }));
      await processWebhook(inboundPayload({ id: 'wamid.c2', text: '2' }));
      await processWebhook(inboundPayload({ id: 'wamid.c3', text: '3' }));
      expect(reqs).toHaveLength(2);
      expect(meta.sent()).toHaveLength(2);
      const mail = meta.calls.find((c) => c.url.includes('api.resend.com'));
      expect(mail.body.text).toContain('plafond de 2 réponses en 24 h');
      const [conv] = await conversations();
      expect(conv.status).toBe('human');
    } finally {
      Object.assign(config, {
        DAILY_REPLY_CAP: 30, SALES_WHATSAPP_NUMBERS: undefined, ALERT_EMAIL: undefined, RESEND_API_KEY: undefined, MAIL_FROM: undefined,
      });
    }
  });

  test('erreur Claude : le client est prévenu et un humain prend le relais', async () => {
    fakeClaude(new Error('API down'));
    await processWebhook(inboundPayload({ text: 'Bonjour' }));
    expect(meta.sent()).toHaveLength(1);
    const [conv] = await conversations();
    expect(conv).toMatchObject({ status: 'human', escalation_reason: 'erreur technique IA' });
  });

  test('refus du modèle : escalade', async () => {
    fakeClaude({ stop_reason: 'refusal', content: [] });
    await processWebhook(inboundPayload());
    expect((await conversations())[0].status).toBe('human');
  });
});

describe('conseiller humain', () => {
  test("répond, prend la main, puis rend la main à l'IA", async () => {
    const reqs = fakeClaude(textReply('Bonjour !'), textReply('Avec plaisir.'));
    await processWebhook(inboundPayload({ text: 'Bonjour' }));
    const [conv] = await conversations();

    const send = await request(app).post(`/api/v1/conversations/${conv.id}/messages`).set(merchant.auth)
      .send({ text: 'Ici Marie, je m’occupe de vous.' });
    expect(send.status).toBe(201);
    expect(meta.sent().at(-1).body.text.body).toBe('Ici Marie, je m’occupe de vous.');

    await processWebhook(inboundPayload({ text: 'Merci Marie' }));
    expect(reqs).toHaveLength(1); // l'IA reste silencieuse

    const back = await request(app).post(`/api/v1/conversations/${conv.id}/handback`).set(merchant.auth);
    expect(back.body.status).toBe('ai');
    await processWebhook(inboundPayload({ text: 'Autre question' }));
    expect(reqs).toHaveLength(2);
    expect(reqs[1].messages.at(-2).content).toContain('[Conseiller] Ici Marie');

    const detail = await request(app).get(`/api/v1/conversations/${conv.id}`).set(merchant.auth);
    expect(detail.body.messages.map((m) => m.sender)).toEqual(['customer', 'ai', 'human', 'customer', 'customer', 'ai']);

    const stats = await request(app).get('/api/v1/conversations/stats').set(merchant.auth);
    expect(stats.body).toMatchObject({ total: 1, handled_by_ai: 1 });
  });

  test('fenêtre WhatsApp de 24 h respectée', async () => {
    fakeClaude(textReply('ok'));
    await processWebhook(inboundPayload());
    const [conv] = await conversations();
    await db.query("UPDATE messages SET created_at = now() - interval '25 hours' WHERE sender = 'customer'");
    const res = await request(app).post(`/api/v1/conversations/${conv.id}/messages`).set(merchant.auth).send({ text: 'Hello' });
    expect(res.status).toBe(409);
  });

  test("un autre marchand n'accède pas à la conversation", async () => {
    fakeClaude(textReply('ok'));
    await processWebhook(inboundPayload());
    const [conv] = await conversations();
    const other = await registerMerchant('Autre');
    expect((await request(app).get(`/api/v1/conversations/${conv.id}`).set(other.auth)).status).toBe(404);
    expect((await request(app).post(`/api/v1/conversations/${conv.id}/messages`).set(other.auth).send({ text: 'x' })).status).toBe(404);
    expect((await request(app).get('/api/v1/conversations/pas-un-uuid').set(other.auth)).status).toBe(404);
  });
});

describe('unitaires', () => {
  test('lien « rendre la main » : signé et expiré après 7 jours', async () => {
    const { create, verify } = require('../src/services/handback-link');
    const id = '00000000-0000-4000-8000-000000000000';
    const token = (await create(id, 0)).split('/').pop();
    expect(verify(token, 6 * 86400e3)).toMatchObject({ id });
    expect(verify(token, 8 * 86400e3)).toEqual({ error: 'expired' });
    expect(verify('abc')).toEqual({ error: 'invalid' });
  });

  test('linkToButton : un seul lien, libellé adapté', () => {
    expect(linkToButton('Voir [la fiche](https://shop.example/robe). Merci !'))
      .toEqual({ text: 'Voir la fiche. Merci !', label: 'Ouvrir le lien', url: 'https://shop.example/robe' });
    expect(linkToButton('Essai gratuit : https://x.example/register.')).toMatchObject({ text: 'Essai gratuit.', label: "S'inscrire" });
    expect(linkToButton('https://a.example et https://b.example')).toBeNull();
    expect(linkToButton('Pas de lien')).toBeNull();
  });

  test('matchKeyword ignore accents et casse, mots entiers', () => {
    expect(matchKeyword('Je veux un REMBOURSEMENT', ['remboursement'])).toBe('remboursement');
    expect(matchKeyword('reclamation svp', ['réclamation'])).toBe('réclamation');
    expect(matchKeyword('humanité', ['humain'])).toBeNull();
  });

  test('buildMessages fusionne et commence par le client', () => {
    expect(buildMessages([
      { sender: 'ai', body: 'Bienvenue' },
      { sender: 'customer', body: 'a' },
      { sender: 'customer', body: 'b' },
      { sender: 'system', body: 'x' },
      { sender: 'human', body: 'c' },
    ])).toEqual([
      { role: 'user', content: 'a\nb' },
      { role: 'assistant', content: '[Conseiller] c' },
    ]);
  });
});

describe('médias WhatsApp', () => {
  const config = require('../src/config');
  afterEach(() => { config.TRANSCRIPTION_API_KEY = undefined; });

  test('image : téléchargée et jointe à Claude avec sa légende', async () => {
    const reqs = fakeClaude(textReply('Belle robe ! Elle est à 25 000 CDF.'));
    await processWebhook(inboundPayload({ message: { type: 'image', image: { id: 'media.img1', mime_type: 'image/jpeg', caption: 'Vous avez ça ?' } } }));
    expect(reqs).toHaveLength(1);
    const content = reqs[0].messages.at(-1).content;
    expect(content[0]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: Buffer.from('bytes-media.img1').toString('base64') } });
    expect(content[1]).toEqual({ type: 'text', text: '[image] Vous avez ça ?' });
    expect(reqs[0].system.map((b) => b.text).join('\n')).toContain('Médias WhatsApp');
    const getMedia = meta.calls.find((c) => c.url.endsWith('/media.img1'));
    expect(getMedia).toBeTruthy();
    expect(meta.sent().at(-1).body.text.body).toBe('Belle robe ! Elle est à 25 000 CDF.');
  });

  test('image non téléchargeable : texte « image non jointe »', async () => {
    const spy = global.fetch.getMockImplementation();
    global.fetch.mockImplementation(async (url, opts) => (String(url).includes('/media-file/') ? new Response('x', { status: 404 }) : spy(url, opts)));
    const reqs = fakeClaude(textReply('Je ne vois pas la photo, pouvez-vous décrire ?'));
    await processWebhook(inboundPayload({ message: { type: 'image', image: { id: 'media.img2', mime_type: 'image/jpeg' } } }));
    expect(reqs[0].messages.at(-1).content).toBe('[image non jointe]');
  });

  test('vocal transcrit quand la clé est configurée', async () => {
    config.TRANSCRIPTION_API_KEY = 'gsk_test';
    const reqs = fakeClaude(textReply('Oui, la taille M est disponible.'));
    await processWebhook(inboundPayload({ message: { type: 'audio', audio: { id: 'media.audio1', mime_type: 'audio/ogg; codecs=opus', voice: true } } }));
    expect(reqs[0].messages.at(-1).content).toBe('[vocal] Bonjour, je veux la robe wax en taille M');
    const call = meta.calls.find((c) => c.url.includes('/audio/transcriptions'));
    expect(call.method).toBe('POST');
    const [conv] = await conversations();
    const msgs = (await request(app).get(`/api/v1/conversations/${conv.id}`).set(merchant.auth)).body;
    expect(JSON.stringify(msgs)).toContain('[vocal] Bonjour, je veux la robe wax en taille M');
  });

  test('vocal sans clé de transcription : Claude sait qu\'il ne peut pas l\'écouter', async () => {
    const reqs = fakeClaude(textReply("Je ne peux pas écouter les vocaux, pouvez-vous écrire votre demande ?"));
    await processWebhook(inboundPayload({ message: { type: 'audio', audio: { id: 'media.audio2', mime_type: 'audio/ogg' } } }));
    expect(reqs[0].messages.at(-1).content).toBe('[message vocal non transcrit]');
    expect(meta.calls.some((c) => c.url.includes('/audio/transcriptions'))).toBe(false);
  });

  test('vidéo et document : décrits en texte, réponse de l\'agent', async () => {
    const reqs = fakeClaude(textReply('Je ne peux pas ouvrir les vidéos.'), textReply('Je ne peux pas ouvrir les documents.'));
    await processWebhook(inboundPayload({ message: { type: 'video', video: { id: 'media.v', mime_type: 'video/mp4' } } }));
    await processWebhook(inboundPayload({ message: { type: 'document', document: { id: 'media.d', filename: 'facture.pdf' } } }));
    expect(reqs[0].messages.at(-1).content).toBe('[vidéo]');
    expect(reqs[1].messages.at(-1).content).toContain('[document « facture.pdf »]');
  });
});
