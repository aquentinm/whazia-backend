const crypto = require('node:crypto');
const config = require('../config');
const logger = require('../logger');
const db = require('../db/pool');
const { encrypt, decrypt } = require('../lib/crypto');
const sales = require('./sales-assistant');
const alerts = require('./alerts');

// Julie répond aux e-mails reçus sur l'adresse de contact de Whazia (une boîte Gmail),
// via l'API Gmail : lecture de la boîte toutes les GMAIL_POLL_SECONDS secondes, réponse
// dans le même fil, depuis la même adresse. Tout passe en HTTPS (Railway bloque le SMTP).

const SCOPE = 'https://www.googleapis.com/auth/gmail.modify';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const LOCK_ID = 727275;
const MAX_REPLIES_PER_SENDER_DAY = 10;
const MAX_PER_RUN = 10;

const configured = () => Boolean(config.GMAIL_CLIENT_ID && config.GMAIL_CLIENT_SECRET && config.APP_URL);
const redirectUri = () => `${config.APP_URL.replace(/\/+$/, '')}/api/v1/gmail/callback`;

// --- Réglages -------------------------------------------------------------

async function getSetting(key) {
  const { rows: [r] } = await db.query('SELECT value FROM app_settings WHERE key = $1', [key]);
  return r ? r.value : null;
}
async function setSetting(key, value) {
  await db.query(`INSERT INTO app_settings (key, value) VALUES ($1, $2)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [key, value]);
}

async function status() {
  const [address, connectedAt] = await Promise.all([getSetting('gmail_address'), getSetting('gmail_connected_at')]);
  const { rows } = await db.query(
    `SELECT status, count(*)::int AS n FROM email_replies WHERE created_at > now() - interval '7 days' GROUP BY status`,
  );
  const { rows: recent } = await db.query(
    `SELECT sender, subject, status, detail, created_at FROM email_replies ORDER BY created_at DESC LIMIT 10`,
  );
  return {
    configured: configured(),
    redirect_uri: config.APP_URL ? redirectUri() : null,
    connected: Boolean(address),
    address,
    connected_at: connectedAt,
    last_7_days: Object.fromEntries(rows.map((r) => [r.status, r.n])),
    recent,
  };
}

async function disconnect() {
  await db.query("DELETE FROM app_settings WHERE key LIKE 'gmail_%'");
  accessCache = null;
}

// --- OAuth ----------------------------------------------------------------

const sign = (data) => crypto.createHmac('sha256', config.ENCRYPTION_KEY).update(`gmail:${data}`).digest('base64url');

function authUrl(now = Date.now()) {
  const exp = String(now + 15 * 60 * 1000);
  const params = new URLSearchParams({
    client_id: config.GMAIL_CLIENT_ID,
    redirect_uri: redirectUri(),
    response_type: 'code',
    scope: SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    state: `${exp}.${sign(exp)}`,
  });
  return `${AUTH_URL}?${params}`;
}

function checkState(state, now = Date.now()) {
  const [exp, mac] = String(state || '').split('.');
  if (!exp || !mac) return false;
  const a = Buffer.from(mac);
  const b = Buffer.from(sign(exp));
  return a.length === b.length && crypto.timingSafeEqual(a, b) && Number(exp) > now;
}

async function tokenRequest(params) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: config.GMAIL_CLIENT_ID, client_secret: config.GMAIL_CLIENT_SECRET, ...params }),
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Google OAuth ${res.status}: ${data.error_description || data.error || 'erreur'}`);
  return data;
}

let accessCache = null;

async function handleCallback({ code, state }) {
  if (!checkState(state)) throw new Error('Lien de connexion expiré : recommencez depuis /admin.');
  const tokens = await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri() });
  if (!tokens.refresh_token) throw new Error("Google n'a pas fourni de jeton durable : recommencez la connexion.");
  if (!String(tokens.scope || '').includes(SCOPE)) throw new Error("Cochez l'accès à Gmail lors de l'autorisation.");
  accessCache = { token: tokens.access_token, exp: Date.now() + (tokens.expires_in - 60) * 1000 };
  const profile = await gmail('/profile');
  await setSetting('gmail_refresh_token', encrypt(tokens.refresh_token));
  await setSetting('gmail_address', profile.emailAddress.toLowerCase());
  await setSetting('gmail_connected_at', new Date().toISOString());
  logger.info({ address: profile.emailAddress }, 'Gmail connecté');
  return profile.emailAddress;
}

