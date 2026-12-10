'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const express = require('express');
const session = require('express-session');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');

function createWebServer(config, store, discord, sip, logger = console) {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", 'data:', 'https://cdn.discordapp.com'],
        connectSrc: ["'self'", 'wss:', 'ws:'],
        frameAncestors: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'", 'https://discord.com'],
      },
    },
    crossOriginEmbedderPolicy: false,
  }));
  app.use(express.json({ limit: '256kb' }));
  app.use(session({
    name: 'sippycup.sid',
    secret: config.sessionSecret,
    store: store.sessionStore,
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: {
      httpOnly: true,
      secure: config.nodeEnv === 'production',
      sameSite: 'lax',
      maxAge: 12 * 60 * 60 * 1000,
    },
  }));

  const apiLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 300, standardHeaders: 'draft-8', legacyHeaders: false });
  const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: 'draft-8', legacyHeaders: false });
  app.use('/api', apiLimiter);

  function requireAdmin(req, res, next) {
    if (!req.session.user) return res.status(401).json({ error: 'Sign in with Discord first' });
    if (!config.adminUserIds.has(req.session.user.id)) return res.status(403).json({ error: 'Your Discord account is not in ADMIN_USER_IDS' });
    return next();
  }

  app.get('/health', (_req, res) => res.json({ ok: true, service: 'sippycup' }));
  app.get('/auth/discord', authLimiter, (req, res) => {
    if (!config.discord.clientId || !config.discord.clientSecret || !config.discord.redirectUri) {
      return res.status(503).send('Discord OAuth2 is not configured. Set DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET and DISCORD_REDIRECT_URI.');
    }
    const state = crypto.randomBytes(24).toString('hex');
    req.session.oauthState = state;
    const url = new URL('https://discord.com/oauth2/authorize');
    url.searchParams.set('client_id', config.discord.clientId);
    url.searchParams.set('redirect_uri', config.discord.redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', 'identify');
    url.searchParams.set('state', state);
    return res.redirect(url.toString());
  });

  app.get('/auth/discord/callback', authLimiter, async (req, res, next) => {
    try {
      if (typeof req.query.error === 'string') return res.status(400).send('Discord OAuth2 sign-in was cancelled.');
      const state = String(req.query.state || '');
      if (!req.session.oauthState || !state || state !== req.session.oauthState) {
        return res.status(400).send('OAuth2 state validation failed. Start the login flow again.');
      }
      delete req.session.oauthState;
      const code = String(req.query.code || '');
      if (!code) return res.status(400).send('Discord did not return an authorization code.');

      const tokenResponse = await fetch('https://discord.com/api/v10/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: config.discord.clientId,
          client_secret: config.discord.clientSecret,
          grant_type: 'authorization_code',
          code,
          redirect_uri: config.discord.redirectUri,
        }),
      });
      if (!tokenResponse.ok) throw new Error(`Discord token exchange failed (${tokenResponse.status})`);
      const tokenData = await tokenResponse.json();
      const userResponse = await fetch('https://discord.com/api/v10/users/@me', {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
      });
      if (!userResponse.ok) throw new Error(`Discord user lookup failed (${userResponse.status})`);
      const user = await userResponse.json();
      if (!config.adminUserIds.has(String(user.id))) return res.status(403).send('This Discord account is not authorised to administer this Sippycup instance.');

      req.session.regenerate((error) => {
        if (error) return next(error);
        req.session.user = {
          id: String(user.id),
          username: user.global_name || user.username,
          avatar: user.avatar ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=96` : null,
        };
        req.session.save((saveError) => {
          if (saveError) return next(saveError);
          return res.redirect('/');
        });
      });
    } catch (error) {
      next(error);
    }
  });

  app.post('/auth/logout', (req, res, next) => {
    req.session.destroy((error) => {
      if (error) return next(error);
      res.clearCookie('sippycup.sid');
      return res.json({ ok: true });
    });
  });

  app.get('/api/me', (req, res) => res.json({ user: req.session.user || null }));

  app.get('/api/status', requireAdmin, (_req, res) => {
    res.json({
      discord: { ready: discord.isReady(), guilds: discord.isReady() ? discord.client.guilds.cache.size : 0 },
      sip: {
        connected: sip.isReady(),
        registered: Boolean(store.getRegistration(config.sip.username)),
        host: config.sip.advertisedHost,
        port: config.sip.port,
        username: config.sip.username,
      },
      calls: { active: sip.activeCalls.size, maximum: config.calls.maxConcurrent },
      version: require('../package.json').version,
      uptimeSeconds: Math.floor(process.uptime()),
    });
  });

  app.get('/api/guilds', requireAdmin, async (_req, res, next) => {
    try { res.json({ guilds: await discord.listGuilds() }); } catch (error) { next(error); }
  });

  app.get('/api/guilds/:guildId/channels', requireAdmin, async (req, res, next) => {
    try { res.json({ channels: await discord.listVoiceChannels(req.params.guildId) }); } catch (error) { next(error); }
  });

  app.get('/api/routes', requireAdmin, (_req, res) => res.json({ routes: store.listRoutes() }));

  app.post('/api/routes', requireAdmin, async (req, res, next) => {
    try {
      const extension = String(req.body.extension || '').trim();
      const type = String(req.body.type || '');
      const guildId = String(req.body.guildId || '').trim();
      const targetId = String(req.body.targetId || '').trim();
      const label = String(req.body.label || '').trim().slice(0, 80);
      if (!/^\d{2,20}$/.test(extension)) return res.status(400).json({ error: 'Extension must contain 2–20 digits' });
      if (!['channel', 'user'].includes(type)) return res.status(400).json({ error: 'Destination type must be channel or user' });
      if (!/^\d{15,22}$/.test(guildId) || !/^\d{15,22}$/.test(targetId)) return res.status(400).json({ error: 'Discord server and destination IDs must be valid snowflake IDs' });
      const route = { extension, type, guildId, targetId, label, enabled: req.body.enabled !== false };
      await discord.validateRoute(route);
      store.upsertRoute(route);
      return res.status(201).json({ route: store.getRoute(extension) });
    } catch (error) {
      next(error);
    }
  });

  app.delete('/api/routes/:extension', requireAdmin, (req, res) => {
    const extension = String(req.params.extension || '');
    if (!/^\d{2,20}$/.test(extension)) return res.status(400).json({ error: 'Invalid extension' });
    store.deleteRoute(extension);
    return res.json({ ok: true });
  });

  app.get('/api/settings', requireAdmin, (_req, res) => {
    res.json({
      fuzzyDialEnabled: store.getSetting('fuzzyDialEnabled', String(config.calls.fuzzyEnabled)) === 'true',
      fuzzyDialPrefix: store.getSetting('fuzzyDialPrefix', config.calls.fuzzyPrefix),
      fuzzyDialMinDigits: Number(store.getSetting('fuzzyDialMinDigits', String(config.calls.fuzzyMinDigits))),
    });
  });

  app.put('/api/settings', requireAdmin, (req, res) => {
    const prefix = String(req.body.fuzzyDialPrefix ?? config.calls.fuzzyPrefix);
    const minimum = Number(req.body.fuzzyDialMinDigits ?? config.calls.fuzzyMinDigits);
    if (!/^\d{1,3}$/.test(prefix)) return res.status(400).json({ error: 'Fuzzy prefix must be 1–3 digits' });
    if (!Number.isInteger(minimum) || minimum < 3 || minimum > 18) return res.status(400).json({ error: 'Minimum fragment length must be 3–18 digits' });
    store.setSetting('fuzzyDialEnabled', req.body.fuzzyDialEnabled ? 'true' : 'false');
    store.setSetting('fuzzyDialPrefix', prefix);
    store.setSetting('fuzzyDialMinDigits', String(minimum));
    return res.json({ ok: true });
  });

  app.get('/api/calls', requireAdmin, (req, res) => {
    res.json({ calls: store.listCalls(req.query.limit) });
  });

  app.get('/api/sip/provider', requireAdmin, (_req, res) => {
    res.json({
      host: config.sip.advertisedHost,
      port: config.sip.port,
      username: config.sip.username,
      registrationMode: 'outgoing-registration',
      transport: 'UDP',
      realm: config.sip.realm,
    });
  });

  app.get('/vendor/jssip.min.js', (_req, res) => res.sendFile(path.join(__dirname, '..', 'node_modules', 'jssip', 'dist', 'jssip.min.js')));
  app.use(express.static(path.join(__dirname, '..', 'public'), { extensions: ['html'], maxAge: config.nodeEnv === 'production' ? '1h' : 0 }));
  app.get('/{*splat}', (_req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'index.html')));

  app.use((error, _req, res, _next) => {
    logger.error?.('Web request failed', error);
    const status = Number.isInteger(error.status) ? error.status : 500;
    res.status(status).json({ error: status >= 500 ? 'Internal server error' : error.message });
  });

  const server = app.listen(config.port, '0.0.0.0', () => logger.info?.(`Sippycup web UI listening on port ${config.port}`));
  return { app, server, close: () => new Promise((resolve) => server.close(resolve)) };
}

module.exports = { createWebServer };
