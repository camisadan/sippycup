'use strict';

const { config, validateConfig } = require('./config');
const { createStore } = require('./store');
const { DiscordGateway } = require('./discord');
const { SipGateway } = require('./sip');
const { createWebServer } = require('./web');

function createLogger(level) {
  const levels = ['error', 'warn', 'info', 'debug'];
  const threshold = Math.max(0, levels.indexOf(level));
  const logger = {};
  for (const [index, name] of levels.entries()) {
    logger[name] = (...args) => {
      if (index <= threshold) console[name === 'debug' ? 'log' : name](`[${new Date().toISOString()}] [${name.toUpperCase()}]`, ...args);
    };
  }
  return logger;
}

async function main() {
  validateConfig();
  const logger = createLogger(config.logLevel);
  const store = createStore(config.databasePath);
  const discord = new DiscordGateway(config, store, logger);
  const sip = new SipGateway(config, store, discord, logger);

  try {
    await discord.start();
  } catch (error) {
    logger.error('Discord login failed; web UI will remain available, but calls will fail until the bot connects', error);
  }

  await sip.start();
  const web = createWebServer(config, store, discord, sip, logger);
  let shuttingDown = false;

  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`Received ${signal}; shutting down`);
    await web.close().catch((error) => logger.warn('Web server shutdown failed', error));
    await sip.close().catch((error) => logger.warn('SIP shutdown failed', error));
    await discord.close().catch((error) => logger.warn('Discord shutdown failed', error));
    store.close();
    process.exit(0);
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.on('unhandledRejection', (error) => logger.error('Unhandled promise rejection', error));
  process.on('uncaughtException', (error) => {
    logger.error('Uncaught exception', error);
    process.exitCode = 1;
  });

  logger.info(`Sippycup ${require('../package.json').version} started`);
}

main().catch((error) => {
  console.error('Sippycup failed to start:', error);
  process.exit(1);
});
