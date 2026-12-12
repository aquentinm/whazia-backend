const db = require('../db/pool');
const config = require('../config');
const { decrypt } = require('../lib/crypto');

// Compte WhatsApp Business (WABA) de Whazia, qui héberge les numéros des marchands
// connectés par code SMS. Priorité aux variables HOST_WABA_ID / HOST_ACCESS_TOKEN
// (token d'utilisateur système permanent) ; sinon, le WABA et le token du numéro de
// Whazia lui-même (SALES_WHATSAPP_NUMBERS), tel qu'il est enregistré en base.
async function hostAccount() {
  if (config.HOST_WABA_ID && config.HOST_ACCESS_TOKEN) {
    return { wabaId: config.HOST_WABA_ID, token: config.HOST_ACCESS_TOKEN };
  }
  const wanted = (config.SALES_WHATSAPP_NUMBERS || '').split(',').map((v) => v.replace(/\D/g, '')).filter(Boolean);
  if (!wanted.length) return null;
  const { rows } = await db.query(
    `SELECT waba_id, access_token_encrypted FROM whatsapp_numbers
     WHERE connected_via <> 'hosted' AND waba_id IS NOT NULL
       AND (phone_number_id = ANY($1) OR regexp_replace(COALESCE(display_phone_number, ''), '\\D', '', 'g') = ANY($1))
     ORDER BY created_at LIMIT 1`,
    [wanted],
  );
  if (!rows[0]) return null;
  return { wabaId: config.HOST_WABA_ID || rows[0].waba_id, token: decrypt(rows[0].access_token_encrypted) };
}

module.exports = { hostAccount };
