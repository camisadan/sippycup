'use strict';

require('dotenv').config();
const { isIPv4 } = require('node:net');

function numberFromEnv(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function parseAdminIds(value) {
  return new Set(String(value || '').split(',').map((item) => item.trim()).filter(Boolean));
}

const config = {
  nodeEnv: process.env.NODE_ENV || 'development',
  appUrl: process.env.APP_URL || 'http://localhost:3000',
  port: numberFromEnv('PORT', 3000, 1, 65535),
  sessionSecret: process.env.SESSION_SECRET || 'change-this-session-secret-before-deploying',
  adminUserIds: parseAdminIds(process.env.ADMIN_USER_IDS),
  discord: {
    token: process.env.DISCORD_BOT_TOKEN || '',
    clientId: process.env.DISCORD_CLIENT_ID || '',
    clientSecret: process.env.DISCORD_CLIENT_SECRET || '',
    redirectUri: process.env.DISCORD_REDIRECT_URI || '',
  },
  sip: {
    realm: process.env.SIP_REALM || 'sippycup.local',
    username: process.env.SIP_USERNAME || 'miko-trunk',
    password: process.env.SIP_PASSWORD || '',
    webphoneUsername: process.env.SIP_WEBPHONE_USERNAME || '',
    webphonePassword: process.env.SIP_WEBPHONE_PASSWORD || '',
    port: numberFromEnv('SIP_PORT', 5060, 1, 65535),
    advertisedHost: process.env.SIP_ADVERTISED_HOST || '127.0.0.1',
    drachtioHost: process.env.DRAUGHTIO_HOST || '127.0.0.1',
    drachtioPort: numberFromEnv('DRAUGHTIO_PORT', 9022, 1, 65535),
    drachtioSecret: process.env.DRAUGHTIO_SECRET || '',
  },
  rtp: {
    bindIp: process.env.RTP_BIND_IP || '0.0.0.0',
    publicIp: process.env.RTP_PUBLIC_IP || '',
    portMin: numberFromEnv('RTP_PORT_MIN', 20000, 1024, 65534),
    portMax: numberFromEnv('RTP_PORT_MAX', 20100, 1025, 65535),
  },
  calls: {
    maxConcurrent: numberFromEnv('MAX_CONCURRENT_CALLS', 8, 1, 500),
    userRingSeconds: numberFromEnv('USER_CALL_RING_SECONDS', 25, 5, 30),
    fuzzyEnabled: String(process.env.FUZZY_DIAL_ENABLED || 'true').toLowerCase() === 'true',
    fuzzyPrefix: process.env.FUZZY_DIAL_PREFIX || '8',
    fuzzyMinDigits: numberFromEnv('FUZZY_DIAL_MIN_DIGITS', 4, 3, 18),
  },
  databasePath: process.env.DATABASE_PATH || './data/sippycup.sqlite',
  logLevel: process.env.LOG_LEVEL || 'info',
};

function validateConfig() {
  if (config.nodeEnv === 'production') {
    if (config.sessionSecret.length < 32 || config.sessionSecret.startsWith('change-this')) {
      throw new Error('SESSION_SECRET must be a unique random value of at least 32 characters in production');
    }
    if (!config.discord.token || !config.discord.clientId || !config.discord.clientSecret || !config.discord.redirectUri) {
      throw new Error('DISCORD_BOT_TOKEN, DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET and DISCORD_REDIRECT_URI are required in production');
    }
    if (!config.adminUserIds.size) throw new Error('Set ADMIN_USER_IDS to one or more Discord user IDs');
    if (!config.sip.password) throw new Error('SIP_PASSWORD is required in production');
    if (!config.sip.drachtioSecret) throw new Error('DRAUGHTIO_SECRET is required in production');
    if (!/^[A-Za-z0-9_-]{16,}$/.test(config.sip.drachtioSecret)) {
      throw new Error('DRAUGHTIO_SECRET must be at least 16 characters and use only letters, numbers, hyphens or underscores');
    }
    if (!isIPv4(config.rtp.publicIp)) throw new Error('RTP_PUBLIC_IP must be an IPv4 address reachable by MikoPBX');
  }
  if (config.rtp.portMin % 2 !== 0) throw new Error('RTP_PORT_MIN should be even so RTCP can use the following port');
  if (config.rtp.portMax - config.rtp.portMin < 2) throw new Error('RTP port range must contain at least one RTP/RTCP pair');
  if (config.sip.port !== 5060) throw new Error('This Docker configuration currently listens for SIP on port 5060');
  if ((config.sip.webphoneUsername && !config.sip.webphonePassword) || (!config.sip.webphoneUsername && config.sip.webphonePassword)) {
    throw new Error('Set both SIP_WEBPHONE_USERNAME and SIP_WEBPHONE_PASSWORD, or leave both empty');
  }
  if (!/^[a-zA-Z0-9.-]+$/.test(config.sip.realm)) throw new Error('SIP_REALM may contain only letters, numbers, dots and hyphens');
  if (!/^\d+$/.test(config.calls.fuzzyPrefix)) throw new Error('FUZZY_DIAL_PREFIX must contain digits only');
}

module.exports = { config, validateConfig };
