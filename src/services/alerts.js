const config = require('../config');
const logger = require('../logger');
const mailer = require('./mailer');

// Alerte par e-mail à ALERT_EMAIL (à défaut CONTACT_EMAIL) quand Julie confie une conversation à l'équipe.
// Une alerte envoyée par la boîte connectée à elle-même n'est jamais traitée par Julie (expéditeur = la boîte).
// Envoi par la boîte Gmail connectée (depuis /admin), sinon par Resend.
const site = () => (config.APP_URL ? config.APP_URL.replace(/\/+$/, '') : null);

async function sendAlert({ subject, text }) {
  const to = config.ALERT_EMAIL || config.CONTACT_EMAIL;
  if (!to) return { sent: false };
  const gmail = require('./gmail'); // chargé ici : gmail.js utilise aussi ce module
  try {
    if (await gmail.canSend()) {
      await gmail.sendPlain({ to, subject, text });
      return { sent: true, via: 'gmail' };
    }
    const r = await mailer.sendEmail({ to, subject, text });
    return { ...r, via: 'resend' };
  } catch (err) {
    logger.error({ err: err.message }, 'alerte e-mail non envoyée');
    return { sent: false };
  }
}

const clip = (s, n = 1000) => (String(s || '').length > n ? `${String(s).slice(0, n)}…` : String(s || ''));

function whatsappHandoff({ customer, name, reason, lastMessage }) {
  const link = site() ? `\n\nVoir la conversation : ${site()}/#conversations (espace marchand de Whazia, rubrique « Conversations WhatsApp »).` : '';
  return sendAlert({
    subject: `Julie vous transfère un client WhatsApp : +${customer}`,
    text: `Julie a transféré une conversation WhatsApp à l'équipe. Elle ne répondra plus à ce client tant que vous ne lui aurez pas rendu la main.\n\n`
      + `Client : ${name ? `${name}, ` : ''}+${customer}\nWhatsApp : https://wa.me/${customer}\nMotif : ${reason || 'non précisé'}\n\n`
      + `Dernier message du client :\n${clip(lastMessage)}${link}`,
  });
}

function emailHandoff({ sender, subject, lastMessage }) {
  return sendAlert({
    subject: `Julie vous transfère un e-mail : ${sender}`,
    text: `Julie a répondu à ${sender} qu'un membre de l'équipe allait lui écrire, et ne répondra plus dans ce fil. `
      + `Le fil est marqué d'une étoile dans la boîte de contact.\n\nObjet : ${subject || '(sans objet)'}\n\n`
      + `Dernier message :\n${clip(lastMessage)}`,
  });
}

module.exports = { sendAlert, whatsappHandoff, emailHandoff };
