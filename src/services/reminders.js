const db = require('../db/pool');
const config = require('../config');
const logger = require('../logger');
const mailer = require('./mailer');
const { PLANS, findPlan } = require('./billing-plans');

const DAY = 24 * 3600 * 1000;

const when = (d) => new Date(d).toLocaleString('fr-FR', {
  day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Brazzaville',
});

function message(kind, row) {
  const link = config.APP_URL ? `\n\nRendez-vous dans votre espace : ${config.APP_URL.replace(/\/$/, '')}/` : '';
  if (kind === 'trial_end') {
    return {
      subject: 'Votre essai Whazia se termine demain',
      text: `Bonjour ${row.name},\n\nVotre essai gratuit Whazia se termine le ${when(row.due_at)}. `
        + "Après cette date, votre agent ne répondra plus à vos clients sur WhatsApp.\n\n"
        + `Pour continuer, choisissez une formule dans la rubrique Abonnement (à partir de ${PLANS.starter.price.toLocaleString('fr-FR')} FCFA par mois).`
        + `${link}\n\nL'équipe Whazia`,
    };
  }
  const plan = findPlan(row.plan);
  const price = (p) => `${p.price.toLocaleString('fr-FR')} FCFA`;
  const renew = plan?.legacy
    ? `Cette formule n'est plus proposée : choisissez ${Object.values(PLANS).map((p) => `${p.name} (${price(p)} par mois)`).join(' ou ')} dans la rubrique Abonnement `
    : `Renouvelez-la dans la rubrique Abonnement (${plan ? price(plan) : ''}) `;
  return {
    subject: 'Votre abonnement Whazia arrive à échéance demain',
    text: `Bonjour ${row.name},\n\nVotre formule ${plan?.name ?? row.plan} arrive à échéance le ${when(row.due_at)}. `
      + renew
      + `pour que votre agent continue de répondre. Sans renouvellement, il s'arrêtera ${config.GRACE_DAYS} jours après l'échéance.`
      + `${link}\n\nL'équipe Whazia`,
  };
}

// Envoie, une seule fois par échéance, un rappel aux marchands dont l'essai ou
// la période payée se termine dans moins de 24 h.
async function runReminders(now = new Date()) {
  const { rows } = await db.query(
    `SELECT s.merchant_id, s.plan, m.name, m.email,
            CASE WHEN s.paid_until IS NULL THEN 'trial_end' ELSE 'renewal' END AS kind,
            COALESCE(s.paid_until, s.trial_ends_at) AS due_at
     FROM subscriptions s JOIN merchants m ON m.id = s.merchant_id
     WHERE COALESCE(s.paid_until, s.trial_ends_at) > $1
       AND COALESCE(s.paid_until, s.trial_ends_at) <= $2`,
    [now, new Date(now.getTime() + DAY)],
  );
  let sent = 0;
  for (const row of rows) {
    const { rowCount } = await db.query(
      `INSERT INTO billing_reminders (merchant_id, kind, due_at, channel) VALUES ($1,$2,$3,$4)
       ON CONFLICT DO NOTHING`,
      [row.merchant_id, row.kind, row.due_at, mailer.configured() ? 'email' : 'dashboard'],
    );
    if (!rowCount) continue;
    try {
      await mailer.sendEmail({ to: row.email, ...message(row.kind, row) });
      sent += 1;
    } catch (err) {
      // Échec : on retire la trace pour réessayer au prochain passage.
      await db.query('DELETE FROM billing_reminders WHERE merchant_id = $1 AND kind = $2 AND due_at = $3',
        [row.merchant_id, row.kind, row.due_at]);
      logger.error({ err: err.message, merchantId: row.merchant_id }, 'rappel non envoyé');
    }
  }
  if (rows.length) logger.info({ due: rows.length, sent }, 'rappels de fin d\'essai / d\'abonnement');
  return { due: rows.length, sent };
}

module.exports = { runReminders, message };
