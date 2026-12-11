const express = require('express');
const { z } = require('zod');
const db = require('../db/pool');
const { validate } = require('../middleware/validate');
const { encrypt } = require('../lib/crypto');
const { HttpError } = require('../lib/http-error');
const whatsapp = require('../services/whatsapp');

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
  access_token: z.string().trim().min(20),
}).strict();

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

  // WABA facultatif : on le retrouve à partir du token si possible. Un échec
  // d'abonnement ne bloque pas l'enregistrement (le webhook peut être configuré
  // côté Meta) : on renvoie un avertissement.
  const resolvedWaba = await whatsapp.findWabaId({ phoneNumberId, token, hint: wabaId });
  let subscribed = false;
  let warning = null;
  if (!resolvedWaba) {
    warning = 'Numéro enregistré, mais son compte WhatsApp Business (WABA) est introuvable avec ce token : '
      + "vérifiez que le token a la permission whatsapp_business_management sur ce compte.";
  } else {
    try {
      await whatsapp.subscribeApp({ wabaId: resolvedWaba, token });
      subscribed = true;
    } catch (err) {
      warning = `Numéro enregistré, mais l'abonnement aux messages a échoué (${err.message}).`;
    }
  }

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

router.delete('/:id', async (req, res) => {
  const { rowCount } = await db.query(
    'DELETE FROM whatsapp_numbers WHERE id = $1 AND merchant_id = $2', [req.params.id, req.merchantId],
  );
  if (!rowCount) throw new HttpError(404, 'Numéro introuvable');
  res.status(204).end();
});

module.exports = router;
