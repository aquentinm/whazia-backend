const express = require('express');
const db = require('../db/pool');
const logger = require('../logger');
const billing = require('../services/billing');

const router = express.Router();

// Callback pawaPay. Le contenu n'est pas cru sur parole : on relit le statut
// du dépôt auprès de l'API pawaPay avant d'activer quoi que ce soit.
router.post('/pawapay', async (req, res) => {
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
