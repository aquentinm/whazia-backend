const logger = require('../logger');

// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, _next) {
  if (err.status && err.status < 500) {
    return res.status(err.status).json({ error: err.message, details: err.details });
  }
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'JSON invalide' });
  }
  if (err.code === '22P02') {
    return res.status(404).json({ error: 'Ressource introuvable' });
  }
  logger.error({ err, path: req.path }, 'erreur serveur');
  return res.status(500).json({ error: 'Erreur interne' });
}

module.exports = { errorHandler };
