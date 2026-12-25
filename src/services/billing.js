const crypto = require('node:crypto');
const db = require('../db/pool');
const config = require('../config');
const logger = require('../logger');
const { HttpError } = require('../lib/http-error');
const payments = require('./payments');
const { PLANS, findPlan } = require('./billing-plans');

const DAY = 24 * 3600 * 1000;
const CYCLE = 30 * DAY;
// Une même conversation n'est comptée qu'une fois par tranche de 24 h.
const CONVERSATION_WINDOW = DAY;

const publicPlans = () => Object.values(PLANS).map((p) => ({ ...p, overage_price: config.OVERAGE_PRICE }));

function cycleAt(anchor, at) {
  const k = Math.max(0, Math.floor((at - anchor) / CYCLE));
  const start = new Date(anchor.getTime() + k * CYCLE);
  return { start, end: new Date(start.getTime() + CYCLE) };
}

async function ensureSubscription(merchantId, q = db) {
  await q.query(
    `INSERT INTO subscriptions (merchant_id, trial_ends_at) VALUES ($1, now() + make_interval(days => $2))
     ON CONFLICT (merchant_id) DO NOTHING`,
    [merchantId, config.TRIAL_DAYS],
  );
}

async function countUsage(merchantId, from, to, q = db) {
  const { rows: [r] } = await q.query(
    `SELECT count(*)::int AS n FROM usage_events
     WHERE merchant_id = $1 AND created_at >= $2 AND ($3::timestamptz IS NULL OR created_at < $3)`,
    [merchantId, from, to],
  );
  return r.n;
}

// Dépassements des cycles terminés et pas encore facturés (et du cycle en
// cours si l'abonnement a expiré : plus rien ne peut s'y ajouter).
// overage_billed_until tombe toujours sur un début de cycle.
async function unbilledOverage(sub, now, expired, q = db) {
  if (!sub.cycle_anchor) return { units: 0, until: null };
  const plan = findPlan(sub.plan);
  const current = cycleAt(new Date(sub.cycle_anchor), now);
  const until = expired ? now : current.start;
  let cursor = new Date(sub.overage_billed_until || sub.cycle_anchor);
  let units = 0;
  for (let i = 0; cursor < until && i < 36; i += 1) {
    const end = new Date(Math.min(cursor.getTime() + CYCLE, until.getTime()));
    units += Math.max(0, (await countUsage(sub.merchant_id, cursor, end, q)) - plan.conversations);
    cursor = new Date(cursor.getTime() + CYCLE);
  }
  return { units, until };
}

// État de l'abonnement, calculé à la volée (aucune tâche planifiée nécessaire).
async function getState(merchantId, now = new Date(), q = db) {
  await ensureSubscription(merchantId, q);
  const { rows: [sub] } = await q.query('SELECT * FROM subscriptions WHERE merchant_id = $1', [merchantId]);

  if (!sub.paid_until) {
    // Jamais plus de TRIAL_DAYS jours après l'inscription, quelle que soit la date enregistrée.
    const trialEnds = new Date(Math.min(
      new Date(sub.trial_ends_at).getTime(),
      new Date(sub.created_at).getTime() + config.TRIAL_DAYS * DAY,
    ));
    const used = await countUsage(merchantId, sub.created_at, null, q);
    const timeLeft = now < trialEnds;
    const quotaLeft = used < config.TRIAL_CONVERSATIONS;
    return {
      status: timeLeft && quotaLeft ? 'trialing' : 'trial_ended',
      plan: null,
      trial_ends_at: trialEnds,
      paid_until: null,
      usage: {
        used, included: config.TRIAL_CONVERSATIONS, overage: 0, period_start: sub.created_at, period_end: trialEnds,
      },
      alert: !timeLeft ? 'trial_ended' : !quotaLeft ? 'trial_quota_reached'
        : trialEnds - now < DAY ? 'trial_ending'
          : used >= 0.8 * config.TRIAL_CONVERSATIONS ? 'near_quota' : null,
      can_start_conversation: timeLeft && quotaLeft,
      can_continue_conversation: timeLeft,
      overage_due: { units: 0, amount: 0 },
      _sub: sub,
    };
  }

  const plan = findPlan(sub.plan);
  const paidUntil = new Date(sub.paid_until);
  const graceEnd = new Date(paidUntil.getTime() + config.GRACE_DAYS * DAY);
  const status = now < paidUntil ? 'active' : now < graceEnd ? 'past_due' : 'expired';
  const cycle = cycleAt(new Date(sub.cycle_anchor), now);
  const used = await countUsage(merchantId, cycle.start, cycle.end, q);
  const overage = Math.max(0, used - plan.conversations);
  const due = await unbilledOverage(sub, now, status === 'expired', q);
  const running = status !== 'expired';
  // Activé sur capture, argent pas encore contrôlé : nouvelles conversations plafonnées.
  const { rows: [probation] } = await q.query(
    `SELECT completed_at, probation_until FROM payments
     WHERE merchant_id = $1 AND proof_status = 'accepted' AND probation_until > $2 ORDER BY completed_at DESC LIMIT 1`,
    [merchantId, now],
  );
  const probationLimit = Math.ceil((plan.conversations * config.PROBATION_QUOTA_PERCENT) / 100);
  const held = Boolean(probation) && (await countUsage(merchantId, probation.completed_at, null, q)) >= probationLimit;
  let alert = null;
  if (status === 'expired') alert = 'expired';
  else if (status === 'past_due') alert = 'past_due';
  else if (paidUntil - now < DAY) alert = 'renew_tomorrow';
  else if (held) alert = 'probation_quota';
  else if (overage > 0) alert = 'over_quota';
  else if (used >= 0.8 * plan.conversations) alert = 'near_quota';
  else if (paidUntil - now < 5 * DAY) alert = 'renew_soon';
  return {
    status,
    plan: { ...plan, overage_price: config.OVERAGE_PRICE },
    trial_ends_at: new Date(sub.trial_ends_at),
    paid_until: paidUntil,
    grace_ends_at: graceEnd,
    usage: { used, included: plan.conversations, overage, period_start: cycle.start, period_end: cycle.end },
    alert,
    // Au-delà du quota, l'agent continue : le dépassement est facturé au renouvellement.
    can_start_conversation: running && !held,
    can_continue_conversation: running,
    overage_due: { units: due.units, amount: due.units * config.OVERAGE_PRICE },
    _sub: sub,
    _overageUntil: due.until,
  };
}

