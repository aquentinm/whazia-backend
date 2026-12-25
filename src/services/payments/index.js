const config = require('../../config');

// Interface d'un prestataire de paiement :
//   name                                   identifiant stocké dans payments.provider
//   initiate({ payment, phone, operator }) → { status: 'pending' | 'failed', providerRef?, failureReason?, instructions? }
//   fetchStatus(payment)  (facultatif)     → { status: 'pending' | 'completed' | 'failed', providerRef?, failureReason? }
// Un paiement « completed » prolonge l'abonnement (services/billing.completePayment).
const providers = {
  manual: require('./manual'),
  goespay: require('./goespay'),
  chariow: require('./chariow'),
  pawapay: require('./pawapay'),
  openpay: require('./openpay'),
};

const byName = (name) => providers[name] || null;
const current = () => providers[config.PAYMENT_PROVIDER];

module.exports = { byName, current, providers };
