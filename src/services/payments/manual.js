const config = require('../../config');

// Paiement manuel : le marchand envoie l'argent par Mobile Money au numéro de
// Whazia avec la référence du paiement, puis l'admin confirme dans /admin.
function instructions(payment) {
  const amount = payment.amount.toLocaleString('fr-FR');
  const to = [
    config.MANUAL_PAYMENT_MTN && `MTN MoMo ${config.MANUAL_PAYMENT_MTN}`,
    config.MANUAL_PAYMENT_AIRTEL && `Airtel Money ${config.MANUAL_PAYMENT_AIRTEL}`,
  ].filter(Boolean);
  const dest = to.length ? to.join(' ou ') : 'le numéro communiqué par Whazia';
  const name = config.MANUAL_PAYMENT_NAME ? ` (${config.MANUAL_PAYMENT_NAME})` : '';
  return `Envoyez ${amount} FCFA à ${dest}${name} en indiquant la référence ${payment.reference}. `
    + 'Votre abonnement sera activé dès réception (sous 24 h ouvrées).';
}

module.exports = {
  name: 'manual',
  instructions,
  async initiate({ payment }) {
    return { status: 'pending', instructions: instructions(payment) };
  },
};
