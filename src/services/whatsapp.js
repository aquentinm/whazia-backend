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

// Abonne l'app Whazia aux webhooks du compte WhatsApp Business (WABA) du marchand.
async function subscribeApp({ wabaId, token }) {
  return graph('POST', `${wabaId}/subscribed_apps`, token);
}

// Le WABA contient-il ce numéro ?
async function wabaHasNumber({ wabaId, phoneNumberId, token }) {
  try {
    const data = await graph('GET', `${wabaId}/phone_numbers?fields=id&limit=100`, token);
    return (data.data ?? []).some((n) => String(n.id) === String(phoneNumberId));
  } catch {
    return false;
  }
}

// Retrouve le WABA d'un numéro à partir du token : les WABA auxquels le token
// donne accès figurent dans granular_scopes de /debug_token.
async function findWabaId({ phoneNumberId, token, hint }) {
  const candidates = [];
  if (hint) candidates.push(String(hint));
  try {
    const info = await graph('GET', `debug_token?input_token=${encodeURIComponent(token)}`, token);
    for (const scope of info?.data?.granular_scopes ?? []) {
      if (!['whatsapp_business_management', 'whatsapp_business_messaging'].includes(scope.scope)) continue;
      for (const id of scope.target_ids ?? []) if (!candidates.includes(String(id))) candidates.push(String(id));
    }
  } catch {
    // debug_token indisponible : on se contente de l'indication du marchand.
  }
  for (const wabaId of candidates) {
    if (await wabaHasNumber({ wabaId, phoneNumberId, token })) return wabaId;
  }
  return null;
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
  verifySignature, sendText, markReadWithTyping, fetchPhoneNumber, subscribeApp, findWabaId, messageToText,
};
