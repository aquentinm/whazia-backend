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

// Message avec un bouton qui ouvre un lien (type interactif « cta_url »),
// autorisé dans la fenêtre de 24 h après le dernier message du client.
async function sendCtaUrl({ phoneNumberId, token, to, text, label, url }) {
  const data = await graph('POST', `${phoneNumberId}/messages`, token, {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'interactive',
    interactive: {
      type: 'cta_url',
      body: { text },
      action: { name: 'cta_url', parameters: { display_text: label, url } },
    },
  });
  return data?.messages?.[0]?.id ?? null;
}

// Repère un lien unique dans une réponse et prépare le bouton qui le remplace.
// Plusieurs liens différents ou texte trop long : null (envoi en texte simple).
const URL_RE = /https?:\/\/[^\s<>()"']+/gi;
const SIGNUP_RE = /inscri|register|signup|sign-up|essai|trial/i;
function linkToButton(text) {
  const urls = [...new Set((text.match(URL_RE) || []).map((u) => u.replace(/[.,;:!?»]+$/, '')))];
  if (urls.length !== 1) return null;
  const url = urls[0];
  let host;
  try { host = new URL(url).host; } catch { return null; }
  const appHost = (() => { try { return config.APP_URL ? new URL(config.APP_URL).host : null; } catch { return null; } })();
  const label = (appHost && host === appHost) || SIGNUP_RE.test(url) ? "S'inscrire" : 'Ouvrir le lien';
  const body = text
    .replace(/\[([^\]]+)\]\(\s*https?:\/\/[^)]*\)/g, '$1')
    .split(url).join('')
    .replace(/[<(\[]\s*[>)\]]/g, '')
    .replace(/[ \t]*:[ \t]*$/gm, '.')
    .replace(/[ \t]*:[ \t]*([.,;!?])/g, '$1')
    .replace(/[ \t]+([.,])/g, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim() || 'Cliquez sur le bouton ci-dessous.';
  if (body.length > 1024) return null;
  return { text: body, label, url };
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

// Embedded Signup : échange le code (valable 30 s) contre le token business
// du client. Appel serveur uniquement : il utilise le secret de l'app.
async function exchangeCode(code) {
  if (!config.META_APP_ID) throw new HttpError(400, 'META_APP_ID manquant : connexion WhatsApp indisponible');
  const qs = new URLSearchParams({ client_id: config.META_APP_ID, client_secret: config.META_APP_SECRET, code });
  const res = await fetch(graphUrl(`oauth/access_token?${qs}`), { signal: AbortSignal.timeout(15000) });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { access_token: text.trim() }; }
  if (!res.ok || !data.access_token) {
    throw new HttpError(400, `Meta a refusé la connexion : ${data?.error?.message || `erreur ${res.status}`}. Recommencez.`);
  }
  return data.access_token;
}

// WABA partagés avec ce token (debug_token, jeton d'app). Sert de secours si la
// fenêtre d'inscription n'a pas transmis le WABA.
async function wabaIdsFromToken(token) {
  const appToken = `${config.META_APP_ID}|${config.META_APP_SECRET}`;
  const info = await graph('GET', `debug_token?input_token=${encodeURIComponent(token)}`, appToken);
  const ids = [];
  for (const sc of info?.data?.granular_scopes ?? []) {
    if (!sc.scope.startsWith('whatsapp_business')) continue;
    for (const id of sc.target_ids ?? []) if (!ids.includes(String(id))) ids.push(String(id));
  }
  return ids;
}

// Numéros d'un WABA (id, numéro affiché, statut).
async function listPhoneNumbers({ wabaId, token }) {
  const data = await graph('GET', `${wabaId}/phone_numbers?fields=id,display_phone_number,verified_name&limit=100`, token);
  return data.data ?? [];
}

// Enregistre le numéro sur la Cloud API avec un PIN de vérification en deux étapes.
async function registerNumber({ phoneNumberId, token, pin }) {
  return graph('POST', `${phoneNumberId}/register`, token, { messaging_product: 'whatsapp', pin });
}

// Désenregistre le numéro de la Cloud API : il cesse d'envoyer et de recevoir
// des messages via Whazia, et peut être réenregistré ailleurs.
async function deregisterNumber({ phoneNumberId, token }) {
  return graph('POST', `${phoneNumberId}/deregister`, token);
}

// --- Numéros hébergés sur le WABA de Whazia (connexion par code SMS) ---
// Ajoute un numéro au WABA ; verified_name = nom affiché aux clients (validé par Meta).
async function addPhoneNumber({ wabaId, token, cc, number, verifiedName }) {
  const data = await graph('POST', `${wabaId}/phone_numbers`, token, {
    cc: String(cc), phone_number: String(number), verified_name: verifiedName,
  });
  return String(data.id);
}

// Envoie le code de vérification par SMS ou appel vocal.
async function requestCode({ phoneNumberId, token, method = 'SMS', language = 'fr' }) {
  return graph('POST', `${phoneNumberId}/request_code`, token, { code_method: method, language });
}

async function verifyCode({ phoneNumberId, token, code }) {
  return graph('POST', `${phoneNumberId}/verify_code`, token, { code: String(code) });
}

