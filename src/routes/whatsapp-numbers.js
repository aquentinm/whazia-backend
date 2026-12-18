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
const { rateLimit } = require('express-rate-limit');
const { hostAccount } = require('../services/host-account');

const router = express.Router();
// L'ID du WABA de Whazia (numéros hébergés) n'est jamais renvoyé aux marchands.
const PUBLIC = `id, phone_number_id, CASE WHEN connected_via = 'hosted' THEN NULL ELSE waba_id END AS waba_id,
  display_phone_number, webhook_subscribed, connected_via, created_at,
  (connected_via NOT IN ('embedded_signup', 'hosted') OR pin_encrypted IS NOT NULL) AS registered`;
// Demande de connexion par code SMS dont le code n'a pas encore été saisi : elle ne
// réserve pas le numéro, ne reçoit aucun message et expire au bout de PENDING_TTL.
const PENDING = `(connected_via = 'hosted' AND pin_encrypted IS NULL)`;
const PENDING_TTL_HOURS = 24;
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
// trustHint (administration seulement) : si Meta ne confirme pas le WABA saisi, on
// tente quand même de l'abonner ; seul un abonnement accepté par Meta l'enregistre.
async function linkWaba({ phoneNumberId, token, hint, businessId, trustHint = false }) {
  const { wabaId, trace } = await whatsapp.findWabaId({ phoneNumberId, token, hint, businessId });
  if (!wabaId && trustHint && hint) {
    try {
      await whatsapp.subscribeApp({ wabaId: hint, token });
      trace.push({ step: `${hint}/subscribed_apps (saisi)`, ok: true });
      return { wabaId: String(hint), subscribed: true, warning: null, trace };
    } catch (err) {
      trace.push({ step: `${hint}/subscribed_apps (saisi)`, ok: false, error: err.message, code: err.meta?.code });
    }
  }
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

// Seuls les numéros actifs comptent : une demande en attente ne réserve rien.
async function assertFree(phoneNumberId, merchantId) {
  const { rows } = await db.query(
    `SELECT merchant_id FROM whatsapp_numbers WHERE phone_number_id = $1 AND NOT ${PENDING}`, [phoneNumberId],
  );
  if (rows.some((r) => r.merchant_id !== merchantId)) {
    throw new HttpError(409, 'Ce numéro est déjà connecté à un autre compte');
  }
}

// Enregistre (ou met à jour) un numéro actif du marchand (saisie manuelle ou
// Embedded Signup, appartenance déjà prouvée), token chiffré. Les demandes SMS en
// attente pour ce numéro, devenues sans objet, sont supprimées.
async function saveNumber(merchantId, { phoneNumberId, wabaId, display, token, subscribed, pin = null, via = 'manual' }) {
  await db.query(`DELETE FROM whatsapp_numbers WHERE phone_number_id = $1 AND ${PENDING}`, [phoneNumberId]);
  const { rows: [row] } = await db.query(
    `INSERT INTO whatsapp_numbers (merchant_id, phone_number_id, waba_id, display_phone_number, access_token_encrypted,
                                   webhook_subscribed, pin_encrypted, connected_via)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (phone_number_id) WHERE NOT ${PENDING} DO UPDATE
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

// Demande de connexion par code SMS (numéro hébergé, en attente du code).
// Renvoie null si le marchand a déjà ce numéro actif.
async function savePending(merchantId, { phoneNumberId, wabaId, display, token }) {
  const { rows: [row] } = await db.query(
    `INSERT INTO whatsapp_numbers (merchant_id, phone_number_id, waba_id, display_phone_number, access_token_encrypted,
                                   webhook_subscribed, connected_via)
     VALUES ($1,$2,$3,$4,$5,false,'hosted')
     ON CONFLICT (phone_number_id, merchant_id) DO UPDATE
       SET waba_id = EXCLUDED.waba_id, display_phone_number = EXCLUDED.display_phone_number,
           access_token_encrypted = EXCLUDED.access_token_encrypted, created_at = now()
       WHERE whatsapp_numbers.connected_via = 'hosted' AND whatsapp_numbers.pin_encrypted IS NULL
     RETURNING ${PUBLIC}`,
    [merchantId, phoneNumberId, wabaId, display, encrypt(token)],
  );
  return row ?? null;
}

// Limites par marchand (et par numéro) : envois de SMS / appels et essais de code.
const limit = (windowMs, max) => rateLimit({
  windowMs,
  limit: max,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  keyGenerator: (req) => `${req.merchantId}:${req.params.id ?? ''}`,
  validate: { keyGeneratorIpFallback: false },
  message: { error: 'Trop de tentatives. Patientez un peu avant de réessayer.' },
});
const HOUR = 60 * 60 * 1000;
const hostedLimiter = limit(24 * HOUR, 10);
const resendLimiter = limit(HOUR, 5);
const verifyLimiter = limit(HOUR, 10);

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

// Connecte un numéro WhatsApp Cloud API déjà enregistré chez Meta : on vérifie le
// token auprès de Meta, on abonne l'app aux webhooks du WABA, puis on stocke le token
// chiffré. Sert à la route du marchand et à l'administration (/admin).
async function connectExisting(merchantId, { phone_number_id: phoneNumberId, waba_id: wabaId, business_id: businessId, access_token: token }, { admin = false } = {}) {
  // Le WABA saisi n'est qu'un indice : seul un WABA confirmé par Meta est enregistré.
  await assertFree(phoneNumberId, merchantId);

  const info = await whatsapp.fetchPhoneNumber({ phoneNumberId, token });

  const { wabaId: resolvedWaba, subscribed, warning, trace } = await linkWaba({
    phoneNumberId, token, hint: wabaId, businessId, trustHint: admin,
  });

  const row = await saveNumber(merchantId, {
    phoneNumberId, wabaId: resolvedWaba ?? null, display: info.display_phone_number, token, subscribed,
  });
  // L'administration voit le détail des appels Meta en échec, pour le diagnostic.
  // Détail complet (appels réussis compris, avec les droits du jeton) pour comprendre
  // pourquoi le WABA n'est pas trouvé.
  const failures = admin && warning
    ? trace.map((t) => `${t.ok ? 'OK' : 'ÉCHEC'} ${t.step} : ${t.ok ? JSON.stringify(t.detail ?? '') : t.error}`)
    : undefined;
  return { ...row, warning, ...(failures ? { failures } : {}) };
}

router.post('/', validate(connectSchema), async (req, res) => {
  res.status(201).json(await connectExisting(req.merchantId, req.body));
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
// le token business du client, on vérifie que le WABA et le numéro appartiennent
// bien à ce token (les identifiants venus du navigateur ne sont jamais crus sur
// parole), on abonne l'app au WABA, on enregistre le numéro sur la Cloud API
// (PIN aléatoire) puis on le relie au marchand.
const notOwned = "Ce numéro n'appartient pas au compte WhatsApp Business autorisé pendant la connexion. Recommencez la connexion.";

router.post('/embedded-signup', validate(signupSchema), async (req, res) => {
  if (!config.META_ES_CONFIG_ID) throw new HttpError(400, 'Connexion WhatsApp en un clic indisponible pour le moment');
  const token = await whatsapp.exchangeCode(req.body.code);
  const warnings = [];

  // WABA partagés avec ce token pendant la connexion (vide si Meta ne répond pas).
  const granted = (await whatsapp.wabaIdsFromToken(token).catch((err) => {
    logger.warn({ err: err.message }, 'debug_token après Embedded Signup');
    return [];
  })).filter((id) => id !== config.HOST_WABA_ID);

  let wabaId = req.body.waba_id;
  if (wabaId && (wabaId === config.HOST_WABA_ID || (granted.length && !granted.includes(wabaId)))) {
    logger.warn({ wabaId, granted }, 'Embedded Signup : WABA non autorisé pour ce token');
    throw new HttpError(400, notOwned);
  }
  if (!wabaId) wabaId = granted[granted.length - 1];
  if (!wabaId) throw new HttpError(400, "Meta n'a pas transmis votre compte WhatsApp Business. Recommencez la connexion jusqu'au bout.");

  // Preuve d'appartenance : le token du client doit voir ce numéro dans ce WABA.
  let numbers;
  try {
    numbers = await whatsapp.listPhoneNumbers({ wabaId, token });
  } catch (err) {
    logger.warn({ wabaId, err: err.message }, 'Embedded Signup : numéros du WABA illisibles');
    throw new HttpError(400, notOwned);
  }
  let phoneNumberId = req.body.phone_number_id;
  if (!phoneNumberId && numbers.length === 1) phoneNumberId = String(numbers[0].id);
  if (!phoneNumberId) {
    throw new HttpError(400, "Aucun numéro n'a été choisi. Recommencez la connexion et ajoutez votre numéro WhatsApp.");
  }
  const owned = numbers.find((n) => String(n.id) === phoneNumberId);
  if (!owned) {
    logger.warn({ wabaId, phoneNumberId }, 'Embedded Signup : numéro absent du WABA');
    throw new HttpError(400, notOwned);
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

  const display = owned.display_phone_number
    || (await whatsapp.fetchPhoneNumber({ phoneNumberId, token }).catch(() => ({}))).display_phone_number;
  const row = await saveNumber(req.merchantId, {
    phoneNumberId, wabaId, display, token, subscribed, pin, via: coexistence ? 'coexistence' : 'embedded_signup',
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

router.post('/hosted', hostedLimiter, validate(hostedSchema), async (req, res) => {
  const host = await requireHost();
  const { cc, number } = req.body;
  const full = `${cc}${number}`;
  const display = `+${cc} ${number}`;
  const sameDigits = `regexp_replace(COALESCE(display_phone_number, ''), '\\D', '', 'g')`;

  // Demandes jamais validées : expirées au bout de PENDING_TTL_HOURS.
  await db.query(
    `DELETE FROM whatsapp_numbers WHERE ${PENDING} AND created_at < now() - make_interval(hours => $1)`, [PENDING_TTL_HOURS],
  );

  // Seul un numéro actif bloque : une demande en attente d'un autre marchand, non.
  const { rows: same } = await db.query(
    `SELECT ${PUBLIC}, merchant_id FROM whatsapp_numbers WHERE NOT ${PENDING} AND ${sameDigits} = $1`, [full],
  );
  if (same.some((r) => r.merchant_id !== req.merchantId)) throw new HttpError(409, 'Ce numéro est déjà connecté à un autre compte');
  if (same.length) {
    const { merchant_id: _m, ...row } = same[0];
    return res.json({ ...row, warning: null });
  }

  // Une seule connexion en attente par marchand : on oublie l'ancienne tentative.
  await db.query(
    `DELETE FROM whatsapp_numbers WHERE merchant_id = $1 AND ${PENDING} AND ${sameDigits} <> $2`,
    [req.merchantId, full],
  );

  const { rows: [merchant] } = await db.query('SELECT name FROM merchants WHERE id = $1', [req.merchantId]);
  let phoneNumberId;
  try {
    phoneNumberId = await whatsapp.addPhoneNumber({
      wabaId: host.wabaId, token: host.token, cc, number, verifiedName: merchant.name.slice(0, 100),
    });
  } catch (err) {
    // Déjà ajouté (nouvel essai) : on le retrouve dans le WABA. La connexion reste en
    // attente du code SMS : retrouver le numéro ne donne aucun droit dessus.
    const existing = await whatsapp.listPhoneNumbers({ wabaId: host.wabaId, token: host.token }).catch(() => []);
    const found = existing.find((n) => String(n.display_phone_number || '').replace(/\D/g, '') === full);
    if (!found) {
      logger.warn({ err: err.message, code: err.meta?.code }, 'ajout du numéro hébergé refusé');
      throw new HttpError(400, `Meta a refusé ce numéro : ${metaMessage(err)}`);
    }
    phoneNumberId = String(found.id);
  }
  await assertFree(phoneNumberId, req.merchantId);

  const row = await savePending(req.merchantId, { phoneNumberId, wabaId: host.wabaId, display, token: host.token });
  if (!row) {
    // Ce numéro est déjà actif sur le compte du marchand.
    const { rows: [active] } = await db.query(
      `SELECT ${PUBLIC} FROM whatsapp_numbers WHERE phone_number_id = $1 AND merchant_id = $2`, [phoneNumberId, req.merchantId],
    );
    return res.json({ ...active, warning: null });
  }
  let warning = null;
  try {
    await whatsapp.requestCode({ phoneNumberId, token: host.token, method: 'SMS' });
  } catch (err) {
    logger.warn({ phoneNumberId, err: err.message, code: err.meta?.code }, 'envoi du code refusé');
    warning = `Le code n'a pas pu être envoyé : ${metaMessage(err)}. Réessayez dans quelques minutes ou demandez un appel.`;
  }
  return res.status(201).json({ ...row, warning });
});

