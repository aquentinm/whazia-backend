const express = require('express');
const { z } = require('zod');
const { rateLimit } = require('express-rate-limit');
const config = require('../config');
const db = require('../db/pool');
const logger = require('../logger');
const { validate } = require('../middleware/validate');
const setup = require('../services/setup-assistant');
const { PLANS } = require('../services/billing-plans');

// « Configurer mon agent » : entretien avec Julie, brouillon rédigé par Julien,
// puis enregistrement après relecture par le marchand. La saisie manuelle des
// sections 1 à 3 reste inchangée.
const router = express.Router();

const perMerchant = (limit) => rateLimit({
  windowMs: 60 * 60 * 1000,
  limit,
  keyGenerator: (req) => req.merchantId,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Vous avez envoyé beaucoup de demandes. Réessayez dans un moment.' },
});

// Le gestionnaire d'erreurs masque les 5xx : les indisponibilités sont renvoyées ici.
const unavailable = (res, error) => res.status(503).json({ error });
const NO_KEY = "Julie n'est pas disponible pour le moment. Vous pouvez remplir les sections ci-dessous à la main.";
const JULIE_DOWN = "Julie n'arrive pas à répondre. Réessayez dans un instant.";
const noKey = () => !process.env.ANTHROPIC_API_KEY && config.NODE_ENV !== 'test';

const getMerchant = async (id) => (await db.query('SELECT id, name, sector FROM merchants WHERE id = $1', [id])).rows[0];

const messagesSchema = z.array(z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string().trim().min(1).max(4000),
})).max(80);

router.post('/chat', perMerchant(120), validate(z.object({ messages: messagesSchema.min(1) })), async (req, res) => {
  if (noKey()) return unavailable(res, NO_KEY);
  let out;
  try {
    out = await setup.setupReply(req.body.messages, { merchant: await getMerchant(req.merchantId) });
  } catch (err) {
    logger.error({ err }, 'Julie (configuration) : échec de la réponse');
    return unavailable(res, JULIE_DOWN);
  }
  if (!out) return unavailable(res, JULIE_DOWN);
  const plan = out.dossier && PLANS[out.dossier.formule_recommandee];
  return res.json({
    reply: out.reply,
    ...(out.dossier ? { dossier: out.dossier } : {}),
    ...(plan ? { plan: { id: plan.id, name: plan.name, price: plan.price, conversations: plan.conversations } } : {}),
  });
});

const dossierSchema = z.object(Object.fromEntries(
  Object.keys(setup.DOSSIER_LABELS).map((k) => [k, z.string().max(6000).optional()]),
)).strip();

router.post('/draft', perMerchant(15), validate(z.object({ dossier: dossierSchema, messages: messagesSchema.optional() })), async (req, res) => {
  if (noKey()) return unavailable(res, NO_KEY);
  try {
    const result = await setup.draftConfig({
      merchant: await getMerchant(req.merchantId),
      dossier: req.body.dossier,
      messages: req.body.messages || [],
    });
    return res.json(result);
  } catch (err) {
    logger.error({ err }, 'Julien : échec de la configuration');
    return unavailable(res, "Julien n'a pas pu préparer la configuration. Réessayez dans un instant.");
  }
});

// Enregistre le brouillon relu : met à jour l'agent ; fiches et produits sont
// ajoutés, ou mis à jour s'ils portent déjà le même titre ou le même nom.
router.post('/apply', validate(z.object({ draft: setup.draftSchema })), async (req, res) => {
  const { agent, knowledge, products } = req.body.draft;
  const counts = await db.withTransaction(async (c) => {
    await c.query(
      `UPDATE agents SET name = $2, tone = $3, instructions = $4, escalation_keywords = $5, handoff_message = $6, updated_at = now()
       WHERE merchant_id = $1`,
      [req.merchantId, agent.name, agent.tone, agent.instructions, agent.escalation_keywords, agent.handoff_message],
    );
    let kb = 0;
    for (const k of knowledge) {
      const up = await c.query(
        `UPDATE knowledge_items SET content = $3, updated_at = now()
         WHERE id = (SELECT id FROM knowledge_items WHERE merchant_id = $1 AND lower(title) = lower($2) ORDER BY created_at LIMIT 1)`,
        [req.merchantId, k.title, k.content],
      );
      if (!up.rowCount) await c.query('INSERT INTO knowledge_items (merchant_id, title, content) VALUES ($1, $2, $3)', [req.merchantId, k.title, k.content]);
      kb += 1;
    }
    let pr = 0;
    for (const p of products) {
      const vals = [req.merchantId, p.name, p.description, p.price, p.currency, p.in_stock];
      const up = await c.query(
        `UPDATE products SET description = $3, price = $4, currency = $5, in_stock = $6, updated_at = now()
         WHERE id = (SELECT id FROM products WHERE merchant_id = $1 AND lower(name) = lower($2) ORDER BY created_at LIMIT 1)`,
        vals,
      );
      if (!up.rowCount) {
        await c.query('INSERT INTO products (merchant_id, name, description, price, currency, in_stock) VALUES ($1, $2, $3, $4, $5, $6)', vals);
      }
      pr += 1;
    }
    return { knowledge: kb, products: pr };
  });
  res.json({ ok: true, ...counts });
});

module.exports = router;
