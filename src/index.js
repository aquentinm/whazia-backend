const config = require('./config');
const logger = require('./logger');
const { createApp } = require('./app');
const { migrate } = require('./db/migrate');
const { pool } = require('./db/pool');

async function main() {
  await migrate();
  const server = createApp().listen(config.PORT, () => {
    logger.info(`Whazia API démarrée sur le port ${config.PORT}`);
  });
  // Rappels 24 h avant la fin de l'essai / de l'abonnement.
  const { runReminders } = require('./services/reminders');
  const { purgeImages } = require('./services/payment-proof');
  const tick = () => runReminders().then(purgeImages).catch((err) => logger.error({ err }, 'rappels non envoyés'));
  setTimeout(tick, 10000).unref();
  setInterval(tick, config.REMINDER_INTERVAL_MINUTES * 60 * 1000).unref();
  // Chariow : produits des formules et ventes payées, sans dépendre du Pulse.
  if (config.PAYMENT_PROVIDER === 'chariow') {
    const chariow = require('./services/payments/chariow');
    const { syncPayments } = require('./services/billing');
    const sync = () => chariow.refreshLinks().then(() => syncPayments('chariow'))
      .catch((err) => logger.warn({ err: err.message }, 'Chariow : synchronisation impossible'));
    sync();
    setInterval(sync, 2 * 60 * 1000).unref();
  }
  if (config.PAYMENT_PROVIDER === 'openpay') {
    const { syncPayments } = require('./services/billing');
    setInterval(() => syncPayments('openpay')
      .catch((err) => logger.warn({ err: err.message }, 'OpenPay : synchronisation impossible')), 60 * 1000).unref();
  }
  // Julie répond aux e-mails de l'adresse de contact (si Gmail est configuré).
  const gmail = require('./services/gmail');
  if (gmail.configured()) {
    // Encaissements GoesPay d'abord : ils activent les abonnements.
    const { pollNotices } = require('./services/payment-notices');
    const poll = () => pollNotices().catch((err) => logger.error({ err }, 'notifications GoesPay non relevées'))
      .then(() => gmail.pollInbox()).catch((err) => logger.error({ err }, 'boîte Gmail non relevée'));
    setTimeout(poll, 15000).unref();
    setInterval(poll, config.GMAIL_POLL_SECONDS * 1000).unref();
  }
  const shutdown = () => {
    logger.info('arrêt en cours');
    server.close(() => pool.end().finally(() => process.exit(0)));
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  logger.error(err, 'démarrage impossible');
  process.exit(1);
});