async function loadHosted(req) {
  const n = await loadOwnNumber(req);
  if (n.connected_via !== 'hosted') throw new HttpError(400, 'Ce numéro ne se valide pas par code');
  const expired = !n.pin_encrypted && Date.now() - new Date(n.created_at).getTime() > PENDING_TTL_HOURS * 60 * 60 * 1000;
  if (expired) {
    await db.query('DELETE FROM whatsapp_numbers WHERE id = $1 AND merchant_id = $2', [n.id, req.merchantId]);
    throw new HttpError(410, 'Cette demande a expiré. Saisissez à nouveau votre numéro pour recevoir un nouveau code.');
  }
  return n;
}

const resendSchema = z.object({ method: z.enum(['SMS', 'VOICE']).default('SMS') }).strict();

router.post('/:id/hosted/resend', resendLimiter, validate(resendSchema), async (req, res) => {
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

router.post('/:id/hosted/verify', verifyLimiter, validate(verifySchema), async (req, res) => {
  const n = await loadHosted(req);
  const host = await requireHost();
  await assertFree(n.phone_number_id, req.merchantId);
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
  // Code validé : ce marchand est le propriétaire. Les autres demandes en attente
  // pour ce numéro sont supprimées.
  await db.query(
    `DELETE FROM whatsapp_numbers WHERE phone_number_id = $1 AND id <> $2 AND ${PENDING}`, [n.phone_number_id, n.id],
  );
  let row;
  try {
    ({ rows: [row] } = await db.query(
      `UPDATE whatsapp_numbers SET pin_encrypted = $3, webhook_subscribed = true, waba_id = $4
       WHERE id = $1 AND merchant_id = $2 RETURNING ${PUBLIC}`,
      [n.id, req.merchantId, encrypt(pin), host.wabaId],
    ));
  } catch (err) {
    if (err.code === '23505') throw new HttpError(409, 'Ce numéro est déjà connecté à un autre compte');
    throw err;
  }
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

// Suppression. Un numéro hébergé sur le WABA de Whazia et validé est aussi coupé
// chez Meta (deregister) : il ne reste pas actif sans propriétaire. Un échec de Meta
// n'empêche pas la suppression : le numéro ne pourra de toute façon être repris
// qu'avec un nouveau code SMS.
router.delete('/:id', async (req, res) => {
  const { rows: [n] } = await db.query(
    'DELETE FROM whatsapp_numbers WHERE id = $1 AND merchant_id = $2 RETURNING phone_number_id, connected_via, pin_encrypted',
    [req.params.id, req.merchantId],
  );
  if (!n) throw new HttpError(404, 'Numéro introuvable');
  if (n.connected_via === 'hosted' && n.pin_encrypted) {
    try {
      const host = await hostAccount();
      if (!host) throw new Error('compte hôte indisponible');
      await whatsapp.deregisterNumber({ phoneNumberId: n.phone_number_id, token: host.token });
    } catch (err) {
      logger.error({ phoneNumberId: n.phone_number_id, err: err.message, code: err.meta?.code },
        'numéro hébergé supprimé mais pas désenregistré chez Meta');
    }
  }
  res.status(204).end();
});

module.exports = router;
module.exports.connectSchema = connectSchema;
module.exports.connectExisting = connectExisting;
