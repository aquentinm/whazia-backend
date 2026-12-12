const crypto = require('node:crypto');
const express = require('express');
const { z } = require('zod');
const db = require('../db/pool');
const { validate } = require('../middleware/validate');
const { encrypt, decrypt } = require('../lib/crypto');
const { HttpError } = require('../lib/http-error');
const whatsapp = require('../services/whatsapp');
const logger = require('../logger');
const config = require('../config');
const { hostAccount } = require('../services/host-account');

const router = express.Router();
const PUBLIC = `id, phone_number_id, waba_id, display_phone_number, webhook_subscribed, connected_via, created_at,
  (connected_via NOT IN ('embedded_signup', 'hosted') OR pin_encrypted IS NOT NULL) AS registered`;
const digits = z.string().trim().regex(/^\d+$/, 'identifiant numérique attendu');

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

async function assertFree(phoneNumberId, merchantId) {
  const { rows: [existing] } = await db.query(
    'SELECT merchant_id FROM whatsapp_numbers WHERE phone_number_id = $1', [phoneNumberId],
  );
  if (existing && existing.merchant_id !== merchantId) {
    throw new HttpError(409, 'Ce numéro est déjà connecté à un autre compte');
  }
}

// Enregistre (ou met à jour) le numéro du marchand, token chiffré.
async function saveNumber(merchantId, { phoneNumberId, wabaId, display, token, subscribed, pin = null, via = 'manual' }) {
  const { rows: [row] } = await db.query(
    `INSERT INTO whatsapp_numbers (merchant_id, phone_number_id, waba_id, display_phone_number, access_token_encrypted,
                                   webhook_subscribed, pin_encrypted, connected_via)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (phone_number_id) DO UPDATE
       SET waba_id = EXCLUDED.waba_id, display_phone_number = EXCLUDED.display_phone_number,
           access_token_encrypted = EXCLUDED.access_token_encrypted, webhook_subscribed = EXCLUDED.webhook_subscribed,
           pin_encrypted = COALESCE(EXCLUDED.pin_encrypted, whatsapp_numbers.pin_encrypted),
           connected_via = EXCLUDED.connected_via
       WHERE whatsapp_numbers.merchant_id = EXCLUDED.merchant_id
     RETURNING ${PUBLIC}`,
    [merchantId, phoneNumberId, wabaId, display ?? null, encrypt(token), subscribed, pin ? encrypt(pin) : null, via],
  );
  if (!row) throw new HttpError(409, 'Ce numéro est déjà connecté à un autre compte');
  return row;
}

// Enregistre le numéro sur la Cloud API avec un PIN aléatoire ; renvoie le PIN.
async function registerWithPin(phoneNumberId, token) {
  const pin = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  try {
    await whatsapp.registerNumber({ phoneNumberId, token, pin });
    return pin;
  } catch (err) {
    logger.warn({ phoneNumberId, err: err.message, code: err.meta?.code }, 'enregistrement du numéro échoué');
    throw err;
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

  await assertFree(phoneNumberId, req.merchantId);

  const info = await whatsapp.fetchPhoneNumber({ phoneNumberId, token });

  const { wabaId: resolvedWaba, subscribed, warning } = await linkWaba({
    phoneNumberId, token, hint: wabaId, businessId: req.body.business_id,
  });

  const row = await saveNumber(req.merchantId, {
    phoneNumberId, wabaId: resolvedWaba ?? wabaId ?? null, display: info.display_phone_number, token, subscribed,
  });
  res.status(201).json({ ...row, warning });
});

// Réglages du bouton « Connecter WhatsApp » (Embedded Signup de Meta).
router.get('/signup-config', (_req, res) => {
  const enabled = Boolean(config.META_APP_ID && config.META_ES_CONFIG_ID);
  res.json({
    enabled,
    app_id: enabled ? config.META_APP_ID : null,
    config_id: enabled ? config.META_ES_CONFIG_ID : null,
    api_version: config.META_API_VERSION,
  });
});

const signupSchema = z.object({
  code: z.string().trim().min(10).max(2000),
  phone_number_id: digits.optional(),
  waba_id: digits.optional(),
  business_id: digits.optional(),
  event: z.string().trim().max(60).optional(),
}).strict();