// Retrouve le WABA d'un numéro en essayant plusieurs sources, et garde une
// trace de chaque étape pour le diagnostic (aucun secret dans la trace).
//  1. l'identifiant fourni par le marchand ;
//  2. /debug_token (granular_scopes.target_ids), avec le jeton d'app si
//     META_APP_ID est défini (un token d'utilisateur système ne peut pas
//     toujours s'inspecter lui-même), sinon avec le token du marchand ;
//  3. les portefeuilles business : celui indiqué, puis /me/businesses, et pour
//     chacun owned_ et client_whatsapp_business_accounts.
// Chaque candidat est validé par /{waba}/phone_numbers.
async function findWabaId({ phoneNumberId, token, hint, businessId }) {
  const trace = [];
  const candidates = [];
  const add = (id, source) => {
    if (id && !candidates.some((c) => c.id === String(id))) candidates.push({ id: String(id), source });
  };
  const step = async (name, fn) => {
    try {
      const detail = await fn();
      trace.push({ step: name, ok: true, ...(detail ? { detail } : {}) });
    } catch (err) {
      trace.push({ step: name, ok: false, error: err.message, code: err.meta?.code });
    }
  };

  if (hint) add(hint, 'saisi');

  const appToken = config.META_APP_ID ? `${config.META_APP_ID}|${config.META_APP_SECRET}` : null;
  await step(appToken ? 'debug_token (jeton d\'app)' : 'debug_token (token du marchand)', async () => {
    const info = await graph('GET', `debug_token?input_token=${encodeURIComponent(token)}`, appToken || token);
    const scopes = info?.data?.granular_scopes ?? [];
    for (const sc of scopes) {
      if (!sc.scope.startsWith('whatsapp_business')) continue;
      for (const id of sc.target_ids ?? []) add(id, 'debug_token');
    }
    return {
      type: info?.data?.type,
      scopes: scopes.map((sc) => `${sc.scope}${sc.target_ids ? ` (${sc.target_ids.length} cible(s))` : ' (toutes)'}`),
    };
  });

  const businesses = [];
  if (businessId) businesses.push(String(businessId));
  await step('/me/businesses', async () => {
    const data = await graph('GET', 'me/businesses?fields=id,name&limit=50', token);
    for (const b of data.data ?? []) if (!businesses.includes(String(b.id))) businesses.push(String(b.id));
    return { count: (data.data ?? []).length };
  });
  for (const biz of businesses) {
    for (const edge of ['owned_whatsapp_business_accounts', 'client_whatsapp_business_accounts']) {
      await step(`${biz}/${edge}`, async () => {
        const data = await graph('GET', `${biz}/${edge}?fields=id,name&limit=100`, token);
        for (const w of data.data ?? []) add(w.id, edge);
        return { count: (data.data ?? []).length };
      });
    }
  }

  for (const c of candidates) {
    let found = false;
    await step(`${c.id}/phone_numbers (${c.source})`, async () => {
      const data = await graph('GET', `${c.id}/phone_numbers?fields=id,display_phone_number&limit=100`, token);
      found = (data.data ?? []).some((n) => String(n.id) === String(phoneNumberId));
      return { numbers: (data.data ?? []).map((n) => n.display_phone_number || n.id), contains: found };
    });
    if (found) return { wabaId: c.id, trace };
  }
  return { wabaId: null, trace };
}

// Convertit un message entrant en texte lisible par l'agent.
function messageToText(msg) {
  const caption = msg[msg.type]?.caption;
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
      return `[image]${caption ? ` ${caption}` : ''}`;
    case 'video':
      return `[vidéo]${caption ? ` ${caption}` : ''}`;
    case 'document':
      return `[document${msg.document?.filename ? ` « ${msg.document.filename} »` : ''}]${caption ? ` ${caption}` : ''}`;
    case 'audio':
      return '[message vocal]';
    case 'sticker':
      return '[autocollant]';
    case 'location':
      return `[localisation : ${msg.location?.latitude}, ${msg.location?.longitude}${msg.location?.address ? ` — ${msg.location.address}` : ''}]`;
    default:
      return `[message de type ${msg.type}]`;
  }
}

// Télécharge un média reçu (image, vocal…) : l'API Graph donne une URL temporaire
// (5 min) qui exige elle aussi le token. maxBytes : refus au-delà (taille annoncée).
async function downloadMedia({ mediaId, token, maxBytes = 16 * 1024 * 1024 }) {
  const info = await graph('GET', mediaId, token);
  if (!info?.url) throw new Error('média introuvable');
  if (info.file_size && Number(info.file_size) > maxBytes) throw new Error('média trop volumineux');
  const res = await fetch(info.url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`téléchargement du média : ${res.status}`);
  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.length > maxBytes) throw new Error('média trop volumineux');
  return { buffer, mime: (info.mime_type || res.headers.get('content-type') || '').split(';')[0].trim() };
}

module.exports = {
  verifySignature, sendText, sendCtaUrl, linkToButton, markReadWithTyping, fetchPhoneNumber, subscribeApp, findWabaId, messageToText, downloadMedia,
  exchangeCode, wabaIdsFromToken, listPhoneNumbers, registerNumber, deregisterNumber, addPhoneNumber, requestCode, verifyCode,
};
