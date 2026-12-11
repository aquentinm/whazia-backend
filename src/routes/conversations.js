const express = require('express');
const { z } = require('zod');
const db = require('../db/pool');
const { validate } = require('../middleware/validate');
const { HttpError } = require('../lib/http-error');
const service = require('../services/conversations');

const router = express.Router();

router.get('/stats', async (req, res) => {
  const { rows: [stats] } = await db.query(
    `SELECT
       count(*)::int AS total,
       count(*) FILTER (WHERE status = 'ai')::int AS handled_by_ai,
       count(*) FILTER (WHERE status = 'human')::int AS waiting_human,
       count(*) FILTER (WHERE status = 'resolved')::int AS resolved,
       (SELECT count(*)::int FROM messages WHERE merchant_id = $1 AND sender = 'ai'
          AND created_at > now() - interval '30 days') AS ai_messages_30d,
       (SELECT count(*)::int FROM messages WHERE merchant_id = $1 AND sender = 'customer'
          AND created_at > now() - interval '30 days') AS customer_messages_30d
     FROM conversations WHERE merchant_id = $1`,
    [req.merchantId],
  );
  res.json(stats);
});

const listSchema = z.object({
  status: z.enum(['ai', 'human', 'resolved']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  before: z.iso.datetime({ offset: true }).optional(),
});

router.get('/', validate(listSchema, 'query'), async (req, res) => {
  const { status, limit, before } = req.validQuery;
  const { rows } = await db.query(
    `SELECT c.*, lm.body AS last_message, lm.sender AS last_sender
     FROM conversations c
     LEFT JOIN LATERAL (
       SELECT body, sender FROM messages m WHERE m.conversation_id = c.id ORDER BY created_at DESC LIMIT 1
     ) lm ON true
     WHERE c.merchant_id = $1
       AND ($2::text IS NULL OR c.status = $2)
       AND ($3::timestamptz IS NULL OR c.last_message_at < $3)
     ORDER BY c.last_message_at DESC
     LIMIT $4`,
    [req.merchantId, status ?? null, before ?? null, limit],
  );
  res.json(rows);
});

async function loadConversation(req) {
  const { rows: [c] } = await db.query(
    'SELECT * FROM conversations WHERE id = $1 AND merchant_id = $2', [req.params.id, req.merchantId],
  );
  if (!c) throw new HttpError(404, 'Conversation introuvable');
  return c;
}

router.get('/:id', async (req, res) => {
  const conversation = await loadConversation(req);
  const { rows: messages } = await db.query(
    `SELECT id, sender, type, body, delivery_status, created_at FROM messages
     WHERE conversation_id = $1 ORDER BY created_at ASC`, [conversation.id],
  );
  res.json({ ...conversation, messages });
});

router.post('/:id/messages', validate(z.object({ text: z.string().trim().min(1).max(4096) })), async (req, res) => {
  const result = await service.sendHumanMessage({
    merchantId: req.merchantId, conversationId: req.params.id, text: req.body.text,
  }).catch((err) => {
    if (err.meta) throw new HttpError(502, `WhatsApp a refusé le message : ${err.message}`);
    throw err;
  });
  if (result.error === 404) throw new HttpError(404, 'Conversation introuvable');
  if (result.error === 409) {
    throw new HttpError(409, 'Fenêtre de 24 h expirée : WhatsApp impose un modèle de message (template) pour recontacter ce client');
  }
  res.status(201).json({ wa_message_id: result.waMessageId });
});

const statusRoute = (status) => async (req, res) => {
  await loadConversation(req);
  const reason = status === 'human' ? (req.body?.reason || 'escalade manuelle') : null;
  res.json(await service.setStatus(req.params.id, req.merchantId, status, reason));
};

router.post('/:id/escalate', statusRoute('human'));
router.post('/:id/handback', statusRoute('ai'));   // rendre la main à l'IA
router.post('/:id/resolve', statusRoute('resolved'));

module.exports = router;
