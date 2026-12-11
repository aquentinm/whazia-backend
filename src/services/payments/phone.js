// Numéros Mobile Money du Congo-Brazzaville : +242 suivi de 9 chiffres (le 0 est conservé).
// 06 = MTN, 04 et 05 = Airtel.
function normalizeCongoPhone(input) {
  let d = String(input || '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 9 && d.startsWith('0')) d = `242${d}`;
  if (!/^2420\d{8}$/.test(d)) return null;
  return d;
}

function detectOperator(msisdn) {
  const prefix = msisdn?.slice(3, 5);
  if (prefix === '06') return 'mtn';
  if (prefix === '04' || prefix === '05') return 'airtel';
  return null;
}

module.exports = { normalizeCongoPhone, detectOperator };