const publicState = ({ _sub, _overageUntil, ...s }) => s;

// Appelé avant chaque réponse de l'agent. Compte la conversation si elle est
// nouvelle (pas d'usage sur les dernières 24 h) et dit si l'agent peut répondre.
async function authorizeAgentReply(merchantId, conversationId, now = new Date()) {
  const state = await getState(merchantId, now);
  const { rows } = await db.query(
    'SELECT 1 FROM usage_events WHERE conversation_id = $1 AND created_at > $2 LIMIT 1',
    [conversationId, new Date(now.getTime() - CONVERSATION_WINDOW)],
  );
  if (rows.length) return { allowed: state.can_continue_conversation, state };
  if (!state.can_start_conversation) return { allowed: false, state };
  await db.query('INSERT INTO usage_events (merchant_id, conversation_id) VALUES ($1,$2)', [merchantId, conversationId]);
  return { allowed: true, state };
}

function newReference() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(6);
  return `WZ-${[...bytes].map((b) => alphabet[b % alphabet.length]).join('')}`;
}

const PAYMENT_FIELDS = `id, reference, plan, months, plan_amount, overage_units, overage_amount, amount, currency,
  provider, provider_ref, checkout_url, phone, operator, status, failure_reason,
  proof_status, created_at, completed_at`;

