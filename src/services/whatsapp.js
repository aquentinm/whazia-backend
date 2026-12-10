const crypto = require('node:crypto');
const config = require('../config');
const { HttpError } = require('../lib/http-error');

const graphUrl = (path) => `${config.META_GRAPH_URL}/${config.META_API_VERSION}/${path}`;

// Vérifie l'en-tête X-Hub-Signature-256 envoyé par Meta (HMAC SHA-256 du corps brut).
function verifySignature(rawBody, header) {
  if (!header || !header.startsWith('sha256=') || !Buffer.isBuffer(rawBody)) return false;
  const expected = crypto.createHmac('sha256', config.META_APP_SECRET).update(rawBody).digest('hex');
  const received = header.slice('sha256='.length);
  if (received.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(received, 'hex'), Buffer.from(expected, 'hex'));
}

async function graph(method, path, token, body) {
  const res = await fetch(graphUrl(path), {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data?.error?.message || `Meta Graph API ${res.status}`);
    err.status = res.status;
    err.meta = data?.error;
    throw err;
  }
  return data;
}

async function sendText({ phoneNumberId, token, to, text }) {
  const data = await graph('POST', `${phoneNumberId}/messages`, token, {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'text',
    text: { body: text, preview_url: false },
  });
  return data?.messages?.[0]?.id ?? null;
}

// Marque le message comme lu et affiche « en train d'écrire » pendant que l'IA répond.
async function markReadWithTyping({ phoneNumberId, token, messageId }) {
  return graph('POST', `${phoneNumberId}/messages`, token, {
    messaging_product: 'whatsapp',
    status: 'read',
    message_id: messageId,
    typing_indicator: { type: 'text' },
  });
}

// Vérifie qu'un phone_number_id + token sont valides avant d'enregistrer le numéro.
async function fetchPhoneNumber({ phoneNumberId, token }) {
  try {
    return await graph('GET', `${phoneNumberId}?fields=display_phone_number,verified_name`, token);
  } catch (err) {
    throw new HttpError(400, `Meta a refusé ce numéro ou ce token : ${err.message}`);
  }
}

// Abonne l'app Whazia aux webhooks du compte WhatsApp Business du marchand.
async function subscribeApp({ wabaId, token }) {
  try {
    return await graph('POST', `${wabaId}/subscribed_apps`, token);
  } catch (err) {
    throw new HttpError(400, `Abonnement aux webhooks impossible : ${err.message}`);
  }
}

// Convertit un message entrant en texte lisible par l'agent.
function messageToText(msg) {
  switch (msg.type) {
    case 'text':
      return msg.text?.body ?? '';
    case 'button':
      return msg.button?.text ?? '';
    case 'interactive':
      return msg.interactive?.button_reply?.title
        ?? msg.interactive?.list_reply?.title
        ?? '[réponse interactive]';
    case 'image':
    case 'video':
    case 'document':
      return `[${msg.type} envoyé${msg[msg.type]?.caption ? ` : ${msg[msg.type].caption}` : ''}]`;
    case 'audio':
      return '[message vocal envoyé]';
    case 'location':
      return `[localisation : ${msg.location?.latitude}, ${msg.location?.longitude}${msg.location?.address ? ` — ${msg.location.address}` : ''}]`;
    default:
      return `[message de type ${msg.type}]`;
  }
}

module.exports = {
  verifySignature, sendText, markReadWithTyping, fetchPhoneNumber, subscribeApp, messageToText,
};
