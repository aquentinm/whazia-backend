const db = require('../db/pool');
const config = require('../config');
const logger = require('../logger');
const billing = require('./billing');
const gmail = require('./gmail');
const alerts = require('./alerts');

// Voie coupée par défaut (GOESPAY_DEPOSITS_ARE_SALES) : aucune vente par lien n'a encore montré quel
// e-mail GoesPay envoie, et un « Deposit » peut être une simple recharge du portefeuille.
// Une fois activée, l'e-mail est rapproché du paiement en attente et active l'abonnement ;
// plusieurs clients possibles = rien n'est activé, la capture du reçu les départage.

const LOCK_ID = 727276; // partagé avec payment-proof : un seul rapprochement à la fois
const MAX_PER_RUN = 10;

// Seul e-mail d'encaissement connu : « Deposit successfully completed », avec numéro de dépôt et montant
// crédité, sans nom ni numéro de client. GoesPay envoie aussi ses codes de connexion depuis la même
// adresse : la recherche vise cet objet précis, les autres messages ne sont pas ouverts.
const SUBJECT = 'Deposit successfully completed';
function parseDeposit(content) {
  const id = content.match(/\bdeposit\s+#(\d+)/i)?.[1];
  const credit = content.match(/credited your wallet with\s+([\d\s.,]+?)\s*(?:XOF|XAF|FCFA)\b/i)?.[1];
  if (!id || !credit || !/successfully\s+completed/i.test(content)) return null;
  const amount = Number(credit.replace(/[.,]\d{2}$/, '').replace(/[\s.,]/g, ''));
  return Number.isInteger(amount) && amount > 0 ? { reference: id, amount } : null;
}

// L'adresse d'expéditeur se falsifie : seule compte la signature DKIM, contrôlée par Gmail à la
// réception (premier en-tête Authentication-Results). Elle reste valable après un transfert automatique.
function authenticated(msg) {
  const domain = config.GOESPAY_SENDER_DOMAIN.toLowerCase();
  const from = gmail.parseAddress(gmail.header(msg, 'From')).email.split('@').pop();
  if (from !== domain && !from.endsWith(`.${domain}`)) return false;
  const [server, ...results] = gmail.header(msg, 'Authentication-Results').toLowerCase().split(';');
  if (gmail.header(msg, 'Subject').trim() !== SUBJECT) return false;
  if (server.trim() !== 'mx.google.com') return false;
  return results.some((r) => {
    const signer = r.match(/^\s*dkim=pass\b.*?\bheader\.(?:i=[^\s@]*@|d=)([a-z0-9.-]+)/s)?.[1];
    return signer === domain || Boolean(signer?.endsWith(`.${domain}`));
  });
}

// La voie des notifications est en service dès qu'un premier encaissement authentifié a été lu.
async function active(q = db) {
  if (!config.GOESPAY_DEPOSITS_ARE_SALES) return false;
  const { rows } = await q.query("SELECT 1 FROM payment_notices WHERE status IN ('matched','unmatched') LIMIT 1");
  return rows.length > 0;
}

// Paiement correspondant à la notification : { payment } ou { reason }.
async function findPayment(notice, q) {
  const { rows: used } = await q.query("SELECT 1 FROM payment_notices WHERE reference = $1 AND status = 'matched'", [notice.reference]);
  if (used.length) return { reason: 'transaction déjà utilisée' };
  const { rows } = await q.query(
    `SELECT * FROM payments
     WHERE amount = $1 AND provider IN ('goespay','manual')
       AND (status = 'pending' OR (status = 'completed' AND proof_status = 'accepted'))
       AND created_at BETWEEN $2::timestamptz - interval '3 days' AND $2::timestamptz + interval '2 minutes'`,
    [notice.amount, notice.received_at],
  );
  if (!rows.length) return { reason: 'aucun paiement en attente de ce montant' };
  // La même référence sur une capture d'abord ; sinon un seul client doit correspondre.
  const same = rows.filter((p) => p.proof_ref === notice.reference);
  if (same.length) return same.length === 1 ? { payment: same[0] } : { reason: 'plusieurs clients possibles' };
  // Un reçu envoyé avec une autre référence concerne une autre transaction.
  const open = rows.filter((p) => !p.proof_ref);
  if (open.length !== 1) return { reason: open.length ? 'plusieurs clients possibles' : 'aucun paiement correspondant' };
  return { payment: open[0] };
}

// Argent reçu : abonnement activé, ou plafond de contrôle levé s'il l'était déjà sur capture.
async function settle(payment, notice, q) {
  if (payment.status === 'pending') {
    await billing.completePayment(payment.id, { providerRef: notice.reference, note: 'confirmé par notification GoesPay', client: q });
  }
  await q.query(
    `UPDATE payments SET proof_status = CASE WHEN proof_status IS NULL THEN NULL ELSE 'verified' END, probation_until = NULL WHERE id = $1`,
    [payment.id],
  );
}

const withLock = (fn) => db.withTransaction(async (c) => {
  await c.query('SELECT pg_advisory_xact_lock($1)', [LOCK_ID]);
  return fn(c);
});

const save = (id, n, q = db) => q.query(
  `INSERT INTO payment_notices (gmail_message_id, status, detail, amount, reference, received_at, payment_id)
   VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (gmail_message_id) DO NOTHING`,
  [id, n.status, n.detail ?? null, n.amount ?? null, n.reference ?? null, n.received_at, n.payment_id ?? null],
);

async function processNotice(id) {
  const msg = await gmail.gmail(`/messages/${id}?format=full`);
  const received_at = new Date(Number(msg.internalDate));
  if (!authenticated(msg)) {
    await save(id, { status: 'unauthenticated', detail: 'signature GoesPay absente', received_at });
    return 'unauthenticated';
  }
  const deposit = parseDeposit(gmail.bodyText(msg));
  if (!deposit) {
    await save(id, { status: 'ignored', detail: 'format inconnu', received_at });
    return 'ignored';
  }
  const notice = { ...deposit, received_at };
  const result = await withLock(async (c) => {
    const { payment, reason } = await findPayment(notice, c);
    if (payment) await settle(payment, notice, c);
    await save(id, { ...notice, status: payment ? 'matched' : 'unmatched', detail: reason, payment_id: payment?.id }, c);
    return { payment, reason };
  });
  if (!result.payment && result.reason !== 'transaction déjà utilisée') {
    await alerts.unmatchedPayment({ notice, reason: result.reason })
      .catch((err) => logger.error({ err: err.message, id }, 'alerte de paiement non envoyée'));
  }
  return result.payment ? 'matched' : 'unmatched';
}

// Capture envoyée après la notification : retrouve l'encaissement qu'elle décrit.
// ref vient d'un reçu déjà jugé cohérent (montant, date, bénéficiaire).
async function claimNotice({ payment, ref }, q) {
  const { rows } = await q.query(
    `SELECT * FROM payment_notices WHERE status = 'unmatched' AND amount = $1
       AND received_at BETWEEN $2::timestamptz - interval '2 minutes' AND $2::timestamptz + interval '3 days'`,
    [payment.amount, payment.created_at],
  );
  const found = rows.filter((n) => n.reference === ref);
  if (found.length !== 1) return null;
  await q.query("UPDATE payment_notices SET status = 'matched', detail = NULL, payment_id = $2 WHERE gmail_message_id = $1",
    [found[0].gmail_message_id, payment.id]);
  return found[0];
}

async function pollNotices() {
  if (!config.GOESPAY_DEPOSITS_ARE_SALES) return { skipped: 'dépôts GoesPay non utilisés comme preuve' };
  if (!(await gmail.canSend())) return { skipped: 'Gmail non connecté' };
  const connectedAt = new Date(await gmail.getSetting('gmail_connected_at')).getTime();
  const after = Math.floor(Math.max(connectedAt, Date.now() - 7 * billing.DAY) / 1000);
  const q = encodeURIComponent(`from:${config.GOESPAY_SENDER_DOMAIN} subject:"${SUBJECT}" after:${after}`);
  const list = await gmail.gmail(`/messages?q=${q}&maxResults=100`);
  const ids = (list.messages || []).map((m) => m.id);
  const { rows } = await db.query('SELECT gmail_message_id FROM payment_notices WHERE gmail_message_id = ANY($1)', [ids]);
  const done = new Set(rows.map((r) => r.gmail_message_id));
  const out = { matched: 0, unmatched: 0, ignored: 0, unauthenticated: 0, error: 0 };
  for (const id of ids.filter((i) => !done.has(i)).reverse().slice(0, MAX_PER_RUN)) {
    try {
      out[await processNotice(id)] += 1;
    } catch (err) {
      logger.error({ err: err.message, id }, 'notification GoesPay non traitée');
      out.error += 1;
    }
  }
  return out;
}

async function status() {
  const { rows } = await db.query(
    `SELECT n.status, n.detail, n.amount, n.reference, n.received_at, m.name AS merchant_name
     FROM payment_notices n LEFT JOIN payments p ON p.id = n.payment_id LEFT JOIN merchants m ON m.id = p.merchant_id
     ORDER BY n.received_at DESC LIMIT 15`,
  );
  return { active: await active(), recent: rows };
}

module.exports = { pollNotices, processNotice, claimNotice, authenticated, parseDeposit, active, status };
