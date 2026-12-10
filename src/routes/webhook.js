const express = require('express');
const config = require('../config');
const logger = require('../logger');
const whatsapp = require('../services/whatsapp');
const { processWebhook } = require('../services/conversations');

const router = express.Router();

// Vérification initiale demandée par Meta lors de la configuration du webhook.
router.get('/whatsapp', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token === config.META_WEBHOOK_VERIFY_TOKEN) {
    return res.status(200).type('text/plain').send(String(challenge ?? ''));
  }
  return res.sendStatus(403);
});

// Réception des messages et statuts. Corps brut requis pour vérifier la signature.
router.post('/whatsapp', express.raw({ type: '*/*', limit: '2mb' }), (req, res) => {
  if (!whatsapp.verifySignature(req.body, req.get('x-hub-signature-256'))) {
    logger.warn('webhook WhatsApp : signature invalide');
    return res.sendStatus(401);
  }
  let payload;
  try {
    payload = JSON.parse(req.body.toString('utf8'));
  } catch {
    return res.sendStatus(400);
  }
  // Meta exige une réponse rapide : on acquitte puis on traite.
  res.sendStatus(200);
  processWebhook(payload).catch((err) => logger.error({ err }, 'traitement webhook échoué'));
  return undefined;
});

module.exports = router;