async function accessToken() {
  if (accessCache && accessCache.exp > Date.now()) return accessCache.token;
  const stored = await getSetting('gmail_refresh_token');
  if (!stored) throw new Error('Gmail non connecté');
  const t = await tokenRequest({ grant_type: 'refresh_token', refresh_token: decrypt(stored) });
  accessCache = { token: t.access_token, exp: Date.now() + (t.expires_in - 60) * 1000 };
  return t.access_token;
}

async function gmail(path, { method = 'GET', body } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${await accessToken()}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) accessCache = null;
  if (!res.ok) throw new Error(`Gmail ${res.status}: ${data.error?.message || 'erreur'}`);
  return data;
}

// --- Lecture des e-mails --------------------------------------------------

const header = (msg, name) => msg.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value || '';

function parseAddress(value) {
  const m = String(value).match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  if (m) return { name: m[1].trim(), email: m[2].trim().toLowerCase() };
  return { name: '', email: String(value).trim().toLowerCase() };
}

const b64 = (data) => Buffer.from(String(data || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');

function htmlToText(html) {
  return html
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, '')
    .replace(/<blockquote[\s\S]*?<\/blockquote>/gi, '')
    .replace(/<br\s*\/?>|<\/(p|div|li|tr|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

function findPart(part, type) {
  if (!part) return null;
  if (part.mimeType === type && part.body?.data) return b64(part.body.data);
  for (const p of part.parts || []) {
    const found = findPart(p, type);
    if (found) return found;
  }
  return null;
}

// Texte du message, sans la citation des messages précédents.
function bodyText(msg) {
  const plain = findPart(msg.payload, 'text/plain');
  let text = plain ?? htmlToText(findPart(msg.payload, 'text/html') || msg.snippet || '');
  text = text.replace(/\r\n/g, '\n');
  const cut = text.search(/\n\s*(Le |On )[^\n]*?(\n[^\n]*?)?(a\s+écrit|wrote)\s*:|\n-{2,}\s*(Original Message|Message d'origine)|\n_{5,}\s*\n\s*(De|From)\s*:/i);
  if (cut > 0) text = text.slice(0, cut);
  text = text.split('\n').filter((l) => !l.startsWith('>')).join('\n');
  return text.replace(/\n{3,}/g, '\n\n').trim().slice(0, 4000);
}

const SKIP_LABELS = ['SPAM', 'TRASH', 'DRAFT', 'CATEGORY_PROMOTIONS', 'CATEGORY_SOCIAL', 'CATEGORY_UPDATES', 'CATEGORY_FORUMS'];

// Raison de ne pas répondre (envoi automatique, liste de diffusion…), ou null.
function skipReason(msg, from, own) {
  if (!from.email.includes('@')) return 'expéditeur illisible';
  if (from.email === own) return 'envoyé par Whazia';
  if (new RegExp(`[@.]${config.GOESPAY_SENDER_DOMAIN.replaceAll('.', '\\.')}$`, 'i').test(from.email)) return 'notification de paiement';
  if (/(^|[._-])(no-?reply|do-?not-?reply|mailer-daemon|postmaster|bounce|notifications?)([._+-]|@)/i.test(from.email)) return 'adresse automatique';
  const label = (msg.labelIds || []).find((l) => SKIP_LABELS.includes(l));
  if (label) return `catégorie ${label}`;
  const auto = header(msg, 'Auto-Submitted');
  if (auto && auto.toLowerCase() !== 'no') return 'réponse automatique';
  if (/bulk|junk|list|auto_reply/i.test(header(msg, 'Precedence'))) return 'envoi en masse';
  if (header(msg, 'List-Id') || header(msg, 'List-Unsubscribe')) return 'liste de diffusion';
  if (header(msg, 'X-Autoreply') || header(msg, 'X-Autorespond')) return 'réponse automatique';
  return null;
}

// --- Envoi ----------------------------------------------------------------

const encodeWord = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s).toString('base64')}?=`);

const mimeB64 = (s) => Buffer.from(s, 'utf8').toString('base64').replace(/.{76}/g, '$&\r\n');

// html (facultatif) : e-mail en deux versions, texte et HTML (bouton cliquable).
function buildRaw({ from, to, subject, inReplyTo, references, text, html }) {
  const boundary = `whazia-${Date.now().toString(36)}`;
  const content = html
    ? [`Content-Type: multipart/alternative; boundary="${boundary}"`, '',
      `--${boundary}`, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', mimeB64(text),
      `--${boundary}`, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', mimeB64(html),
      `--${boundary}--`]
    : ['Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', mimeB64(text)];
  const lines = [
    `From: ${encodeWord(`Julie - ${config.COMPANY_NAME}`)} <${from}>`,
    `To: ${to}`,
    `Subject: ${encodeWord(subject)}`,
    ...(inReplyTo ? [`In-Reply-To: ${inReplyTo}`, `References: ${[references, inReplyTo].filter(Boolean).join(' ')}`] : []),
    'MIME-Version: 1.0',
    ...content,
  ];
  return Buffer.from(lines.join('\r\n')).toString('base64url');
}

const canSend = async () => configured() && Boolean(await getSetting('gmail_address'));

// Nouvel e-mail depuis la boîte connectée (alertes à l'équipe).
async function sendPlain({ to, subject, text, html }) {
  const own = await getSetting('gmail_address');
  const raw = buildRaw({ from: own, to, subject, text, html });
  return gmail('/messages/send', { method: 'POST', body: { raw } });
}

// --- Traitement -----------------------------------------------------------

async function record(msg, from, subject, statusValue, detail = null, replyId = null) {
  await db.query(
    `INSERT INTO email_replies (gmail_message_id, thread_id, sender, subject, status, detail, reply_message_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (gmail_message_id) DO NOTHING`,
    [msg.id, msg.threadId, from?.email ?? null, subject?.slice(0, 300) ?? null, statusValue, detail, replyId],
  );
  return statusValue;
}

async function processMessage(id, own) {
  const msg = await gmail(`/messages/${id}?format=full`);
  const from = parseAddress(header(msg, 'From'));
  const subject = header(msg, 'Subject');
  const reason = skipReason(msg, from, own);
  if (reason) return record(msg, from, subject, 'skipped', reason);

  // Fil déjà confié à l'équipe : Julie n'intervient plus.
  const { rows: past } = await db.query(
    'SELECT status, reply_message_id FROM email_replies WHERE thread_id = $1', [msg.threadId],
  );
  if (past.some((r) => r.status === 'human')) return record(msg, from, subject, 'skipped', "fil confié à l'équipe");

  const { rows: [{ n }] } = await db.query(
    `SELECT count(*)::int AS n FROM email_replies
     WHERE sender = $1 AND status IN ('replied', 'human') AND created_at > now() - interval '1 day'`, [from.email],
  );
  if (n >= MAX_REPLIES_PER_SENDER_DAY) return record(msg, from, subject, 'skipped', 'trop de messages de cet expéditeur');

  const thread = await gmail(`/threads/${msg.threadId}?format=full`);
  const messages = (thread.messages || []).filter((m) => !(m.labelIds || []).includes('DRAFT'));
  const idx = messages.findIndex((m) => m.id === msg.id);
  const juliesReplies = new Set(past.map((r) => r.reply_message_id).filter(Boolean));
  const later = messages.slice(idx + 1);
  if (later.some((m) => parseAddress(header(m, 'From')).email === own)) {
    return record(msg, from, subject, 'skipped', 'déjà répondu');
  }
  // Un message plus récent attend dans le fil : Julie répondra à celui-là, avec tout le contexte.
  if (later.length) return record(msg, from, subject, 'skipped', 'message plus récent dans le fil');
  const earlier = messages.slice(0, idx + 1);
  // Un membre de l'équipe a déjà répondu à la main dans ce fil : on le laisse faire.
  if (earlier.some((m) => parseAddress(header(m, 'From')).email === own && !juliesReplies.has(m.id))) {
    return record(msg, from, subject, 'skipped', "l'équipe suit ce fil");
  }

  const history = [];
  for (const m of earlier.slice(-12)) {
    const mine = parseAddress(header(m, 'From')).email === own;
    let content = bodyText(m);
    if (!mine && m.id === earlier[0].id && header(m, 'Subject')) content = `Objet : ${header(m, 'Subject')}\n\n${content}`;
    if (!mine && from.name && m.id === msg.id) content = `(Expéditeur : ${from.name})\n${content}`;
    if (!content) continue;
    const role = mine ? 'assistant' : 'user';
    const last = history[history.length - 1];
    if (last && last.role === role) last.content += `\n\n${content}`;
    else history.push({ role, content });
  }
  if (!history.length || history[history.length - 1].role !== 'user') return record(msg, from, subject, 'skipped', 'message vide');

  let reply = await sales.salesReply(history, { channel: 'email' });
  if (!reply || reply.includes(sales.NO_REPLY_TAG)) return record(msg, from, subject, 'skipped', 'aucune réponse nécessaire');
  const human = reply.includes(sales.HUMAN_TAG);
  reply = reply.replaceAll(sales.HUMAN_TAG, '').trim();

  const raw = buildRaw({
    from: own,
    to: from.email,
    subject: /^re\s*:/i.test(subject) ? subject : `Re: ${subject || 'Votre message'}`,
    inReplyTo: header(msg, 'Message-ID') || header(msg, 'Message-Id'),
    references: header(msg, 'References'),
    text: reply,
  });
  const sent = await gmail('/messages/send', { method: 'POST', body: { raw, threadId: msg.threadId } });
  if (human) {
    // Étoile + non lu : l'équipe voit tout de suite les fils à reprendre.
    await gmail(`/threads/${msg.threadId}/modify`, { method: 'POST', body: { addLabelIds: ['STARRED', 'UNREAD'] } })
      .catch((err) => logger.warn({ err }, 'étoile Gmail non posée'));
    await alerts.emailHandoff({ sender: from.email, subject, lastMessage: history[history.length - 1].content });
  }
  return record(msg, from, subject, human ? 'human' : 'replied', null, sent.id);
}

// Lit les nouveaux e-mails reçus depuis la connexion et y répond.
async function pollInbox() {
  if (!configured()) return { skipped: 'non configuré' };
  const [own, connectedAt] = await Promise.all([getSetting('gmail_address'), getSetting('gmail_connected_at')]);
  if (!own) return { skipped: 'non connecté' };
  if (config.GMAIL_DAILY_LIMIT > 0) {
    const { rows: [{ n }] } = await db.query(
      `SELECT count(*)::int AS n FROM email_replies WHERE status IN ('replied','human') AND created_at > now() - interval '1 day'`,
    );
    if (n >= config.GMAIL_DAILY_LIMIT) return { skipped: 'limite quotidienne atteinte' };
  }

  const client = await db.pool.connect();
  const out = { replied: 0, human: 0, skipped: 0, error: 0 };
  try {
    const { rows: [lock] } = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK_ID]);
    if (!lock.ok) return { skipped: 'déjà en cours' };
    try {
      const after = Math.floor(new Date(connectedAt).getTime() / 1000);
      const q = encodeURIComponent(`in:inbox -from:me after:${after}`);
      const list = await gmail(`/messages?q=${q}&maxResults=50`);
      const ids = (list.messages || []).map((m) => m.id);
      if (!ids.length) return out;
      const { rows } = await db.query('SELECT gmail_message_id FROM email_replies WHERE gmail_message_id = ANY($1)', [ids]);
      const done = new Set(rows.map((r) => r.gmail_message_id));
      // Du plus ancien au plus récent.
      const todo = ids.filter((id) => !done.has(id)).reverse().slice(0, MAX_PER_RUN);
      for (const id of todo) {
        try {
          out[await processMessage(id, own)] += 1;
        } catch (err) {
          logger.error({ err, id }, 'e-mail non traité par Julie');
          out.error += 1;
        }
      }
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]).catch(() => {});
    }
  } finally {
    client.release();
  }
  return out;
}

module.exports = {
  gmail, header, getSetting, configured, canSend, sendPlain, status, authUrl, handleCallback, disconnect, pollInbox, bodyText, skipReason, parseAddress,
  _reset: () => { accessCache = null; },
};
