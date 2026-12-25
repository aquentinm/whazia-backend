const { findPlan } = require('../billing-plans');

// GoesPay : un lien de paiement fixe par formule. GoesPay ne publie ni API ni
// webhook : l'admin vérifie la réception puis confirme dans /admin.
function paymentUrl(payment) {
  return findPlan(payment.plan)?.payment_url || null;
}

function instructions(payment) {
  const amount = payment.amount.toLocaleString('fr-FR');
  return `Payez ${amount} FCFA avec le bouton « Payer » en indiquant la référence ${payment.reference} `
    + '(dans le motif, ou envoyez-la-nous avec la capture du reçu). '
    + 'Votre abonnement sera activé dès réception (sous 24 h ouvrées).';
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
