const express = require('express');
const { z } = require('zod');
const db = require('../db/pool');
const { validate } = require('../middleware/validate');
const { encrypt, decrypt } = require('../lib/crypto');
const { HttpError } = require('../lib/http-error');
const whatsapp = require('../services/whatsapp');
const logger = require('../logger');

const router = express.Router();
const PUBLIC = 'id, phone_number_id, waba_id, display_phone_number, webhook_subscribed, created_at';

router.get('/', async (req, res) => {
  const { rows } = await db.query(
    `SELECT ${PUBLIC} FROM whatsapp_numbers WHERE merchant_id = $1 ORDER BY created_at`, [req.merchantId],
  );
  res.json(rows);
});

const connectSchema = z.object({
  phone_number_id: z.string().trim().regex(/^\d+$/, 'identifiant numérique attendu'),
  waba_id: z.string().trim().regex(/^\d+$/, 'identifiant numérique attendu').optional(),
  business_id: z.string().trim().regex(/^\d+$/, 'identifiant numérique attendu').optional(),
  access_token: z.string().trim().min(20),
}).strict();

// Retrouve le WABA puis abonne l'app à ses webhooks. N'échoue jamais : renvoie
// un avertissement lisible et la trace pour le diagnostic.
async function linkWaba({ phoneNumberId, token, hint, businessId }) {
  const { wabaId, trace } = await whatsapp.findWabaId({ phoneNumberId, token, hint, businessId });
  if (!wabaId) {
    logger.warn({ phoneNumberId, trace }, 'WABA introuvable');
    return {
      wabaId: null, subscribed: false, trace,
      warning: "Numéro enregistré, mais son compte WhatsApp Business (WABA) est introuvable avec ce token. "
        + "Cliquez sur « Diagnostic » et transmettez le résultat, ou saisissez l'ID du portefeuille business.",
    };
  }
  try {
    await whatsapp.subscribeApp({ wabaId, token });
    return { wabaId, subscribed: true, warning: null, trace };
  } catch (err) {
    trace.push({ step: `${wabaId}/subscribed_apps`, ok: false, error: err.message, code: err.meta?.code });
    logger.warn({ phoneNumberId, trace }, 'abonnement WABA échoué');
    return { wabaId, subscribed: false, trace, warning: `Numéro enregistré, mais l'abonnement aux messages a échoué (${err.message}).` };
  }
}

async function loadOwnNumber(req) {
  const { rows: [n] } = await db.query(
    'SELECT * FROM whatsapp_numbers WHERE id = $1 AND merchant_id = $2', [req.params.id, req.merchantId],
  );
  if (!n) throw new HttpError(404, 'Numéro introuvable');
  return { ...n, token: decrypt(n.access_token_encrypted) };
}

// Connecte un numéro WhatsApp Cloud API : on vérifie le token auprès de Meta,
// on abonne l'app aux webhooks du WABA, puis on stocke le token chiffré.
router.post('/', validate(connectSchema), async (req, res) => {
  const { phone_number_id: phoneNumberId, waba_id: wabaId, access_token: token } = req.body;

  const { rows: existing } = await db.query(
    'SELECT merchant_id FROM whatsapp_numbers WHERE phone_number_id = $1', [phoneNumberId],
  );
  if (existing[0] && existing[0].merchant_id !== req.merchantId) {
    throw new HttpError(409, 'Ce numéro est déjà connecté à un autre compte');
  }

  const info = await whatsapp.fetchPhoneNumber({ phoneNumberId, token });

  const { wabaId: resolvedWaba, subscribed, warning } = await linkWaba({
    phoneNumberId, token, hint: wabaId, businessId: req.body.business_id,
  });

  const { rows } = await db.query(
    `INSERT INTO whatsapp_numbers (merchant_id, phone_number_id, waba_id, display_phone_number, access_token_encrypted, webhook_subscribed)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (phone_number_id) DO UPDATE
       SET waba_id = EXCLUDED.waba_id, display_phone_number = EXCLUDED.display_phone_number,
           access_token_encrypted = EXCLUDED.access_token_encrypted, webhook_subscribed = EXCLUDED.webhook_subscribed
       WHERE whatsapp_numbers.merchant_id = EXCLUDED.merchant_id
     RETURNING ${PUBLIC}`,
    [req.merchantId, phoneNumberId, resolvedWaba ?? wabaId ?? null, info.display_phone_number ?? null, encrypt(token), subscribed],
  );
  if (!rows[0]) throw new HttpError(409, 'Ce numéro est déjà connecté à un autre compte');
  res.status(201).json({ ...rows[0], warning });
});

const retrySchema = z.object({
  waba_id: z.string().trim().regex(/^\d+$/, 'identifiant numérique attendu').optional(),
  business_id: z.string().trim().regex(/^\d+$/, 'identifiant numérique attendu').optional(),
}).strict();

// Relance la recherche du WABA et l'abonnement avec le token enregistré.
router.post('/:id/retry', validate(retrySchema), async (req, res) => {
  const n = await loadOwnNumber(req);
  const r = await linkWaba({
    phoneNumberId: n.phone_number_id, token: n.token,
    hint: req.body.waba_id || n.waba_id, businessId: req.body.business_id,
  });
  const { rows: [row] } = await db.query(
    `UPDATE whatsapp_numbers SET waba_id = COALESCE($3, waba_id), webhook_subscribed = $4
     WHERE id = $1 AND merchant_id = $2 RETURNING ${PUBLIC}`,
    [n.id, req.merchantId, r.wabaId, r.subscribed],
  );
  res.json({ ...row, warning: r.warning, trace: r.trace });
});

// Diagnostic en lecture seule : ce que Meta laisse voir avec le token enregistré.
router.get('/:id/diagnose', async (req, res) => {
  const n = await loadOwnNumber(req);
  const { wabaId, trace } = await whatsapp.findWabaId({
    phoneNumberId: n.phone_number_id, token: n.token, hint: n.waba_id,
  });
  res.json({ phone_number_id: n.phone_number_id, waba_found: wabaId, trace });
});

router.delete('/:id', async (req, res) => {
  const { rowCount } = await db.query(
    'DELETE FROM whatsapp_numbers WHERE id = $1 AND merchant_id = $2', [req.params.id, req.merchantId],
  );
  if (!rowCount) throw new HttpError(404, 'Numéro introuvable');
  res.status(204).end();
});

module.exports = router;
