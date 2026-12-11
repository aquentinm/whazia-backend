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
  const tick = () => runReminders().catch((err) => logger.error({ err }, 'rappels non envoyés'));
  setTimeout(tick, 10000).unref();
  setInterval(tick, config.REMINDER_INTERVAL_MINUTES * 60 * 1000).unref();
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