// Crée un paiement (formule × mois + dépassements non facturés) et le lance chez le prestataire.
async function createPayment({
  merchantId, planId, months = 1, phone = null, operator = null, provider = payments.current(), note = null,
  amountOverride = null, customer = null, now = new Date(),
}) {
  const plan = PLANS[planId];
  if (!plan) throw new HttpError(400, 'Formule inconnue');
  const state = await getState(merchantId, now);
  // Lien de paiement à montant fixe (GoesPay) : un mois, le dépassement reste dû à part.
  if (provider.fixedAmount && amountOverride === null) {
    months = 1;
    state.overage_due = { units: 0, amount: 0 };
    state._overageUntil = null;
  }
  const planAmount = plan.price * months;
  const amount = amountOverride ?? planAmount + state.overage_due.amount;
  const { rows: [payment] } = await db.query(
    `INSERT INTO payments (merchant_id, reference, plan, months, plan_amount, overage_units, overage_amount, amount,
       overage_until, provider, phone, operator, note)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
    [merchantId, newReference(), plan.id, months, planAmount, state.overage_due.units, state.overage_due.amount,
      amount, state._overageUntil ?? null, provider.name, phone, operator, note],
  );
  if (amountOverride !== null) return payment;

  let result;
  try {
    result = await provider.initiate({ payment, phone, operator, customer });
  } catch (err) {
    logger.error({ err: err.message, paymentId: payment.id }, 'paiement : initiation échouée');
    result = {
      status: 'failed',
      failureReason: err.userMessage
        ? `Paiement refusé par ${provider.name === 'chariow' ? 'Chariow' : 'le prestataire'} : ${err.userMessage}`
        : 'Le service de paiement est indisponible, réessayez plus tard.',
    };
  }
  const { rows: [updated] } = await db.query(
    `UPDATE payments SET status = $2, provider_ref = COALESCE($3, provider_ref), failure_reason = $4,
       checkout_url = $5, provider_product = $6
     WHERE id = $1 RETURNING *`,
    [payment.id, result.status, result.providerRef ?? null, result.failureReason ?? null, result.checkoutUrl ?? null,
      result.providerProduct ?? null],
  );
  return { ...updated, instructions: result.instructions ?? null };
}

// Applique un paiement reçu : prolonge l'abonnement. Idempotent.
// client : transaction déjà ouverte par l'appelant.
async function completePayment(paymentId, { providerRef = null, note = null, now = new Date(), client: tx = null } = {}) {
  const run = tx ? (fn) => fn(tx) : (fn) => db.withTransaction(fn);
  return run(async (client) => {
    const { rows: [p] } = await client.query('SELECT * FROM payments WHERE id = $1 FOR UPDATE', [paymentId]);
    if (!p) return null;
    if (p.status === 'completed') return p;
    const { rows: [sub] } = await client.query(
      'SELECT * FROM subscriptions WHERE merchant_id = $1 FOR UPDATE', [p.merchant_id],
    );
    const length = p.months * CYCLE;
    const paidUntil = sub.paid_until ? new Date(sub.paid_until) : null;
    const lapsed = !paidUntil || now >= new Date(paidUntil.getTime() + config.GRACE_DAYS * DAY);
    if (lapsed) {
      // Premier paiement ou retour après expiration : nouveau cycle à partir d'aujourd'hui.
      await client.query(
        `UPDATE subscriptions SET plan = $2, cycle_anchor = $3, paid_until = $4, overage_billed_until = $3,
           updated_at = now() WHERE merchant_id = $1`,
        [p.merchant_id, p.plan, now, new Date(now.getTime() + length)],
      );
    } else if (findPlan(sub.plan)?.legacy && !findPlan(p.plan)?.legacy) {
      // Passage d'une ancienne formule à une formule en vente : nouveau cycle, pour ne pas
      // compter en dépassement les conversations couvertes par l'ancien quota.
      await client.query(
        `UPDATE subscriptions SET plan = $2, cycle_anchor = $3, paid_until = $4, overage_billed_until = $3,
           updated_at = now() WHERE merchant_id = $1`,
        [p.merchant_id, p.plan, now, new Date(paidUntil.getTime() + length)],
      );
    } else {
      await client.query(
        `UPDATE subscriptions SET plan = $2, paid_until = $3,
           overage_billed_until = GREATEST(COALESCE(overage_billed_until, cycle_anchor), COALESCE($4, cycle_anchor)),
           updated_at = now() WHERE merchant_id = $1`,
        [p.merchant_id, p.plan, new Date(paidUntil.getTime() + length), p.overage_until],
      );
    }
    const { rows: [done] } = await client.query(
      `UPDATE payments SET status = 'completed', completed_at = $2, failure_reason = NULL,
         provider_ref = COALESCE($3, provider_ref), note = COALESCE($4, note), previous_sub = $5
       WHERE id = $1 RETURNING *`,
      [paymentId, now, providerRef, note, sub],
    );
    logger.info({ paymentId, merchantId: p.merchant_id, plan: p.plan, amount: p.amount }, 'abonnement prolongé');
    return done;
  });
}

async function failPayment(paymentId, reason) {
  const { rows: [p] } = await db.query(
    `UPDATE payments SET status = 'failed', failure_reason = $2 WHERE id = $1 AND status = 'pending' RETURNING *`,
    [paymentId, reason],
  );
  return p || null;
}

// Interroge le prestataire pour un paiement en attente (ne fait jamais confiance au seul callback).
// anyStatus : une vente échouée ou abandonnée peut aboutir plus tard (Chariow).
// throwOnError : laisse remonter l'erreur pour que le webhook soit renvoyé.
async function refreshPayment(payment, { anyStatus = false, throwOnError = false } = {}) {
  if (payment.status === 'completed' || (!anyStatus && payment.status !== 'pending')) return payment;
  const provider = payments.byName(payment.provider);
  if (!provider?.fetchStatus) return payment;
  let res;
  try {
    res = await provider.fetchStatus(payment);
  } catch (err) {
    logger.warn({ err: err.message, paymentId: payment.id }, 'paiement : statut indisponible');
    if (throwOnError) throw err;
    return payment;
  }
  if (res.status === 'completed') return completePayment(payment.id, { providerRef: res.providerRef });
  if (res.status === 'failed') return (await failPayment(payment.id, res.failureReason || 'Paiement refusé')) || payment;
  return payment;
}

// Relit les ventes Chariow récentes sans attendre le Pulse (absent, désactivé ou perdu).
// Une vente échouée, abandonnée ou remplacée par une autre peut encore être payée.
// Filet de sécurité si un rappel du prestataire se perd (chariow, openpay).
async function syncPayments(provider) {
  const { rows } = await db.query(
    `SELECT * FROM payments WHERE provider = $1 AND provider_ref IS NOT NULL
       AND status <> 'completed' AND created_at > now() - interval '24 hours'
     ORDER BY created_at DESC LIMIT 40`,
    [provider],
  );
  for (const p of rows) await refreshPayment(p, { anyStatus: true });
}

module.exports = {
  syncPayments,
  PLANS,
  publicPlans,
  getState,
  publicState,
  authorizeAgentReply,
  createPayment,
  completePayment,
  failPayment,
  refreshPayment,
  ensureSubscription,
  PAYMENT_FIELDS,
  CYCLE,
  DAY,
};
