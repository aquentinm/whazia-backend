const jwt = require('jsonwebtoken');
const config = require('../config');
const { HttpError } = require('../lib/http-error');

function signToken(merchantId) {
  return jwt.sign({ sub: merchantId }, config.JWT_SECRET, { expiresIn: config.JWT_EXPIRES_IN });
}

// Toute route protégée reçoit req.merchantId : c'est la clé d'isolation multi-tenant.
function requireAuth(req, _res, next) {
  const header = req.headers.authorization || '';
  const [scheme, token] = header.split(' ');
  if (scheme !== 'Bearer' || !token) throw new HttpError(401, 'Authentification requise');
  try {
    const payload = jwt.verify(token, config.JWT_SECRET);
    req.merchantId = payload.sub;
    next();
  } catch {
    throw new HttpError(401, 'Token invalide ou expiré');
  }
}

module.exports = { signToken, requireAuth };
