const config = require('../config');
const logger = require('../logger');
const mailer = require('./mailer');
const handbackLink = require('./handback-link');

// Alerte par e-mail à ALERT_EMAIL (à défaut CONTACT_EMAIL) quand Julie confie une conversation à l'équipe.
// Une alerte envoyée par la boîte connectée à elle-même n'est jamais traitée par Julie (expéditeur = la boîte).
// Envoi par la boîte Gmail connectée (depuis /admin), sinon par Resend.
const site = () => (config.APP_URL ? config.APP_URL.replace(/\/+$/, '') : null);

async function sendAlert({ subject, text, html }) {
  const to = config.ALERT_EMAIL || config.CONTACT_EMAIL;
  if (!to) return { sent: false };
  const gmail = require('./gmail'); // chargé ici : gmail.js utilise aussi ce module
  try {
    if (await gmail.canSend()) {
      await gmail.sendPlain({ to, subject, text, html });
      return { sent: true, via: 'gmail' };
    }
    const r = await mailer.sendEmail({ to, subject, text, html });
    return { ...r, via: 'resend' };
  } catch (err) {
    logger.error({ err: err.message }, 'alerte e-mail non envoyée');
    return { sent: false };
  }
}

const clip = (s, n = 1000) => (String(s || '').length > n ? `${String(s).slice(0, n)}…` : String(s || ''));

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

async function whatsappHandoff({ conversationId, customer, name, reason, lastMessage }) {
  // Bouton « Rendre la main à Julie » : lien signé, à usage unique, valable 7 jours.
  let handback = null;
  if (site() && conversationId) {
    handback = await handbackLink.create(conversationId)
      .then((p) => `${site()}${p}`)
      .catch((err) => { logger.error({ err: err.message }, 'lien « rendre la main » non créé'); return null; });
  }
  const who = `${name ? `${name}, ` : ''}+${customer}`;
  const back = handback ? `\n\nRendre la main à Julie (un clic, sans connexion) :\n${handback}` : '';
  const link = site() ? `\n\nVoir la conversation : ${site()}/#conversations (espace marchand de Whazia, rubrique « Conversations WhatsApp »).` : '';
  const text = `Julie a transféré une conversation WhatsApp à l'équipe. Elle ne répondra plus à ce client tant que vous ne lui aurez pas rendu la main.\n\n`
    + `Client : ${who}\nWhatsApp : https://wa.me/${customer}\nMotif : ${reason || 'non précisé'}\n\n`
    + `Dernier message du client :\n${clip(lastMessage)}${back}${link}`;
  const html = handback ? `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#1f2937;max-width:560px">
<p>Julie a transféré une conversation WhatsApp à l'équipe. Elle ne répondra plus à ce client tant que vous ne lui aurez pas rendu la main.</p>
<p><strong>Client :</strong> ${esc(who)}<br><strong>WhatsApp :</strong> <a href="https://wa.me/${esc(customer)}">wa.me/${esc(customer)}</a><br><strong>Motif :</strong> ${esc(reason || 'non précisé')}</p>
<p><strong>Dernier message du client :</strong><br>${esc(clip(lastMessage)).replace(/\n/g, '<br>')}</p>
<p style="margin:28px 0"><a href="${esc(handback)}" style="background:#128c4a;color:#ffffff;text-decoration:none;font-weight:bold;padding:14px 24px;border-radius:8px;display:inline-block">Rendre la main à Julie</a></p>
<p style="font-size:13px;color:#6b7280">Le bouton marche une seule fois, pendant 7 jours. <a href="${esc(site())}/#conversations">Voir la conversation</a></p>
</div>` : undefined;
  return sendAlert({ subject: `Julie vous transfère un client WhatsApp : +${customer}`, text, html });
}

function emailHandoff({ sender, subject, lastMessage }) {
  return sendAlert({
    subject: `Julie vous transfère un e-mail : ${sender}`,
    text: `Julie a répondu à ${sender} qu'un membre de l'équipe allait lui écrire, et ne répondra plus dans ce fil. `
      + `Le fil est marqué d'une étoile dans la boîte de contact.\n\nObjet : ${subject || '(sans objet)'}\n\n`
      + `Dernier message :\n${clip(lastMessage)}`,
  });
}

function paymentProof({ payment, merchant, receipt, reasons, activated }) {
  const amount = `${payment.amount.toLocaleString('fr-FR')} FCFA`;
  const admin = site() ? `${site()}/admin` : 'la page /admin de Whazia';
  const read = receipt
    ? `Lu sur la capture : ${receipt.montant ?? '?'} ${receipt.devise ?? ''}, le ${receipt.date_heure ?? '?'}, bénéficiaire ${receipt.beneficiaire ?? '?'}, référence ${receipt.reference ?? '?'}.`
    : "La capture n'a pas pu être lue.";
  return sendAlert({
    subject: activated ? `À contrôler : ${amount} de ${merchant.name}, abonnement activé` : `À valider : capture de ${amount} de ${merchant.name}`,
    text: `${activated
      ? `L'abonnement de ${merchant.name} (${merchant.email}) vient d'être activé d'après sa capture. Une capture peut être falsifiée : vérifiez que l'argent est bien sur votre compte GoesPay. Sans action de votre part, l'abonnement devient complet dans ${config.PROBATION_DAYS} jours.`
      : `${merchant.name} (${merchant.email}) a envoyé une capture qui n'a pas suffi à activer son abonnement.\nRaisons : ${reasons.join(' ; ')}.`}\n\n`
      + `${read}\nRéférence Whazia : ${payment.reference}\n\n`
      + `${activated ? "Argent reçu ou non, indiquez-le ici" : 'Voir la capture et décider'} : ${admin}`,
  });
}

function unmatchedPayment({ notice, reason }) {
  const amount = `${notice.amount.toLocaleString('fr-FR')} FCFA`;
  return sendAlert({
    subject: `Paiement de ${amount} reçu, client à identifier`,
    text: `GoesPay annonce un paiement de ${amount}, mais Whazia n'a pas pu le rattacher à un client : ${reason}.\n`
      + `Référence : ${notice.reference || 'absente'}\n\n`
      + `Si le client envoie la capture de son reçu, le rattachement se fera tout seul. Sinon : ${site() ? `${site()}/admin` : 'la page /admin de Whazia'}`,
  });
}

module.exports = { unmatchedPayment, paymentProof, sendAlert, whatsappHandoff, emailHandoff };
