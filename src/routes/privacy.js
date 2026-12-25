const config = require('../config');

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

// Politique de confidentialité publique (exigée par Meta pour publier l'app).
function privacyPage(_req, res) {
  const company = esc(config.COMPANY_NAME);
  const email = config.CONTACT_EMAIL ? esc(config.CONTACT_EMAIL) : null;
  const contact = email ? `<a href="mailto:${email}">${email}</a>` : 'l’adresse de contact indiquée par votre marchand';
  const updated = esc(config.PRIVACY_UPDATED_AT);

  res.type('html').send(`<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Politique de confidentialité — ${company}</title>
  <link rel="icon" href="/logo.svg" type="image/svg+xml">
  <link rel="stylesheet" href="/style.css">
</head>
<body>
<header class="top"><a class="brand" href="/" style="text-decoration:none"><img class="logo" src="/logo.svg" alt="">${company}</a></header>
<main class="doc">
<h1>Politique de confidentialité</h1>
<p>Dernière mise à jour : ${updated}</p>

<p>${company} est un service qui permet à des commerçants et à des petites entreprises (les « marchands ») de répondre automatiquement à leurs clients sur WhatsApp grâce à un assistant d’intelligence artificielle. Cette page explique quelles données nous traitons, pourquoi, et comment les faire supprimer.</p>

<h2>1. Données traitées</h2>
<ul>
  <li><strong>Données des marchands</strong> : nom de la boutique, secteur, adresse email, mot de passe (conservé uniquement sous forme chiffrée irréversible), informations de la boutique et catalogue qu’ils saisissent, identifiants de leur numéro WhatsApp Business et jeton d’accès Meta (conservé chiffré).</li>
  <li><strong>Données des clients qui écrivent à un marchand sur WhatsApp</strong> : numéro de téléphone WhatsApp, nom de profil WhatsApp, contenu des messages échangés, date et statut de distribution des messages.</li>
</ul>
<p>Les paiements ont lieu chez un prestataire externe. Si vous nous envoyez la capture d’un reçu pour activer votre abonnement, l’image est lue automatiquement (Anthropic), puis supprimée après 90 jours ; le montant, la date, le bénéficiaire et la référence sont conservés. Les e-mails d’encaissement de notre prestataire de paiement peuvent être lus pour confirmer votre paiement ; nous en gardons le montant, la date et la référence. Nous ne collectons aucun code ni numéro de carte et nous ne vendons aucune donnée.</p>

<h2>2. Pourquoi nous les utilisons</h2>
<ul>
  <li>Recevoir les messages adressés au numéro WhatsApp du marchand et y répondre en son nom.</li>
  <li>Permettre au marchand de consulter l’historique des conversations et de reprendre la main.</li>
  <li>Assurer la sécurité et le bon fonctionnement du service.</li>
</ul>
<p>Le marchand est responsable de l’utilisation qu’il fait de ses conversations avec ses clients ; ${company} agit pour son compte.</p>

<h2>3. Prestataires</h2>
<p>Pour fonctionner, le service transmet des données aux prestataires suivants, uniquement dans la mesure nécessaire :</p>
<ul>
  <li><strong>Meta Platforms (WhatsApp Business Platform)</strong> : acheminement des messages WhatsApp.</li>
  <li><strong>Anthropic</strong> : génération des réponses de l’assistant (le contenu de la conversation et les informations de la boutique lui sont transmis pour produire chaque réponse).</li>
  <li><strong>Railway</strong> : hébergement du serveur et de la base de données.</li>
</ul>
<p>Ces prestataires peuvent traiter les données hors du pays de l’utilisateur.</p>

<h2>4. Durée de conservation</h2>
<p>Les conversations sont conservées tant que le compte du marchand est actif, afin qu’il puisse en consulter l’historique. Elles sont supprimées lorsque le marchand supprime son compte ou son numéro WhatsApp, ou sur demande (voir ci-dessous).</p>

<h2>5. Sécurité</h2>
<p>Les échanges avec le service sont chiffrés (HTTPS), les jetons d’accès Meta sont chiffrés en base de données et l’accès aux données de chaque marchand est limité à son propre compte.</p>

<h2 id="suppression">6. Vos droits et la suppression de vos données</h2>
<p>Vous pouvez demander l’accès à vos données, leur correction ou leur suppression :</p>
<ul>
  <li><strong>Client d’un marchand</strong> : écrivez à ${contact} en indiquant votre numéro WhatsApp et le nom de la boutique concernée. Vos messages et votre numéro seront supprimés de nos systèmes.</li>
  <li><strong>Marchand</strong> : écrivez à ${contact} depuis l’adresse email de votre compte pour supprimer votre compte et toutes les données associées (boutique, catalogue, conversations).</li>
</ul>
<p>Nous traitons les demandes dans un délai de 30 jours.</p>

<h2>7. Contact</h2>
<p>Pour toute question sur cette politique : ${contact}.</p>
</main>
<script src="/julie.js"></script>
</body>
</html>`);
}

module.exports = { privacyPage };
