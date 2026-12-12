const logger = require('../logger');
const gmail = require('../services/gmail');

// Retour de Google après l'autorisation donnée depuis /admin.
async function callback(req, res) {
  const back = (params) => res.redirect(`/admin?${new URLSearchParams(params)}`);
  if (!gmail.configured()) return back({ gmail: 'error', reason: 'Gmail non configuré' });
  if (req.query.error) return back({ gmail: 'error', reason: `Autorisation refusée (${String(req.query.error).slice(0, 60)})` });
  try {
    const address = await gmail.handleCallback({ code: String(req.query.code || ''), state: String(req.query.state || '') });
    return back({ gmail: 'ok', address });
  } catch (err) {
    logger.warn({ err }, 'connexion Gmail échouée');
    return back({ gmail: 'error', reason: err.message.slice(0, 200) });
  }
}

module.exports = { callback };
