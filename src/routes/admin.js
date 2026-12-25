const crypto = require('node:crypto');
const express = require('express');
const { z } = require('zod');
const db = require('../db/pool');
const config = require('../config');
const { validate } = require('../middleware/validate');
const { HttpError } = require('../lib/http-error');
const billing = require('../services/billing');
const payments = require('../services/payments');
const proof = require('../services/payment-proof');
const gmail = require('../services/gmail');
const whatsappNumbers = require('./whatsapp-numbers');

const router = express.Router();

function requireAdmin(req, _res, next) {
  if (!config.ADMIN_TOKEN) throw new HttpError(404, 'Route introuvable');
  const [scheme, token] = (req.headers.authorization || '').split(' ');
  const a = Buffer.from(String(token || ''));
  const b = Buffer.from(config.ADMIN_TOKEN);
  if (scheme !== 'Bearer' || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new HttpError(401, 'Accès administrateur refusé');
  }
  next();
}
router.use(requireAdmin);

// Julie et la boîte Gmail de l'adresse de contact.
router.get('/gmail', async (_req, res) => res.json(await gmail.status()));
router.post('/gmail/connect', (_req, res) => {
  if (!gmail.configured()) throw new HttpError(409, 'Ajoutez GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET et APP_URL sur Railway.');
  res.json({ url: gmail.authUrl() });
});
router.post('/gmail/disconnect', async (_req, res) => { await gmail.disconnect(); res.json({ ok: true }); });
router.post('/gmail/poll', async (_req, res) => res.json(await gmail.pollInbox()));

router.get('/merchants', async (_req, res) => {
  const { rows } = await db.query('SELECT id, name, email, created_at FROM merchants ORDER BY created_at DESC LIMIT 500');
  const out = [];
  for (const m of rows) {
    const s = billing.publicState(await billing.getState(m.id));
    out.push({
      ...m, status: s.status, plan: s.plan?.id ?? null, paid_until: s.paid_until, trial_ends_at: s.trial_ends_at, usage: s.usage,
    });
  }
  res.json(out);
});

router.get('/payments', async (req, res) => {
  const status = ['pending', 'completed', 'failed', 'canceled'].includes(req.query.status) ? req.query.status : null;
  const { rows } = await db.query(
    `SELECT ${billing.PAYMENT_FIELDS.split(',').map((f) => `p.${f.trim()}`).join(', ')}, p.note, p.proof_ref, p.proof_data,
       p.proof_reasons, p.probation_until, p.proof_image IS NOT NULL AS has_proof, m.name AS merchant_name, m.email AS merchant_email
     FROM payments p JOIN merchants m ON m.id = p.merchant_id
     WHERE ($1::text IS NULL OR p.status = $1) AND ($2::text IS NULL OR p.proof_status = $2)
     ORDER BY p.created_at DESC LIMIT 200`,
    [status, req.query.proof === 'accepted' ? 'accepted' : null],
  );
  res.json(rows);
});

router.get('/notices', async (_req, res) => res.json(await require('../services/payment-notices').status()));

// Capture envoyée par le marchand, et contrôle des abonnements activés d'après elle.
router.get('/payments/:id/proof', async (req, res) => {
  const { rows: [p] } = await db.query('SELECT proof_image, proof_mime FROM payments WHERE id = $1', [req.params.id]);
  if (!p?.proof_image) throw new HttpError(404, 'Capture introuvable');
  res.json({ image: `data:${p.proof_mime};base64,${p.proof_image.toString('base64')}` });
});
router.post('/payments/:id/proof/verify', async (req, res) => {
  const p = await proof.verifyProof(req.params.id);
  res.json({ id: p.id, proof_status: p.proof_status });
});
router.post('/payments/:id/proof/revoke', async (req, res) => {
  const p = await proof.revokeProof(req.params.id);
  res.json({ id: p.id, proof_status: p.proof_status });
});

const confirmSchema = z.object({
  provider_ref: z.string().trim().max(120).optional(),
  note: z.string().trim().max(500).optional(),
}).strict();

// Paiement reçu hors plateforme (Mobile Money manuel) : l'admin le confirme.
router.post('/payments/:id/confirm', validate(confirmSchema), async (req, res) => {
  const p = await billing.completePayment(req.params.id, { providerRef: req.body.provider_ref, note: req.body.note });
  if (!p) throw new HttpError(404, 'Paiement introuvable');
  res.json(p);
});

router.post('/payments/:id/reject', validate(z.object({ reason: z.string().trim().min(1).max(300) }).strict()), async (req, res) => {
  const p = await billing.failPayment(req.params.id, req.body.reason);
  if (!p) throw new HttpError(409, 'Seul un paiement en attente peut être refusé');
  res.json(p);
});

const activateSchema = z.object({
  plan: z.enum(Object.keys(billing.PLANS)),
  months: z.coerce.number().int().min(1).max(24).default(1),
  amount: z.coerce.number().int().min(0).optional(),
  provider_ref: z.string().trim().max(120).optional(),
  note: z.string().trim().max(500).optional(),
}).strict();

// Activation directe (paiement reçu sans passer par la plateforme, geste commercial…).
router.post('/merchants/:id/activate', validate(activateSchema), async (req, res) => {
  const { rows: [m] } = await db.query('SELECT id FROM merchants WHERE id = $1', [req.params.id]);
  if (!m) throw new HttpError(404, 'Marchand introuvable');
  const { plan, months, note } = req.body;
  const amount = req.body.amount ?? billing.PLANS[plan].price * months;
  const payment = await billing.createPayment({
    merchantId: m.id, planId: plan, months, provider: payments.byName('manual'), note: note ?? 'activation admin', amountOverride: amount,
  });
  const done = await billing.completePayment(payment.id, { providerRef: req.body.provider_ref });
  res.status(201).json({ payment: done, subscription: billing.publicState(await billing.getState(m.id)) });
});

// Connecte à un marchand un numéro déjà enregistré chez Meta (dans n'importe quel
// WABA), avec un token qui y a accès : cas du numéro de Whazia (Julie). Le token est
// vérifié auprès de Meta puis stocké chiffré, comme dans l'espace marchand.
const connectNumberSchema = whatsappNumbers.connectSchema.extend({
  email: z.string().trim().toLowerCase().email(),
});
router.post('/whatsapp-numbers', validate(connectNumberSchema), async (req, res) => {
  const { email, ...number } = req.body;
  const { rows: [m] } = await db.query('SELECT id FROM merchants WHERE lower(email) = $1', [email]);
  if (!m) throw new HttpError(400, 'Aucun marchand avec cet e-mail');
  res.status(201).json(await whatsappNumbers.connectExisting(m.id, number, { admin: true }));
});

module.exports = router;
