const { findPlan } = require('../billing-plans');

// GoesPay : un lien de paiement fixe par formule. GoesPay ne publie ni API ni
// webhook : le marchand envoie la capture de son reçu (services/payment-proof.js) ou l'admin confirme.
function paymentUrl(payment) {
  return findPlan(payment.plan)?.payment_url || null;
}

function instructions(payment) {
  const amount = payment.amount.toLocaleString('fr-FR');
  return `Payez ${amount} FCFA avec le bouton « Payer », puis envoyez ici la capture du reçu, avec le montant, la date et la référence de la transaction bien visibles. `
    + "Votre abonnement s'active automatiquement dès que le paiement est vérifié ; en cas de doute, l'équipe s'en charge sous 24 h ouvrées. "
    + `Référence Whazia : ${payment.reference}.`;
}

module.exports = {
  name: 'goespay',
  fixedAmount: true,
  paymentUrl,
  instructions,
  async initiate({ payment }) {
    return { status: 'pending', instructions: instructions(payment) };
  },
};