// Fin de l'Embedded Signup : le navigateur envoie le code (30 s de validité) et,
// si Meta les a transmis, le WABA et le numéro choisis. On échange le code contre
// le token business du client, on abonne l'app au WABA, on enregistre le numéro
// sur la Cloud API (PIN aléatoire) puis on le relie au marchand.
router.post('/embedded-signup', validate(signupSchema), async (req, res) => {
  if (!config.META_ES_CONFIG_ID) throw new HttpError(400, 'Connexion WhatsApp en un clic indisponible pour le moment');
  const token = await whatsapp.exchangeCode(req.body.code);
  const warnings = [];

  let wabaId = req.body.waba_id;
  if (!wabaId) {
    const ids = await whatsapp.wabaIdsFromToken(token).catch((err) => {
      logger.warn({ err: err.message }, 'debug_token après Embedded Signup');
      return [];
    });
    wabaId = ids[ids.length - 1];
  }
  if (!wabaId) throw new HttpError(400, "Meta n'a pas transmis votre compte WhatsApp Business. Recommencez la connexion jusqu'au bout.");

  let phoneNumberId = req.body.phone_number_id;
  if (!phoneNumberId) {
    const numbers = await whatsapp.listPhoneNumbers({ wabaId, token }).catch(() => []);
    if (numbers.length === 1) phoneNumberId = String(numbers[0].id);
  }
  if (!phoneNumberId) {
    throw new HttpError(400, "Aucun numéro n'a été choisi. Recommencez la connexion et ajoutez votre numéro WhatsApp.");
  }
  await assertFree(phoneNumberId, req.merchantId);

  let subscribed = true;
  try {
    await whatsapp.subscribeApp({ wabaId, token });
  } catch (err) {
    subscribed = false;
    logger.warn({ wabaId, err: err.message }, 'abonnement WABA échoué (Embedded Signup)');
    warnings.push(`l'abonnement aux messages a échoué (${err.message})`);
  }

  // Un numéro venu de l'application WhatsApp Business (coexistence) est déjà actif :
  // pas d'enregistrement. Sinon, on l'enregistre avec un PIN choisi par Whazia.
  const coexistence = req.body.event === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING';
  let pin = null;
  if (!coexistence) {
    try {
      pin = await registerWithPin(phoneNumberId, token);
    } catch (err) {
      warnings.push(`l'activation du numéro a échoué (${err.message})`);
    }
  }

  const info = await whatsapp.fetchPhoneNumber({ phoneNumberId, token }).catch(() => ({}));
  const row = await saveNumber(req.merchantId, {
    phoneNumberId, wabaId, display: info.display_phone_number, token, subscribed, pin, via: coexistence ? 'coexistence' : 'embedded_signup',
  });
  const warning = warnings.length ? `Numéro relié, mais ${warnings.join(' et ')}. Cliquez sur « Réessayer » ou contactez-nous.` : null;
  res.status(201).json({ ...row, warning });
});

// ---------- connexion par code SMS (numéro hébergé sur le WABA de Whazia) ----------
// Le marchand choisit son pays, saisit son numéro, reçoit un code par SMS et le saisit.
// Aucun compte Facebook ni identifiant technique de son côté.

async function requireHost() {
  const host = await hostAccount();
  if (!host) throw new HttpError(400, "La connexion des numéros n'est pas encore activée. Contactez-nous, nous vous aidons.");
  return host;
}

const metaMessage = (err) => err.meta?.error_user_msg || err.message;

const hostedSchema = z.object({
  cc: z.string().trim().regex(/^\d{1,4}$/, 'indicatif invalide'),
  number: z.string().trim().regex(/^\d{4,14}$/, 'numéro invalide : chiffres uniquement, sans indicatif'),
}).strict();

