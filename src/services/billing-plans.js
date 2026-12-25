// Formules en vente (XAF / mois) et lien de paiement GoesPay de chacune.
// Le dépassement est facturé OVERAGE_PRICE par conversation.
const PLANS = {
  starter: {
    id: 'starter', name: 'Starter', price: 11900, conversations: 100, payment_url: 'https://goespay.io/pay/JCU597K2',
  },
  business: {
    id: 'business', name: 'Business', price: 34900, conversations: 300, payment_url: 'https://goespay.io/pay/HZNXU5JB',
  },
};

// Formules retirées de la vente : un abonné garde son quota jusqu'à la fin de la
// période payée, puis choisit une formule en vente. Le suffixe _2026 distingue les
// anciennes Starter et Business des nouvelles (migration 012). Pas de lien pour
// pro et business_2026 : leurs liens GoesPay n'affichaient pas le bon montant.
const LEGACY_PLANS = {
  starter_2026: {
    id: 'starter_2026', name: 'Starter', price: 9900, conversations: 150, legacy: true, payment_url: 'https://goespay.io/pay/ZGXDSMM2',
  },
  essentiel: {
    id: 'essentiel', name: 'Essentiel', price: 19900, conversations: 400, legacy: true, payment_url: 'https://goespay.io/pay/M2WT9S5G',
  },
  pro: {
    id: 'pro', name: 'Pro', price: 49900, conversations: 1000, legacy: true, payment_url: null,
  },
  business_2026: {
    id: 'business_2026', name: 'Business', price: 119000, conversations: 3000, legacy: true, payment_url: null,
  },
};

const findPlan = (id) => PLANS[id] || LEGACY_PLANS[id];

module.exports = { PLANS, LEGACY_PLANS, findPlan };
