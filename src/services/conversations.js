const db = require('../db/pool');
const config = require('../config');
const logger = require('../logger');
const { decrypt } = require('../lib/crypto');
const { hostAccount } = require('./host-account');
const whatsapp = require('./whatsapp');
const agentService = require('./agent');
const billing = require('./billing');
const salesAssistant = require('./sales-assistant');
const alerts = require('./alerts');

// Sérialise le traitement par conversation (évite deux réponses IA simultanées
// quand un client envoie plusieurs messages d'affilée). Mono-instance : à
// remplacer par un verrou Redis/pg si on passe à plusieurs instances.
const locks = new Map();
function withConversationLock(key, fn) {
  const prev = locks.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  const tail = next.catch(() => {});
  locks.set(key, tail);
  tail.then(() => { if (locks.get(key) === tail) locks.delete(key); });
  return next;
}

const normalize = (s) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

function matchKeyword(text, keywords) {
  const t = normalize(text);
  return keywords.find((k) => {
    const nk = normalize(k).trim();
    if (!nk) return false;
    return new RegExp(`(^|[^a-z0-9])${nk.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9])`).test(t);
  }) || null;
}

async function getNumberWithToken(numberId) {
  const { rows } = await db.query('SELECT * FROM whatsapp_numbers WHERE id = $1', [numberId]);
  if (!rows[0]) return null;
  // Numéro hébergé sur le WABA de Whazia, ou numéro de Whazia lui-même (même WABA) :
  // toujours le token actuel de Whazia (HOST_ACCESS_TOKEN, permanent).
  const onHostWaba = config.HOST_ACCESS_TOKEN
    && (rows[0].waba_id === config.HOST_WABA_ID || salesAssistant.isSalesNumber(rows[0]));
  const host = rows[0].connected_via === 'hosted' || onHostWaba ? await hostAccount().catch(() => null) : null;
  return { ...rows[0], token: host?.token ?? decrypt(rows[0].access_token_encrypted) };
}

