const express = require('express');
const { z } = require('zod');
const { rateLimit } = require('express-rate-limit');
const config = require('../config');
const logger = require('../logger');
const { validate } = require('../middleware/validate');
const jwt = require('jsonwebtoken');
const db = require('../db/pool');
const billing = require('../services/billing');
const { salesReply, fcfa } = require('../services/sales-assistant');

// Route publique : chat avec Julie depuis la page d'accueil. Chaque appel coûte,
// donc limite par IP et plafond quotidien global.
const router = express.Router();

const UNAVAILABLE = "Julie n'est pas disponible pour le moment. Vous pouvez démarrer l'essai gratuit ou consulter la FAQ de la page.";

const perIp = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: config.SALES_CHAT_PER_IP_HOUR,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Vous avez envoyé beaucoup de messages. Réessayez dans un moment.' },
});

let day = '';
let usedToday = 0;
function dailyBudget(_req, res, next) {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== day) { day = today; usedToday = 0; }
  if (config.SALES_CHAT_DAILY_LIMIT && usedToday >= config.SALES_CHAT_DAILY_LIMIT) {
    return res.status(429).json({ error: UNAVAILABLE });
  }
  usedToday += 1;
  return next();
}
const resetDailyBudget = () => { usedToday = 0; };

const schema = z.object({
  messages: z.array(z.object({
    role: z.enum(['user', 'assistant']),
    content: z.string().trim().min(1).max(1000),
  })).min(1).max(30),
});

// Marchand connecté (jeton facultatif) : Julie passe en mode aide, avec l'état de son compte.
function optionalMerchant(req) {
  const [scheme, token] = (req.headers.authorization || '').split(' ');
  if (scheme !== 'Bearer' || !token) return null;
  try { return jwt.verify(token, config.JWT_SECRET).sub; } catch { return null; }
}

const fmtDay = (d) => new Date(d).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long' });

async function merchantContext(merchantId) {
  const { rows: [m] } = await db.query('SELECT name FROM merchants WHERE id = $1', [merchantId]);
  if (!m) return null;
  const [state, agent, counts, numbers, pending] = await Promise.all([
    billing.getState(merchantId),
    db.query('SELECT name, enabled, length(instructions) AS len FROM agents WHERE merchant_id = $1', [merchantId]),
    db.query(`SELECT (SELECT count(*) FROM knowledge_items WHERE merchant_id = $1)::int AS knowledge,
                     (SELECT count(*) FROM products WHERE merchant_id = $1)::int AS products,
                     (SELECT count(*) FROM conversations WHERE merchant_id = $1 AND status = 'human')::int AS human`, [merchantId]),
    db.query('SELECT display_phone_number FROM whatsapp_numbers WHERE merchant_id = $1', [merchantId]),
    db.query("SELECT plan, amount FROM payments WHERE merchant_id = $1 AND status = 'pending' ORDER BY created_at DESC LIMIT 1", [merchantId]),
  ]);
  const a = agent.rows[0];
  const c = counts.rows[0];
  const subscription = {
    trialing: `essai gratuit jusqu'au ${fmtDay(state.trial_ends_at)}`,
    trial_ended: "essai terminé : l'agent ne répond plus aux nouveaux clients tant qu'aucune formule n'est payée",
    active: `formule ${state.plan?.name} active jusqu'au ${fmtDay(state.paid_until)}`,
    past_due: `formule ${state.plan?.name} expirée le ${fmtDay(state.paid_until)}, délai de grâce jusqu'au ${fmtDay(state.grace_ends_at)} : à renouveler`,
    expired: "formule expirée : l'agent ne répond plus tant qu'elle n'est pas renouvelée",
  }[state.status];
  const p = pending.rows[0];
  return {
    shop: m.name,
    subscription,
    usage: `${state.usage.used} sur ${state.usage.included}`,
    pending: p ? `oui, ${fcfa(Number(p.amount))}` : 'non',
    agent: a ? `prénom « ${a.name} », ${a.enabled ? 'répond automatiquement' : 'coupé'}, consignes ${a.len > 30 ? 'rédigées' : 'pas encore rédigées'}` : 'non configuré',
    knowledge: c.knowledge ? `${c.knowledge} sujet(s)` : 'aucune',
    products: c.products ? `${c.products} produit(s)` : 'aucun',
    number: numbers.rows.length ? `connecté (${numbers.rows.map((n) => n.display_phone_number || 'numéro').join(', ')})` : 'pas encore connecté',
    human: c.human ? String(c.human) : '0',
  };
}

router.post('/', perIp, dailyBudget, validate(schema), async (req, res) => {
  if (!process.env.ANTHROPIC_API_KEY && config.NODE_ENV !== 'test') {
    return res.status(503).json({ error: UNAVAILABLE });
  }
  try {
    const merchantId = optionalMerchant(req);
    const context = merchantId ? await merchantContext(merchantId).catch((err) => {
      logger.warn({ err }, 'Julie : état du compte indisponible');
      return {};
    }) : null;
    const reply = await salesReply(req.body.messages, context ? { channel: 'support', context } : {});
    if (!reply) return res.status(503).json({ error: UNAVAILABLE });
    return res.json({ reply });
  } catch (err) {
    logger.error({ err }, 'Julie : échec de la réponse');
    return res.status(503).json({ error: UNAVAILABLE });
  }
});

module.exports = router;
module.exports.resetDailyBudget = resetDailyBudget;
