const express = require('express');
const db = require('../db/pool');
const logger = require('../logger');
const billing = require('../services/billing');

const router = express.Router();
const chariow = require('../services/payments/chariow');

// Pulse Chariow (successful.sale…). Signature HMAC vérifiée sur le corps brut,
// puis la vente est relue auprès de l'API avant toute activation.
router.post('/chariow', express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
  if (!chariow.verifySignature(req.body, req.get('x-chariow-signature'))) {
    logger.warn('Pulse Chariow : signature invalide');
    return res.sendStatus(401);
  }
  let event;
  try { event = JSON.parse(req.body.toString('utf8')); } catch { return res.sendStatus(400); }
  const sale = event.sale || {};
  const paymentId = sale.custom_metadata?.whazia_payment_id;
  const { rows: [p] } = await db.query(
    `SELECT * FROM payments WHERE provider = 'chariow'
       AND (($1::text IS NOT NULL AND id::text = $1) OR ($2::text IS NOT NULL AND provider_ref = $2))
     LIMIT 1`,
    [paymentId ?? null, sale.id ?? null],
  );
  if (!p) return res.sendStatus(200); // vente sans lien avec Whazia
  if (!p.provider_ref && sale.id) {
    await db.query('UPDATE payments SET provider_ref = $2 WHERE id = $1', [p.id, sale.id]);
    p.provider_ref = sale.id;
  }
  try {
    await billing.refreshPayment(p, { anyStatus: event.event === 'successful.sale', throwOnError: true });
  } catch (err) {
    logger.error({ err, paymentId: p.id }, 'Pulse Chariow non traité');
    return res.sendStatus(500); // Chariow réessaiera
  }
  return res.sendStatus(200);
});

// Callback pawaPay. Le contenu n'est pas cru sur parole : on relit le statut
// du dépôt auprès de l'API pawaPay avant d'activer quoi que ce soit.
router.post('/pawapay', express.json(), async (req, res) => {
  const depositId = req.body?.depositId;
  res.sendStatus(200);
  if (typeof depositId !== 'string' || !/^[0-9a-f-]{36}$/i.test(depositId)) return;
  try {
    const { rows: [p] } = await db.query(
      `SELECT * FROM payments WHERE id = $1 AND provider = 'pawapay'`, [depositId],
    );
    if (p) await billing.refreshPayment(p);
  } catch (err) {
    logger.error({ err, depositId }, 'callback pawaPay non traité');
  }
});

module.exports = router;
