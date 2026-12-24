const express = require('express');
const config = require('../config');
const logger = require('../logger');
const handbackLink = require('../services/handback-link');

// Page publique du bouton « Rendre la main à Julie » (e-mail d'alerte).
// GET : simple confirmation (les messageries qui ouvrent les liens à l'avance ne déclenchent rien).
// POST : Julie reprend la conversation. Lien signé, à usage unique, valable 7 jours.
const router = express.Router();

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));
const who = (c) => esc(`${c.customer_name ? `${c.customer_name} (` : ''}+${c.customer_wa_id}${c.customer_name ? ')' : ''}`);

function page(res, status, { title, body }) {
  res.status(status).set('Cache-Control', 'no-store').set('Referrer-Policy', 'no-referrer').type('html').send(`<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <title>${esc(title)} — ${esc(config.COMPANY_NAME)}</title>
  <link rel="icon" href="/favicon.png" type="image/png" sizes="48x48">
  <link rel="stylesheet" href="/style.css">
</head>
<body>
<header class="top"><a class="brand" href="/" style="text-decoration:none"><img class="logo" src="/logo.png" alt="">${esc(config.COMPANY_NAME)}</a></header>
<main class="doc" style="text-align:center;max-width:520px">
<img src="/julie-avatar.svg" alt="" width="72" height="72" style="margin-top:24px">
<h1>${esc(title)}</h1>
${body}
</main>
</body>
</html>`);
}

const ERRORS = {
  invalid: { title: 'Lien non valide', text: 'Ce lien est incomplet ou abîmé.' },
  expired: { title: 'Lien expiré', text: 'Ce lien n’est plus valable (7 jours maximum).' },
  used: { title: 'Déjà fait', text: 'Julie a déjà repris cette conversation, ou un nouveau lien a été envoyé.' },
};
const errorPage = (res, code) => page(res, code === 'used' ? 409 : 400, {
  title: ERRORS[code].title,
  body: `<p>${ERRORS[code].text}</p><p><a href="/#conversations">Ouvrir mes conversations</a></p>`,
});

router.get('/:token', async (req, res) => {
  const r = await handbackLink.find(req.params.token);
  if (r.error) return errorPage(res, r.error);
  return page(res, 200, {
    title: 'Rendre la main à Julie ?',
    body: `<p>Julie va de nouveau répondre à ${who(r.conversation)} sur WhatsApp.</p>
<form method="post" style="margin:28px 0"><button type="submit" class="btn btn-lg">Oui, rendre la main à Julie</button></form>`,
  });
});

router.post('/:token', async (req, res) => {
  const r = await handbackLink.use(req.params.token);
  if (r.error) return errorPage(res, r.error);
  logger.info({ conversationId: r.conversation.id }, 'main rendue à Julie depuis l’e-mail');
  return page(res, 200, {
    title: 'C’est fait',
    body: `<p>Julie répond de nouveau à ${who(r.conversation)}.</p><p>Vous pouvez fermer cette page.</p>`,
  });
});

module.exports = router;
