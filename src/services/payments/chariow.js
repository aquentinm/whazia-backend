const crypto = require('node:crypto');
const config = require('../../config');
const logger = require('../../logger');
const { PLANS } = require('../billing-plans');

// Chariow : page de paiement hébergée par paiement (produit = formule).
// La vente est confirmée par un Pulse signé (successful.sale), puis relue par
// l'API avant d'activer l'abonnement. « Vérifier le paiement » relit aussi l'API.
// Les anciennes formules (starter_2026…) gardent la variable de leur nom d'origine.
const productFor = (plan) => config[`CHARIOW_PRODUCT_${plan.replace(/_2026$/, '').toUpperCase()}`];

async function call(method, path, body, { raw = false } = {}) {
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
  return raw ? data : data.data ?? data;
}

// Produits Chariow des formules en vente, retrouvés par l'API : publiés, de type
// « Licence » (rachetables chaque mois), au prix exact de la formule. Le produit de
// CHARIOW_PRODUCT_<FORMULE> est préféré, sinon celui dont le nom contient la formule.
// Un produit resté à un ancien prix est ignoré : la formule passe alors par GoesPay.
const LINK_TTL = 10 * 60 * 1000;
let links = { at: 0, ids: {} };

function matches(product, plan) {
  const price = product.pricing?.current_price;
  return product.status === 'published' && product.type === 'license'
    && product.pricing?.type === 'one_time' && !product.has_variant_pricing
    && Number(price?.value) === plan.price && ['XAF', 'XOF'].includes(price?.currency);
}

async function refreshLinks({ force = false } = {}) {
  if (!force && Date.now() - links.at < LINK_TTL) return links.ids;
  const products = [];
  let cursor = null;
  for (let page = 0; page < 5; page += 1) {
    const res = await call('GET', `/products?type=license&per_page=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, null, { raw: true });
    products.push(...(Array.isArray(res.data) ? res.data : []));
    cursor = res.pagination?.next_cursor;
    if (!cursor) break;
  }
  const ids = {};
  for (const plan of Object.values(PLANS)) {
    const ok = products.filter((p) => matches(p, plan));
    const named = new RegExp(`\\b${plan.name}\\b`, 'i');
    const found = ok.find((p) => p.id === productFor(plan.id)) || ok.find((p) => named.test(p.name || ''));
    if (found) ids[plan.id] = found.id;
  }
  links = { at: Date.now(), ids };
  return ids;
}

// Produit à utiliser pour cette formule, ou null (repli sur GoesPay).
async function resolveProduct(planId) {
  try {
    let ids = await refreshLinks();
    // Produit tout juste créé dans Chariow : on relit sans attendre, une fois par minute au plus.
    if (!ids[planId] && Date.now() - links.at > 60 * 1000) ids = await refreshLinks({ force: true });
    return ids[planId] || null;
  } catch (err) {
    logger.warn({ err: err.message }, 'Chariow : produits illisibles, repli sur GoesPay');
    return null;
  }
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
  resolveProduct,
  refreshLinks,
  // Vrai si toutes les formules en vente s'activent sans intervention (dernière lecture connue).
  allPlansLinked: () => Object.keys(PLANS).every((id) => links.ids[id]),
  resetLinks: () => { links = { at: 0, ids: {} }; },
  verifySignature,
  paymentUrl: (payment) => payment.checkout_url || null,
  instructions: () => 'Finalisez le paiement avec le bouton « Payer ». Votre abonnement s\'active automatiquement dès la confirmation.',

  async initiate({ payment, phone, customer }) {
    if (!phone) return { status: 'failed', failureReason: 'Numéro de téléphone manquant' };
    const productId = await resolveProduct(payment.plan);
    if (!productId) return { status: 'failed', failureReason: 'Formule indisponible chez Chariow, réessayez dans un instant' };
    const data = await call('POST', '/checkout', {
      product_id: productId,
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
        providerProduct: productId,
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
    if (sale.product?.id && sale.product.id !== (payment.provider_product || productFor(payment.plan))) {
      return { status: 'failed', failureReason: 'Produit Chariow différent de la formule choisie' };
    }
    if (sale.status === 'completed' || sale.status === 'settled') return { status: 'completed', providerRef: sale.id };
    if (sale.status === 'failed') return { status: 'failed', failureReason: 'Paiement refusé' };
    if (sale.status === 'abandoned') return { status: 'failed', failureReason: 'Paiement abandonné' };
    return { status: 'pending' };
  },
};
