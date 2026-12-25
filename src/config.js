require('dotenv').config({ quiet: true });
const { z } = require('zod');

// Identifiant Meta saisi à la main : on garde les chiffres (espaces, guillemets ou
// libellé collés par erreur n'empêchent pas le démarrage). Vide = absent.
const metaId = z.preprocess(
  (v) => (typeof v === 'string' ? v.replace(/\D/g, '') || undefined : v),
  z.string().optional(),
);
// Token collé à la main : sans espaces, retours à la ligne, guillemets ni « Bearer ».
const pastedToken = z.preprocess(
  (v) => (typeof v === 'string' ? v.replace(/["'\s]/g, '').replace(/^bearer(?=EA)/i, '') || undefined : v),
  z.string().optional(),
);

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().default(3000),
  LOG_LEVEL: z.string().default('info'),
  CORS_ORIGIN: z.string().default('*'),

  // Page /privacy
  COMPANY_NAME: z.string().default('Whazia'),
  CONTACT_EMAIL: z.email().optional(),
  PRIVACY_UPDATED_AT: z.string().default('11 décembre 2026'),

  DATABASE_URL: z.string().min(1),
  DATABASE_SSL: z.stringbool().default(false),
  DB_POOL_MAX: z.coerce.number().default(10),

  JWT_SECRET: z.string().min(32, 'JWT_SECRET doit faire au moins 32 caractères'),
  JWT_EXPIRES_IN: z.string().default('7d'),
  // 32 octets en hex (64 caractères) : chiffre les tokens Meta en base
  ENCRYPTION_KEY: z.string().regex(/^[0-9a-fA-F]{64}$/, 'ENCRYPTION_KEY : 64 caractères hexadécimaux'),

  ANTHROPIC_API_KEY: z.string().optional(),
  ANTHROPIC_MODEL: z.string().default('claude-opus-5-5'),
  AGENT_EFFORT: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).default('low'),
  AGENT_HISTORY_LIMIT: z.coerce.number().default(30),
  // Réponses maximum de l'agent à un même client sur 24 h (0 = sans plafond).
  DAILY_REPLY_CAP: z.coerce.number().int().min(0).default(30),
  // Julie, assistante commerciale de la page d'accueil (route publique).
  SALES_CHAT_MODEL: z.string().default('claude-haiku-5-5'),
  SALES_CHAT_PER_IP_HOUR: z.coerce.number().int().min(1).default(30),
  SALES_CHAT_DAILY_LIMIT: z.coerce.number().int().min(0).default(3000),
  // Numéros WhatsApp de Whazia où l'agent est Julie (même prompt que la bulle), séparés par des
  // virgules : phone_number_id Meta ou numéro affiché (ex. 242050621003). Pas de quota d'abonnement.
  SALES_WHATSAPP_NUMBERS: z.string().optional(),

  // Transcription des messages vocaux WhatsApp (API compatible OpenAI /audio/transcriptions).
  // Par défaut Groq, Whisper large v3 turbo. Sans clé, l'agent demande poliment d'écrire.
  TRANSCRIPTION_API_KEY: pastedToken,
  TRANSCRIPTION_URL: z.string().default('https://api.groq.com/openai/v1/audio/transcriptions'),
  TRANSCRIPTION_MODEL: z.string().default('whisper-large-v3-turbo'),
  // Code langue ISO (ex. fr) pour forcer la langue ; vide = détection automatique.
  TRANSCRIPTION_LANGUAGE: z.string().optional(),

  META_APP_ID: metaId,
  META_APP_SECRET: z.string().min(1),
  // Bouton « Connecter WhatsApp » (Embedded Signup) : ID de la configuration
  // Facebook Login for Business. Absent = seule la saisie manuelle est proposée.
  META_ES_CONFIG_ID: metaId,
  // Numéros des marchands connectés par code SMS : hébergés sur le WABA de Whazia.
  // Sans ces variables, on reprend le WABA et le token du numéro de Whazia (SALES_WHATSAPP_NUMBERS).
  HOST_WABA_ID: metaId,
  HOST_ACCESS_TOKEN: pastedToken,
  META_WEBHOOK_VERIFY_TOKEN: z.string().min(1),
  META_API_VERSION: z.string().default('v23.0'),
  META_GRAPH_URL: z.string().default('https://graph.facebook.com'),

  // Abonnements
  // Essai plafonné à 3 jours, même si une valeur plus grande est configurée.
  TRIAL_DAYS: z.coerce.number().int().min(0).default(3).transform((d) => Math.min(d, 3)),
  TRIAL_CONVERSATIONS: z.coerce.number().int().min(0).default(50),
  OVERAGE_PRICE: z.coerce.number().int().min(0).default(50),
  GRACE_DAYS: z.coerce.number().int().min(0).default(3),
  // Rappels par email 24 h avant la fin de l'essai ou de l'abonnement (Resend).
  // Sans clé, seul le bandeau de l'espace marchand prévient.
  RESEND_API_KEY: z.string().optional(),
  MAIL_FROM: z.string().optional(),
  REMINDER_INTERVAL_MINUTES: z.coerce.number().int().min(1).default(30),
  // Julie répond aux e-mails de l'adresse de contact (boîte Gmail connectée depuis /admin).
  // Identifiants OAuth « Application Web » de Google Cloud ; URI de redirection :
  // APP_URL/api/v1/gmail/callback. Sans eux, la fonction est désactivée.
  GMAIL_CLIENT_ID: z.string().optional(),
  GMAIL_CLIENT_SECRET: z.string().optional(),
  GMAIL_POLL_SECONDS: z.coerce.number().int().min(30).default(120),
  GMAIL_DAILY_LIMIT: z.coerce.number().int().min(0).default(200),
  // Alerte e-mail quand Julie confie une conversation (WhatsApp ou e-mail) à l'équipe.
  ALERT_EMAIL: z.preprocess((v) => (typeof v === 'string' ? v.trim().replace(/^["']|["']$/g, '') || undefined : v), z.email().optional()),
  // Jeton d'accès à /admin (activation manuelle des abonnements). Absent = admin désactivé.
  ADMIN_TOKEN: z.string().min(24, 'ADMIN_TOKEN doit faire au moins 24 caractères').optional(),

  // Paiement : goespay (lien de paiement par formule, confirmé par l'admin),
  // manual (virement Mobile Money confirmé par l'admin) pawapay ou openpay (automatiques, MTN et Airtel Congo)
  PAYMENT_PROVIDER: z.enum(['goespay', 'chariow', 'manual', 'pawapay', 'openpay']).default('goespay'),
  // Capture du reçu (GoesPay, manuel) : activation d'après la capture, plafonnée le temps du contrôle.
  GOESPAY_SENDER_DOMAIN: z.string().trim().min(4).default('goespay.io'), // domaine des e-mails d'encaissement
  // À activer seulement si une vente par lien GoesPay produit bien un e-mail « Deposit successfully completed »
  // du montant exact : ces e-mails peuvent aussi annoncer une simple recharge du portefeuille.
  GOESPAY_DEPOSITS_ARE_SALES: z.stringbool().default(false),
  RECEIPT_AUTO_ACTIVATE: z.stringbool().default(true),
  RECEIPT_PAYEES: z.string().default('GoesPay'), // bénéficiaires acceptés, séparés par des virgules (nom affiché sur vos reçus)
  RECEIPT_DAILY_LIMIT: z.coerce.number().int().min(0).default(10),
  PROBATION_DAYS: z.coerce.number().int().min(0).default(3),
  PROBATION_QUOTA_PERCENT: z.coerce.number().int().min(1).max(100).default(20),
  // Chariow : activation automatique (Pulse signé + vérification de la vente par l'API)
  CHARIOW_API_KEY: z.string().optional(),
  CHARIOW_PULSE_SECRET: z.string().optional(),
  CHARIOW_BASE_URL: z.string().default('https://api.chariow.com/v1'),
  CHARIOW_PRODUCT_STARTER: z.string().optional(),
  CHARIOW_PRODUCT_ESSENTIEL: z.string().optional(),
  CHARIOW_PRODUCT_PRO: z.string().optional(),
  CHARIOW_PRODUCT_BUSINESS: z.string().optional(),
  // Adresse publique de Whazia (retour après paiement), ex. https://web-production-052c8737.up.railway.app
  APP_URL: z.string().optional(),
  MANUAL_PAYMENT_MTN: z.string().optional(),
  MANUAL_PAYMENT_AIRTEL: z.string().optional(),
  MANUAL_PAYMENT_NAME: z.string().optional(),
  PAWAPAY_API_TOKEN: z.string().optional(),
  PAWAPAY_BASE_URL: z.string().default('https://api.sandbox.pawapay.io'),
  OPENPAY_API_KEY: z.string().optional(),
  OPENPAY_BASE_URL: z.string().default('https://api.openpay-cg.com/v1'),
});

const parsed = schema
  .refine((c) => c.PAYMENT_PROVIDER !== 'pawapay' || c.PAWAPAY_API_TOKEN, {
    path: ['PAWAPAY_API_TOKEN'], message: 'requis quand PAYMENT_PROVIDER=pawapay',
  })
  .refine((c) => c.PAYMENT_PROVIDER !== 'openpay' || c.OPENPAY_API_KEY, {
    path: ['OPENPAY_API_KEY'], message: 'requis quand PAYMENT_PROVIDER=openpay',
  })
  .refine((c) => c.PAYMENT_PROVIDER !== 'chariow'
    || (c.CHARIOW_API_KEY && c.CHARIOW_PULSE_SECRET), {
    path: ['CHARIOW_API_KEY'],
    message: 'PAYMENT_PROVIDER=chariow exige CHARIOW_API_KEY et CHARIOW_PULSE_SECRET',
  })
  .safeParse(process.env);
if (!parsed.success) {
  const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
  // eslint-disable-next-line no-console
  console.error(`Configuration invalide :\n${issues}`);
  process.exit(1);
}

module.exports = parsed.data;
