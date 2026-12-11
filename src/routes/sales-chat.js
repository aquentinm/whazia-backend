const express = require('express');
const { z } = require('zod');
const { rateLimit } = require('express-rate-limit');
const config = require('../config');
const logger = require('../logger');
const { validate } = require('../middleware/validate');
const { salesReply } = require('../services/sales-assistant');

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

router.post('/', perIp, dailyBudget, validate(schema), async (req, res) => {
  if (!process.env.ANTHROPIC_API_KEY && config.NODE_ENV !== 'test') {
    return res.status(503).json({ error: UNAVAILABLE });
  }
  try {
    const reply = await salesReply(req.body.messages);
    if (!reply) return res.status(503).json({ error: UNAVAILABLE });
    return res.json({ reply });
  } catch (err) {
    logger.error({ err }, 'Julie : échec de la réponse');
    return res.status(503).json({ error: UNAVAILABLE });
  }
});

module.exports = router;
module.exports.resetDailyBudget = resetDailyBudget;