async function storeOutgoing({ conversation, sender, text, waMessageId }) {
  await db.query(
    `INSERT INTO messages (conversation_id, merchant_id, sender, body, wa_message_id, delivery_status)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [conversation.id, conversation.merchant_id, sender, text, waMessageId, waMessageId ? 'sent' : 'failed'],
  );
  await db.query('UPDATE conversations SET last_message_at = now() WHERE id = $1', [conversation.id]);
}

async function sendAndStore({ conversation, number, sender, text }) {
  let waMessageId = null;
  try {
    const target = { phoneNumberId: number.phone_number_id, token: number.token, to: conversation.customer_wa_id };
    // Réponse de l'agent contenant un lien : bouton (« S'inscrire »…) à la place du lien en clair.
    const button = sender === 'ai' ? whatsapp.linkToButton(text) : null;
    if (button) {
      waMessageId = await whatsapp.sendCtaUrl({ ...target, ...button }).catch((err) => {
        logger.warn({ err: err.message, meta: err.meta }, 'bouton lien refusé, envoi en texte');
        return null;
      });
    }
    if (!waMessageId) waMessageId = await whatsapp.sendText({ ...target, text });
  } catch (err) {
    logger.error({ err: err.message, meta: err.meta, conversationId: conversation.id }, 'envoi WhatsApp échoué');
    await storeOutgoing({ conversation, sender, text, waMessageId: null });
    throw err;
  }
  await storeOutgoing({ conversation, sender, text, waMessageId });
  return waMessageId;
}

async function setStatus(conversationId, merchantId, status, reason = null) {
  const { rows } = await db.query(
    `UPDATE conversations SET status = $3, escalation_reason = $4
     WHERE id = $1 AND merchant_id = $2 RETURNING *`,
    [conversationId, merchantId, status, status === 'human' ? reason : null],
  );
  return rows[0] || null;
}

async function escalate({ conversation, number, reason, text }) {
  await setStatus(conversation.id, conversation.merchant_id, 'human', reason);
  logger.info({ conversationId: conversation.id, reason }, 'conversation escaladée');
  if (text) await sendAndStore({ conversation, number, sender: 'ai', text }).catch(() => {});
  // Conversation de Julie (numéro de Whazia) : l'équipe est prévenue par e-mail.
  if (salesAssistant.isSalesNumber(number)) {
    const { rows: [last] } = await db.query(
      `SELECT body FROM messages WHERE conversation_id = $1 AND sender = 'customer' ORDER BY created_at DESC LIMIT 1`,
      [conversation.id],
    );
    await alerts.whatsappHandoff({
      customer: conversation.customer_wa_id, name: conversation.customer_name, reason, lastMessage: last?.body,
    });
  }
}

// Lance l'agent sur une conversation (après réception d'un message client).
async function runAgent(conversation, number, incomingWaMessageId) {
  const merchantId = conversation.merchant_id;
  const [{ rows: [merchant] }, { rows: [agent] }] = await Promise.all([
    db.query('SELECT id, name, sector FROM merchants WHERE id = $1', [merchantId]),
    db.query('SELECT * FROM agents WHERE merchant_id = $1', [merchantId]),
  ]);
  if (!agent || !agent.enabled) return;

  // Statut relu sous verrou : un humain a pu reprendre la main entre-temps.
  const { rows: [fresh] } = await db.query('SELECT status FROM conversations WHERE id = $1', [conversation.id]);
  if (fresh.status !== 'ai') return;

  // Abonnement : compte la conversation et met l'agent en pause si l'essai ou
  // l'abonnement est terminé (le message reste visible dans le tableau de bord).
  // Numéro de Whazia (Julie) : pas de quota d'abonnement.
  const sales = salesAssistant.isSalesNumber(number);
  const { allowed, state } = sales ? { allowed: true } : await billing.authorizeAgentReply(merchantId, conversation.id);
  if (!allowed) {
    logger.info({ merchantId, conversationId: conversation.id, status: state.status }, 'abonnement inactif : agent en pause');
    return;
  }

  const { rows: history } = await db.query(
    `SELECT sender, body FROM (
       SELECT sender, body, created_at FROM messages WHERE conversation_id = $1
       ORDER BY created_at DESC LIMIT $2) h ORDER BY created_at ASC`,
    [conversation.id, config.AGENT_HISTORY_LIMIT],
  );

  const lastCustomer = [...history].reverse().find((m) => m.sender === 'customer');
  const keyword = lastCustomer && matchKeyword(lastCustomer.body, agent.escalation_keywords);
  if (keyword) {
    await escalate({ conversation, number, reason: `mot-clé « ${keyword} »`, text: agent.handoff_message });
    return;
  }

  if (incomingWaMessageId) {
    whatsapp.markReadWithTyping({
      phoneNumberId: number.phone_number_id, token: number.token, messageId: incomingWaMessageId,
    }).catch((err) => logger.warn({ err: err.message }, 'indicateur de saisie impossible'));
  }

  let result;
  try {
    const [{ rows: knowledge }, { rows: products }] = await Promise.all([
      db.query('SELECT title, content FROM knowledge_items WHERE merchant_id = $1 ORDER BY created_at', [merchantId]),
      db.query('SELECT name, description, price, currency, in_stock FROM products WHERE merchant_id = $1 ORDER BY name', [merchantId]),
    ]);
    result = await agentService.generateReply({ merchant, agent, knowledge, products, history, sales });
  } catch (err) {
    logger.error({ err, conversationId: conversation.id }, 'erreur agent IA');
    await escalate({ conversation, number, reason: 'erreur technique IA', text: agent.handoff_message });
    return;
  }

  if (result.action === 'reply') {
    await sendAndStore({ conversation, number, sender: 'ai', text: result.text });
  } else if (result.action === 'escalate') {
    await escalate({ conversation, number, reason: result.reason, text: result.text });
  }
}

// Traite un message entrant d'un client (un élément de value.messages du webhook).
async function handleIncomingMessage({ phoneNumberId, contact, msg }) {
  const { rows: [numberRow] } = await db.query(
    'SELECT id FROM whatsapp_numbers WHERE phone_number_id = $1', [phoneNumberId],
  );
  if (!numberRow) {
    logger.warn({ phoneNumberId }, 'message pour un numéro non connecté, ignoré');
    return;
  }

  const customerWaId = msg.from;
  const customerName = contact?.wa_id === customerWaId ? contact?.profile?.name : null;

  await withConversationLock(`${numberRow.id}:${customerWaId}`, async () => {
    const number = await getNumberWithToken(numberRow.id);
    const { rows: [conversation] } = await db.query(
      `INSERT INTO conversations (merchant_id, whatsapp_number_id, customer_wa_id, customer_name)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (whatsapp_number_id, customer_wa_id) DO UPDATE
         SET customer_name = COALESCE(EXCLUDED.customer_name, conversations.customer_name),
             last_message_at = now(),
             status = CASE WHEN conversations.status = 'resolved' THEN 'ai' ELSE conversations.status END,
             escalation_reason = CASE WHEN conversations.status = 'resolved' THEN NULL ELSE conversations.escalation_reason END
       RETURNING *`,
      [number.merchant_id, number.id, customerWaId, customerName],
    );

    const { rowCount } = await db.query(
      `INSERT INTO messages (conversation_id, merchant_id, sender, type, body, wa_message_id)
       VALUES ($1,$2,'customer',$3,$4,$5)
       ON CONFLICT (wa_message_id) DO NOTHING`,
      [conversation.id, conversation.merchant_id, msg.type, whatsapp.messageToText(msg), msg.id],
    );
    if (rowCount === 0) return; // renvoi d'un webhook déjà traité

    if (conversation.status === 'ai') await runAgent(conversation, number, msg.id);
  });
}

async function handleStatus(status) {
  await db.query(
    'UPDATE messages SET delivery_status = $2 WHERE wa_message_id = $1 AND sender <> \'customer\'',
    [status.id, status.status],
  );
}

// Point d'entrée du webhook Meta (payload déjà vérifié).
async function processWebhook(payload) {
  if (payload?.object !== 'whatsapp_business_account') return;
  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      if (change.field !== 'messages') continue;
      const value = change.value ?? {};
      const phoneNumberId = value.metadata?.phone_number_id;
      for (const status of value.statuses ?? []) {
        await handleStatus(status).catch((err) => logger.error({ err }, 'statut non traité'));
      }
      for (const msg of value.messages ?? []) {
        const contact = (value.contacts ?? []).find((c) => c.wa_id === msg.from);
        await handleIncomingMessage({ phoneNumberId, contact, msg })
          .catch((err) => logger.error({ err, msgId: msg.id }, 'message entrant non traité'));
      }
    }
  }
}

// Réponse d'un conseiller humain depuis le tableau de bord.
async function sendHumanMessage({ merchantId, conversationId, text }) {
  const { rows: [conversation] } = await db.query(
    'SELECT * FROM conversations WHERE id = $1 AND merchant_id = $2', [conversationId, merchantId],
  );
  if (!conversation) return { error: 404 };

  // WhatsApp n'autorise les messages libres que 24 h après le dernier message du client.
  const { rows: [last] } = await db.query(
    `SELECT created_at FROM messages WHERE conversation_id = $1 AND sender = 'customer'
     ORDER BY created_at DESC LIMIT 1`, [conversationId],
  );
  if (!last || Date.now() - new Date(last.created_at).getTime() > 24 * 3600 * 1000) {
    return { error: 409 };
  }

  return withConversationLock(`${conversation.whatsapp_number_id}:${conversation.customer_wa_id}`, async () => {
    const number = await getNumberWithToken(conversation.whatsapp_number_id);
    // Un humain qui répond prend la main : l'IA se tait jusqu'à « rendre la main ».
    if (conversation.status !== 'human') await setStatus(conversation.id, merchantId, 'human', 'reprise manuelle');
    const waMessageId = await sendAndStore({ conversation, number, sender: 'human', text });
    return { waMessageId };
  });
}

module.exports = {
  processWebhook, handleIncomingMessage, sendHumanMessage, setStatus, matchKeyword, withConversationLock, getNumberWithToken,
};
