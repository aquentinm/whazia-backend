// Formules (XAF / mois) et lien de paiement GoesPay de chacune.
// Le dépassement est facturé OVERAGE_PRICE par conversation.
const PLANS = {
  starter: {
    id: 'starter', name: 'Starter', price: 9900, conversations: 150, payment_url: 'https://goespay.io/pay/ZGXDSMM2',
  },
  essentiel: {
    id: 'essentiel', name: 'Essentiel', price: 19900, conversations: 400, payment_url: 'https://goespay.io/pay/M2WT9S5G',
  },
  pro: {
    id: 'pro', name: 'Pro', price: 49900, conversations: 1000, payment_url: 'https://goespay.io/pay/YS2XWNZM',
  },
  business: {
    id: 'business', name: 'Business', price: 119000, conversations: 3000, payment_url: 'https://goespay.io/pay/B2KVRT7T',
  },
};

module.exports = { PLANS };
