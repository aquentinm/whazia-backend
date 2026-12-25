const config = require('../../config');

// OpenPay (Congo-Brazzaville) : le client valide sur son téléphone avec son code MTN MoMo ou
// Airtel Money. Le statut est toujours relu auprès de l'API avant d'activer un abonnement.
const PROVIDERS = { mtn: 'MTN', airtel: 'AIRTEL' };

async function call(method, path, body, headers = {}) {
  const res = await fetch(`${config.OPENPAY_BASE_URL.replace(/\/$/, '')}${path}`, {
    method,
    headers: { 'XO-API-KEY': config.OPENPAY_API_KEY, Accept: 'application/json', 'Content-Type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`OpenPay ${res.status}: ${data.error || data.message || data.code || 'erreur'}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

module.exports = {
  name: 'openpay',
  needsPhone: true,
  needsOperator: true,
  instructions: () => 'Validez le paiement sur votre téléphone avec votre code Mobile Money, puis cliquez sur « Vérifier le paiement ». Votre abonnement s\'active automatiquement.',

  async initiate({ payment, phone, operator, customer }) {
    const provider = PROVIDERS[operator];
    if (!phone || !provider) return { status: 'failed', failureReason: 'Numéro Mobile Money ou opérateur manquant' };
    const create = () => call('POST', '/transaction/payment', {
      amount: payment.amount,
      payment_phone_number: phone,
      provider,
      customer_external_id: payment.merchant_id,
      customer: { name: customer?.name || 'Client Whazia', phone },
      metadata: { whazia_payment_id: payment.id, whazia_reference: payment.reference },
    }, { 'Idempotency-Key': payment.id });
    let data;
    try {
      data = await create();
    } catch (err) {
      // Coupure ou panne : la même clé retrouve la demande déjà créée au lieu d'en lancer une seconde.
      if (err.status && err.status < 500) throw err;
      data = await create();
    }
    if (['failed', 'cancelled'].includes(data.status) || !data.reference) {
      return { status: 'failed', failureReason: data.message || 'Paiement refusé par l\'opérateur' };
    }
    return { status: 'pending', providerRef: data.reference, instructions: module.exports.instructions() };
  },

  async fetchStatus(payment) {
    if (!payment.provider_ref) return { status: 'pending' };
    const d = await call('GET', `/transaction/status/${encodeURIComponent(payment.provider_ref)}`);
    if (d.status === 'success') {
      // La transaction doit être celle de ce paiement, du bon montant.
      if (d.type !== 'payment' || Number(d.amount) !== payment.amount || d.metadata?.whazia_payment_id !== payment.id) {
        throw new Error('OpenPay : transaction sans rapport avec ce paiement');
      }
      return { status: 'completed', providerRef: d.reference };
    }
    if (d.status === 'failed' || d.status === 'cancelled') return { status: 'failed', failureReason: d.message || 'Paiement refusé' };
    return { status: 'pending' };
  },
};
