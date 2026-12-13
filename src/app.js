const path = require('node:path');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const pinoHttp = require('pino-http');
const { rateLimit } = require('express-rate-limit');
const config = require('./config');
const logger = require('./logger');
const db = require('./db/pool');
const { requireAuth } = require('./middleware/auth');
const { errorHandler } = require('./middleware/error');

function createApp() {
  const app = express();
  app.set('trust proxy', 1);
  // Le SDK Facebook (bouton « Connecter WhatsApp ») charge un script, ouvre une
  // fenêtre et des iframes facebook.com : CSP élargie et COOP qui garde le lien
  // avec la fenêtre ouverte (sinon le code de connexion n'arrive jamais).
  const fb = ['https://connect.facebook.net', 'https://*.facebook.com'];
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        'script-src': ["'self'", ...fb],
        'frame-src': ["'self'", ...fb],
        'connect-src': ["'self'", ...fb, 'https://graph.facebook.com'],
        'img-src': ["'self'", 'data:', ...fb, 'https://*.fbcdn.net'],
      },
    },
    crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
  }));
  app.use(cors({ origin: config.CORS_ORIGIN === '*' ? true : config.CORS_ORIGIN.split(',') }));
  if (config.NODE_ENV !== 'test') app.use(pinoHttp({ logger }));

  app.get('/health', async (_req, res) => {
    try {
      await db.query('SELECT 1');
      res.json({ status: 'ok' });
    } catch {
      res.status(503).json({ status: 'db_unavailable' });
    }
  });

  // Pages publiques : espace marchand (/) et politique de confidentialité.
  app.use(express.static(path.join(__dirname, '..', 'public')));
  app.get('/privacy', require('./routes/privacy').privacyPage);
  app.use('/rendre-la-main', require('./routes/handback'));
  app.get('/admin', (_req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'admin.html')));

  // Webhook Meta avant express.json() : il a besoin du corps brut.
  app.use('/api/v1/webhook', require('./routes/webhook'));
  app.use('/api/v1/payments/callback', require('./routes/payment-callbacks'));
  app.get('/api/v1/gmail/callback', require('./routes/gmail').callback);

  app.use(express.json({ limit: '1mb' }));
  app.use('/api/v1/admin', require('./routes/admin'));
  app.use('/api/v1/sales-chat', require('./routes/sales-chat'));

  const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: 'draft-8', legacyHeaders: false });
  app.use('/api/v1/auth', config.NODE_ENV === 'test' ? (_q, _s, n) => n() : authLimiter, require('./routes/auth'));

  const api = express.Router();
  api.use(requireAuth);
  api.use('/agent', require('./routes/agent'));
  api.use('/setup', require('./routes/setup'));
  api.use('/knowledge', require('./routes/knowledge'));
  api.use('/products', require('./routes/products'));
  api.use('/whatsapp-numbers', require('./routes/whatsapp-numbers'));
  api.use('/conversations', require('./routes/conversations'));
  api.use('/billing', require('./routes/billing'));
  app.use('/api/v1', api);

  app.use((_req, res) => res.status(404).json({ error: 'Route introuvable' }));
  app.use(errorHandler);
  return app;
}

module.exports = { createApp };
