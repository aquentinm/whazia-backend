const crypto = require('node:crypto');
const config = require('../config');
const db = require('../db/pool');

// Lien signé « Rendre la main à Julie » (alerte de transfert par e-mail) :
// conversation + jeton à usage unique + date d'expiration, signés par HMAC (JWT_SECRET).
const TTL_DAYS = 7;
const PREFIX = '/rendre-la-main/';

const sign = (data) => crypto.createHmac('sha256', `handback:${config.JWT_SECRET}`).update(data).digest('base64url');

// Nouveau jeton pour cette conversation (l'ancien lien cesse de marcher).
async function create(conversationId, now = Date.now()) {
  const nonce = crypto.randomBytes(16).toString('base64url');
  await db.query('UPDATE conversations SET handback_nonce = $2 WHERE id = $1', [conversationId, nonce]);
  const data = `${conversationId}.${nonce}.${Math.floor(now / 1000) + TTL_DAYS * 86400}`;
  return `${PREFIX}${data}.${sign(data)}`;
}

// { id, nonce } si la signature est bonne et le lien pas expiré ; sinon { error }.
function verify(token, now = Date.now()) {
  const parts = String(token || '').split('.');
  if (parts.length !== 4) return { error: 'invalid' };
  const [id, nonce, exp, mac] = parts;
  const expected = Buffer.from(sign(`${id}.${nonce}.${exp}`));
  const given = Buffer.from(mac);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return { error: 'invalid' };
  if (!/^\d+$/.test(exp) || Number(exp) * 1000 < now) return { error: 'expired' };
  return { id, nonce };
}

// Lecture sans effet (page de confirmation).
async function find(token, now = Date.now()) {
  const v = verify(token, now);
  if (v.error) return v;
  const { rows: [c] } = await db.query(
    'SELECT id, customer_wa_id, customer_name, status, handback_nonce FROM conversations WHERE id = $1', [v.id],
  );
  if (!c || c.handback_nonce !== v.nonce || c.status !== 'human') return { error: 'used', conversation: c };
  return { conversation: c };
}

// Rend la main à l'IA, une seule fois.
async function use(token, now = Date.now()) {
  const v = verify(token, now);
  if (v.error) return v;
  const { rows: [c] } = await db.query(
    `UPDATE conversations SET status = 'ai', escalation_reason = NULL, handback_nonce = NULL
     WHERE id = $1 AND handback_nonce = $2 AND status = 'human'
     RETURNING id, customer_wa_id, customer_name`, [v.id, v.nonce],
  );
  if (!c) return { error: 'used' };
  return { conversation: c };
}

module.exports = { create, verify, find, use, PREFIX, TTL_DAYS };
