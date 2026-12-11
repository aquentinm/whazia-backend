const config = require('../../config');

// pawaPay (API v2) : le client reçoit une demande de validation sur son
// téléphone (USSD / code PIN Mobile Money). Opérateurs du Congo-Brazzaville.
const PROVIDERS = { mtn: 'MTN_MOMO_COG', airtel: 'AIRTEL_COG' };

async function call(method, path, body) {
  const res = await fetch(`${config.PAWAPAY_BASE_URL.replace(/\/$/, '')}${path}`, {
    method,
    headers: { Authorization: `Bearer ${config.PAWAPAY_API_TOKEN}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`pawaPay ${res.status}: ${data.failureReason?.failureMessage || JSON.stringify(data).slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

module.exports = {
  name: 'pawapay',
  PROVIDERS,
  instructions: () => 'Validez le paiement sur votre téléphone avec votre code Mobile Money, puis cliquez sur « Vérifier le paiement ».',

  async initiate({ payment, phone, operator }) {
    const provider = PROVIDERS[operator];
    if (!phone || !provider) return { status: 'failed', failureReason: 'Numéro Mobile Money ou opérateur manquant' };
    const data = await call('POST', '/v2/deposits', {
      depositId: payment.id,
      amount: String(payment.amount),
      currency: 'XAF',
      payer: { type: 'MMO', accountDetails: { phoneNumber: phone, provider } },
      customerMessage: 'Abonnement Whazia',
    });
    if (data.status === 'ACCEPTED' || data.status === 'DUPLICATE_IGNORED') {
      return {
        status: 'pending',
        providerRef: payment.id,
        instructions: module.exports.instructions(),
      };
    }
    return { status: 'failed', failureReason: data.failureReason?.failureMessage || 'Paiement refusé par l\'opérateur' };
  },

  async fetchStatus(payment) {
    const data = await call('GET', `/v2/deposits/${payment.id}`);
    if (data.status !== 'FOUND') return { status: 'pending' };
    const d = data.data || {};
    if (d.status === 'COMPLETED') return { status: 'completed', providerRef: d.providerTransactionId || payment.id };
    if (d.status === 'FAILED') return { status: 'failed', failureReason: d.failureReason?.failureMessage || 'Paiement refusé' };
    return { status: 'pending' };
  },
};