router.post('/hosted', validate(hostedSchema), async (req, res) => {
  const host = await requireHost();
  const { cc, number } = req.body;
  const full = `${cc}${number}`;
  const display = `+${cc} ${number}`;

  const { rows: same } = await db.query(
    `SELECT merchant_id FROM whatsapp_numbers WHERE regexp_replace(COALESCE(display_phone_number, ''), '\\D', '', 'g') = $1`, [full],
  );
  if (same.some((r) => r.merchant_id !== req.merchantId)) throw new HttpError(409, 'Ce numéro est déjà connecté à un autre compte');

  // Une seule connexion en attente par marchand : on oublie l'ancienne tentative.
  await db.query(
    `DELETE FROM whatsapp_numbers WHERE merchant_id = $1 AND connected_via = 'hosted' AND pin_encrypted IS NULL
       AND regexp_replace(COALESCE(display_phone_number, ''), '\\D', '', 'g') <> $2`,
    [req.merchantId, full],
  );

  const { rows: [merchant] } = await db.query('SELECT name FROM merchants WHERE id = $1', [req.merchantId]);
  let phoneNumberId;
  try {
    phoneNumberId = await whatsapp.addPhoneNumber({
      wabaId: host.wabaId, token: host.token, cc, number, verifiedName: merchant.name.slice(0, 100),
    });
  } catch (err) {
    // Déjà ajouté (nouvel essai) : on le retrouve dans le WABA.
    const existing = await whatsapp.listPhoneNumbers({ wabaId: host.wabaId, token: host.token }).catch(() => []);
    const found = existing.find((n) => String(n.display_phone_number || '').replace(/\D/g, '') === full);
    if (!found) {
      logger.warn({ err: err.message, code: err.meta?.code }, 'ajout du numéro hébergé refusé');
      throw new HttpError(400, `Meta a refusé ce numéro : ${metaMessage(err)}`);
    }
    phoneNumberId = String(found.id);
  }
  await assertFree(phoneNumberId, req.merchantId);

  const row = await saveNumber(req.merchantId, {
    phoneNumberId, wabaId: host.wabaId, display, token: host.token, subscribed: false, via: 'hosted',
  });
  let warning = null;
  try {
    await whatsapp.requestCode({ phoneNumberId, token: host.token, method: 'SMS' });
  } catch (err) {
    logger.warn({ phoneNumberId, err: err.message, code: err.meta?.code }, 'envoi du code refusé');
    warning = `Le code n'a pas pu être envoyé : ${metaMessage(err)}. Réessayez dans quelques minutes ou demandez un appel.`;
  }
  res.status(201).json({ ...row, warning });
});

async function loadHosted(req) {
  const n = await loadOwnNumber(req);
  if (n.connected_via !== 'hosted') throw new HttpError(400, 'Ce numéro ne se valide pas par code');
  return n;
}

const resendSchema = z.object({ method: z.enum(['SMS', 'VOICE']).default('SMS') }).strict();

router.post('/:id/hosted/resend', validate(resendSchema), async (req, res) => {
  const n = await loadHosted(req);
  const host = await requireHost();
  try {
    await whatsapp.requestCode({ phoneNumberId: n.phone_number_id, token: host.token, method: req.body.method });
  } catch (err) {
    throw new HttpError(400, `Le code n'a pas pu être envoyé : ${metaMessage(err)}`);
  }
  res.json({ ok: true });
});

const verifySchema = z.object({ code: z.string().trim().regex(/^\d{4,8}$/, 'code à 6 chiffres attendu') }).strict();

router.post('/:id/hosted/verify', validate(verifySchema), async (req, res) => {
  const n = await loadHosted(req);
  const host = await requireHost();
  try {
    await whatsapp.verifyCode({ phoneNumberId: n.phone_number_id, token: host.token, code: req.body.code });
  } catch (err) {
    throw new HttpError(400, `Code refusé : ${metaMessage(err)}`);
  }
  let pin;
  try {
    pin = await registerWithPin(n.phone_number_id, host.token);
  } catch (err) {
    throw new HttpError(400, `Code accepté, mais l'activation du numéro a échoué : ${metaMessage(err)}. Réessayez.`);
  }
  await whatsapp.subscribeApp({ wabaId: host.wabaId, token: host.token }).catch(() => {});
  const { rows: [row] } = await db.query(
    `UPDATE whatsapp_numbers SET pin_encrypted = $3, webhook_subscribed = true, waba_id = $4
     WHERE id = $1 AND merchant_id = $2 RETURNING ${PUBLIC}`,
    [n.id, req.merchantId, encrypt(pin), host.wabaId],
  );
  res.json({ ...row, warning: null });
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
  let pin = null;
  let warning = r.warning;
  if (n.connected_via === 'embedded_signup' && !n.pin_encrypted) {
    try {
      pin = await registerWithPin(n.phone_number_id, n.token);
    } catch (err) {
      warning = [warning, `L'activation du numéro a échoué (${err.message}).`].filter(Boolean).join(' ');
    }
  }
  const { rows: [row] } = await db.query(
    `UPDATE whatsapp_numbers SET waba_id = COALESCE($3, waba_id), webhook_subscribed = $4,
            pin_encrypted = COALESCE($5, pin_encrypted)
     WHERE id = $1 AND merchant_id = $2 RETURNING ${PUBLIC}`,
    [n.id, req.merchantId, r.wabaId, r.subscribed, pin ? encrypt(pin) : null],
  );
  res.json({ ...row, warning, trace: r.trace });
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
