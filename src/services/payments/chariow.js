const crypto = require('node:crypto');
const config = require('../../config');

// Chariow : page de paiement hébergée par paiement (produit = formule).
// La vente est confirmée par un Pulse signé (successful.sale), puis relue par
// l'API avant d'activer l'abonnement. « Vérifier le paiement » relit aussi l'API.
// Les anciennes formules (starter_2026…) gardent la variable de leur nom d'origine.
const productFor = (plan) => config[`CHARIOW_PRODUCT_${plan.replace(/_2026$/, '').toUpperCase()}`];

async function call(method, path, body) {
  const res = await fetch(`${config.CHARIOW_BASE_URL.replace(/\/$/, '')}${path}`, {
    method,
    headers: { Authorization: `Bearer ${config.CHARIOW_API_KEY}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`Chariow ${res.status}: ${data.message || JSON.stringify(data).slice(0, 200)}`);
    err.status = res.status;
    err.data = data;
    // Raison lisible renvoyée par Chariow (clé refusée, produit non publié, champ invalide…)
    const details = data.errors && typeof data.errors === 'object'
      ? Object.values(data.errors).flat().filter((v) => typeof v === 'string').join(' · ') : '';
    if (res.status === 401 || res.status === 403) err.userMessage = 'clé API Chariow refusée';
    else if (res.status === 429) err.userMessage = 'trop de demandes, réessayez dans une minute';
    else if (res.status < 500) err.userMessage = [data.message, details].filter(Boolean).join(' : ').slice(0, 300) || `erreur ${res.status}`;
    throw err;
  }
  return data.data ?? data;
}

function splitName(name) {
  const parts = String(name || 'Client Whazia').trim().split(/\s+/);
  const first = parts.shift().slice(0, 50);
  return { first_name: first, last_name: (parts.join(' ') || first).slice(0, 50) };
}

function verifySignature(rawBody, header) {
  if (!config.CHARIOW_PULSE_SECRET || !header) return false;
  const expected = `sha256=${crypto.createHmac('sha256', config.CHARIOW_PULSE_SECRET).update(rawBody).digest('hex')}`;
  const a = Buffer.from(String(header));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = {
  name: 'chariow',
  fixedAmount: true,
  needsPhone: true,
  productFor,
  verifySignature,
  paymentUrl: (payment) => payment.checkout_url || null,
  instructions: () => 'Finalisez le paiement avec le bouton « Payer ». Votre abonnement s\'active automatiquement dès la confirmation.',

  async initiate({ payment, phone, customer }) {
    if (!phone) return { status: 'failed', failureReason: 'Numéro de téléphone manquant' };
    const data = await call('POST', '/checkout', {
      product_id: productFor(payment.plan),
      email: customer.email,
      ...splitName(customer.name),
      phone: { number: phone.replace(/^242/, ''), country_code: 'CG' },
      custom_metadata: { whazia_payment_id: payment.id, whazia_reference: payment.reference },
      ...(config.APP_URL ? { redirect_url: `${config.APP_URL.replace(/\/$/, '')}/?paiement=${payment.id}` } : {}),
    });
    if (data.step === 'payment' && data.payment?.checkout_url) {
      return {
        status: 'pending',
        providerRef: data.purchase?.id ?? null,
        checkoutUrl: data.payment.checkout_url,
        instructions: module.exports.instructions(),
      };
    }
    if (data.step === 'already_purchased') {
      return { status: 'failed', failureReason: 'Chariow considère ce produit déjà acheté : il doit être de type « Licence » pour être racheté chaque mois.' };
    }
    return { status: 'failed', failureReason: 'Paiement non créé par Chariow' };
  },

  async fetchStatus(payment) {
    if (!payment.provider_ref) return { status: 'pending' };
    const sale = await call('GET', `/sales/${encodeURIComponent(payment.provider_ref)}`);
    if (sale.product?.id && sale.product.id !== productFor(payment.plan)) {
      return { status: 'failed', failureReason: 'Produit Chariow différent de la formule choisie' };
    }
    if (sale.status === 'completed' || sale.status === 'settled') return { status: 'completed', providerRef: sale.id };
    if (sale.status === 'failed') return { status: 'failed', failureReason: 'Paiement refusé' };
    if (sale.status === 'abandoned') return { status: 'failed', failureReason: 'Paiement abandonné' };
    return { status: 'pending' };
  },
};
