const express = require('express');
const { z } = require('zod');
const db = require('../db/pool');
const config = require('../config');
const { validate } = require('../middleware/validate');
const { HttpError } = require('../lib/http-error');
const billing = require('../services/billing');
const payments = require('../services/payments');
const { normalizeCongoPhone, detectOperator } = require('../services/payments/phone');

const router = express.Router();

async function pendingPayment(merchantId) {
  const { rows: [p] } = await db.query(
    `SELECT ${billing.PAYMENT_FIELDS} FROM payments WHERE merchant_id = $1 AND status = 'pending'
     ORDER BY created_at DESC LIMIT 1`, [merchantId],
  );
  if (!p) return null;
  const provider = payments.byName(p.provider);
  const res = provider?.instructions ? provider.instructions(p) : null;
  return { ...p, instructions: res, payment_url: provider?.paymentUrl ? provider.paymentUrl(p) : null };
}

router.get('/', async (req, res) => {
  const state = await billing.getState(req.merchantId);
  res.json({
    subscription: billing.publicState(state),
    plans: billing.publicPlans(),
    payment_provider: config.PAYMENT_PROVIDER,
    fixed_amount: Boolean(payments.current().fixedAmount),
    needs_phone: Boolean(payments.current().needsPhone || payments.current().name === 'pawapay'),
    pending_payment: await pendingPayment(req.merchantId),
  });
});

const checkoutSchema = z.object({
  plan: z.enum(Object.keys(billing.PLANS)),
  months: z.coerce.number().int().min(1).max(12).default(1),
  phone: z.string().trim().max(30).optional(),
  operator: z.enum(['mtn', 'airtel']).optional(),
}).strict();

router.post('/checkout', validate(checkoutSchema), async (req, res) => {
  const { plan, months } = req.body;
  let phone = null;
  let operator = null;
  if (req.body.phone) {
    phone = normalizeCongoPhone(req.body.phone);
    if (!phone) throw new HttpError(400, 'Numéro Mobile Money invalide (ex. 06 123 45 67)');
    operator = req.body.operator || detectOperator(phone);
  }
  let provider = payments.current();
  // Formule sans produit Chariow au bon prix : repli sur son lien GoesPay (validation dans /admin).
  if (provider.name === 'chariow' && !(await provider.resolveProduct(plan))) provider = payments.byName('goespay');
  if (provider.name === 'pawapay' && (!phone || !operator)) {
    throw new HttpError(400, 'Indiquez votre numéro MTN ou Airtel Money');
  }
  if (provider.needsPhone && !phone) throw new HttpError(400, 'Indiquez votre numéro de téléphone');
  const { rows: [customer] } = await db.query('SELECT name, email FROM merchants WHERE id = $1', [req.merchantId]);
  // Un seul paiement en attente à la fois : le précédent est annulé.
  await db.query(
    `UPDATE payments SET status = 'canceled' WHERE merchant_id = $1 AND status = 'pending'`, [req.merchantId],
  );
  const payment = await billing.createPayment({
    merchantId: req.merchantId, planId: plan, months, phone, operator, provider, customer,
  });
  const out = Object.fromEntries(billing.PAYMENT_FIELDS.split(',').map((f) => f.trim()).map((f) => [f, payment[f]]));
  res.status(201).json({
    ...out, instructions: payment.instructions, payment_url: provider.paymentUrl ? provider.paymentUrl(payment) : null,
  });
});

router.get('/payments', async (req, res) => {
  const { rows } = await db.query(
    `SELECT ${billing.PAYMENT_FIELDS} FROM payments WHERE merchant_id = $1 ORDER BY created_at DESC LIMIT 24`,
    [req.merchantId],
  );
  res.json(rows);
});

router.get('/payments/:id', async (req, res) => {
  const { rows: [p] } = await db.query(
    'SELECT * FROM payments WHERE id = $1 AND merchant_id = $2', [req.params.id, req.merchantId],
  );
  if (!p) throw new HttpError(404, 'Paiement introuvable');
  await billing.refreshPayment(p);
  const { rows: [fresh] } = await db.query(`SELECT ${billing.PAYMENT_FIELDS} FROM payments WHERE id = $1`, [p.id]);
  res.json(fresh);
});

module.exports = router;
