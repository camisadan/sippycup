'use strict';

const crypto = require('node:crypto');
const Srf = require('drachtio-srf');
const { RtpBridge, parseRemoteSdp } = require('./rtp');

function parseSipUser(value) {
  if (!value) return '';
  const text = String(value);
  const match = text.match(/(?:<)?sips?:([^@;>]+)@/i);
  if (match) return decodeURIComponent(match[1]);
  const bare = text.match(/^\s*([^@;>\s]+)@/);
  return bare ? decodeURIComponent(bare[1]) : '';
}

function parseDigestHeader(header) {
  if (!header || !/^\s*Digest\s+/i.test(header)) return null;
  const values = {};
  const input = header.replace(/^\s*Digest\s+/i, '');
  const matcher = /([a-zA-Z][a-zA-Z0-9_-]*)\s*=\s*(?:"((?:\\.|[^"])*)"|([^,\s]+))/g;
  let match;
  while ((match = matcher.exec(input))) {
    values[match[1].toLowerCase()] = (match[2] ?? match[3] ?? '').replace(/\\(["\\])/g, '$1');
  }
  return values;
}

function md5(value) {
  return crypto.createHash('md5').update(value).digest('hex');
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ''), 'hex');
  const right = Buffer.from(String(b || ''), 'hex');
  return left.length === right.length && left.length > 0 && crypto.timingSafeEqual(left, right);
}

class SipDigestAuth {
  constructor(config) {
    this.realm = config.sip.realm;
    this.accounts = new Map([[config.sip.username, config.sip.password]]);
    if (config.sip.webphoneUsername && config.sip.webphonePassword) {
      this.accounts.set(config.sip.webphoneUsername, config.sip.webphonePassword);
    }
    this.nonces = new Map();
  }

  createChallenge(stale = false) {
    const nonce = crypto.randomBytes(24).toString('hex');
    this.nonces.set(nonce, Date.now() + 5 * 60 * 1000);
    for (const [value, expires] of this.nonces) {
      if (expires <= Date.now()) this.nonces.delete(value);
    }
    return `Digest realm="${this.realm}", nonce="${nonce}", algorithm=MD5, qop="auth"${stale ? ', stale=true' : ''}`;
  }

  verify(req, method) {
    const header = req.get('Authorization') || req.get('Proxy-Authorization');
    const digest = parseDigestHeader(header);
    if (!digest) return { ok: false, reason: 'missing-digest' };

    const password = this.accounts.get(digest.username);
    if (!password || digest.realm !== this.realm) return { ok: false, reason: 'unknown-account' };
    const expiry = this.nonces.get(digest.nonce);
    if (!expiry || expiry < Date.now()) return { ok: false, stale: true, reason: 'expired-nonce' };
    if (digest.algorithm && digest.algorithm.toUpperCase() !== 'MD5') return { ok: false, reason: 'unsupported-algorithm' };

    const requestUri = digest.uri || '';
    const ha1 = md5(`${digest.username}:${this.realm}:${password}`);
    const ha2 = md5(`${method}:${requestUri}`);
    let expected;
    if (digest.qop) {
      if (digest.qop !== 'auth' || !digest.nc || !digest.cnonce) return { ok: false, reason: 'invalid-qop' };
      expected = md5(`${ha1}:${digest.nonce}:${digest.nc}:${digest.cnonce}:${digest.qop}:${ha2}`);
    } else {
      expected = md5(`${ha1}:${digest.nonce}:${ha2}`);
    }

    if (!safeEqual(expected, digest.response)) return { ok: false, reason: 'bad-response' };
    this.nonces.delete(digest.nonce);
    return { ok: true, username: digest.username };
  }

  challenge(res, stale = false) {
    res.send(401, { headers: { 'WWW-Authenticate': this.createChallenge(stale) } });
  }
}

class SipGateway {
  constructor(config, store, discord, logger = console) {
    this.config = config;
    this.store = store;
    this.discord = discord;
    this.logger = logger;
    this.srf = new Srf();
    this.auth = new SipDigestAuth(config);
    this.connected = false;
    this.activeCalls = new Map();
    this.pendingCalls = new Map();
  }

  isReady() {
    return this.connected;
  }

  resolveRoute(destination) {
    const exact = this.store.getRoute(destination);
    if (exact && exact.enabled) return exact;

    const fuzzyEnabled = this.store.getSetting('fuzzyDialEnabled', String(this.config.calls.fuzzyEnabled)) === 'true';
    const prefix = this.store.getSetting('fuzzyDialPrefix', this.config.calls.fuzzyPrefix);
    const minimum = Number(this.store.getSetting('fuzzyDialMinDigits', String(this.config.calls.fuzzyMinDigits)));
    if (!fuzzyEnabled || !destination.startsWith(prefix)) return null;

    const fragment = destination.slice(prefix.length);
    if (!/^\d+$/.test(fragment) || fragment.length < minimum) return null;
    const matches = this.store.listRoutes().filter((route) => route.enabled && route.type === 'user' && (
      route.targetId.includes(fragment) || route.label.toLowerCase().includes(fragment.toLowerCase())
    ));
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      const error = new Error('Fuzzy dial matched more than one Discord user; use a longer ID fragment');
      error.sipStatus = 484;
      throw error;
    }
    return null;
  }

  isRegisteredSource(req) {
    return Boolean(req.source_address && this.store.isRegisteredSource(req.source_address));
  }

  async start() {
    if (!this.config.sip.drachtioSecret) {
      this.logger.warn?.('DRAUGHTIO_SECRET is not set; SIP signalling will not start');
      return false;
    }

    this.srf
      .on('connect', (error, hostport) => {
        if (error) {
          this.connected = false;
          this.logger.error?.('Drachtio rejected the application connection', error);
          return;
        }
        this.connected = true;
        this.logger.info?.(`SIP engine connected; listening on ${hostport}`);
      })
      .on('connecting', () => {
        this.connected = false;
        this.logger.info?.('Connecting to Drachtio SIP engine');
      })
      .on('error', (error) => {
        this.connected = false;
        this.logger.error?.('Drachtio connection error; the SIP client will reconnect automatically', error);
      });

    this.srf.connect({
      host: this.config.sip.drachtioHost,
      port: this.config.sip.drachtioPort,
      secret: this.config.sip.drachtioSecret,
    });

    this.srf.register((req, res) => this.handleRegister(req, res));
    this.srf.options((_req, res) => res.send(200, { headers: { Allow: 'INVITE, ACK, CANCEL, BYE, OPTIONS, REGISTER' } }));
    this.srf.invite((req, res) => this.handleInvite(req, res));
    this.srf.cancel((req, res) => this.handleCancel(req, res));
    this.srf.on('cdr:attempt', (_source, _time, message) => {
      this.logger.debug?.(`SIP attempt ${message.get('Call-Id') || ''}`);
    });

    return true;
  }

  handleRegister(req, res) {
    const auth = this.auth.verify(req, 'REGISTER');
    if (!auth.ok) {
      if (auth.reason === 'unknown-account') return res.send(403);
      return this.auth.challenge(res, Boolean(auth.stale));
    }

    const contact = req.get('Contact') || '';
    const expiresHeader = req.get('Expires');
    const contactExpires = contact.match(/;\s*expires\s*=\s*(\d+)/i);
    const expires = Math.max(60, Math.min(3600, Number(contactExpires?.[1] || expiresHeader || 300)));
    if (expiresHeader === '0' || Number(contactExpires?.[1]) === 0 || contact.trim() === '*') {
      this.store.saveRegistration({
        username: auth.username,
        contact: '',
        source_ip: req.source_address || '',
        expires_at: 0,
      });
      return res.send(200, { headers: { Expires: '0' } });
    }

    this.store.saveRegistration({
      username: auth.username,
      contact,
      source_ip: req.source_address || '',
      expires_at: Math.floor(Date.now() / 1000) + expires,
    });
    this.logger.info?.(`SIP account ${auth.username} registered from ${req.source_address}`);
    const headers = { Expires: String(expires) };
    if (contact) headers.Contact = contact;
    return res.send(200, { headers });
  }

  async handleInvite(req, res) {
    const callId = req.get('Call-Id') || req.get('Call-ID') || `unknown-${Date.now()}`;
    const auth = this.auth.verify(req, 'INVITE');
    if (!auth.ok && !this.isRegisteredSource(req)) {
      if (auth.reason === 'unknown-account') return res.send(403);
      return this.auth.challenge(res, Boolean(auth.stale));
    }

    if (this.activeCalls.size >= this.config.calls.maxConcurrent) return res.send(486);

    const destination = parseSipUser(req.get('To')) || parseSipUser(req.uri);
    const caller = parseSipUser(req.get('From'));
    if (!destination) return res.send(484);

    let route;
    try {
      route = this.resolveRoute(destination);
    } catch (error) {
      return res.send(error.sipStatus || 484, { headers: { 'Reason': error.message } });
    }
    if (!route) return res.send(404);

    let remoteSdp;
    try {
      remoteSdp = parseRemoteSdp(req.body);
    } catch (error) {
      this.logger.warn?.(`Rejected SIP offer for ${callId}: ${error.message}`);
      return res.send(488);
    }

    const callRecordId = this.store.createCall({
      callId,
      caller,
      destination,
      routeExtension: route.extension,
      routeLabel: route.label,
      status: 'ringing',
    });
    const controller = new AbortController();
    this.pendingCalls.set(callId, { controller, callRecordId });

    let voiceCall = null;
    let rtpBridge = null;
    let dialog = null;
    let ended = false;
    const cleanup = async (status = 'ended', detail = '') => {
      if (ended) return;
      ended = true;
      this.pendingCalls.delete(callId);
      this.activeCalls.delete(callId);
      if (rtpBridge) rtpBridge.close();
      if (voiceCall) await voiceCall.close().catch((error) => this.logger.warn?.(`Discord cleanup failed: ${error.message}`));
      this.store.finishCall(callRecordId, status, detail);
      this.logger.info?.(`SIP call ${callId} finished (${status})`);
    };

    try {
      res.send(180);
      voiceCall = await this.discord.openCall(route, {
        signal: controller.signal,
        onPcmFromDiscord: (pcm) => rtpBridge?.sendDiscordPcm(pcm),
        onDisconnected: () => {
          if (dialog && dialog.connected) dialog.destroy();
          else cleanup('ended', 'Discord voice connection was lost');
        },
      });

      rtpBridge = await RtpBridge.create(remoteSdp, this.config.rtp);
      rtpBridge.setPcmHandler((pcm) => voiceCall?.writePcmFromSip(pcm));

      dialog = await this.srf.createUAS(req, res, { localSdp: rtpBridge.localSdp });
      this.pendingCalls.delete(callId);
      this.activeCalls.set(callId, { dialog, cleanup, route, caller, destination });
      this.logger.info?.(`SIP call ${callId}: ${caller || 'unknown'} -> ${destination} (${route.type})`);
      dialog.on('destroy', () => cleanup('completed'));
      dialog.on('modify', (_req, modifyRes) => {
        // Renegotiation is deliberately rejected until codec/media re-offer support is added.
        modifyRes.send(488);
      });
    } catch (error) {
      this.logger.warn?.(`SIP call ${callId} failed: ${error.message}`);
      if (dialog && dialog.connected) dialog.destroy();
      const cancelled = controller.signal.aborted || /cancelled|shutting down/i.test(error.message);
      const noAnswer = /did not answer/i.test(error.message);
      await cleanup(cancelled ? 'cancelled' : noAnswer ? 'no-answer' : 'failed', error.message);
      if (!dialog) {
        try { res.send(cancelled ? 487 : error.sipStatus || 480); } catch {}
      }
    }
  }

  handleCancel(req, res) {
    const callId = req.get('Call-Id') || req.get('Call-ID');
    const pending = this.pendingCalls.get(callId);
    if (pending) pending.controller.abort(new Error('The SIP caller cancelled the call'));
    res.send(200);
  }

  async close() {
    for (const pending of this.pendingCalls.values()) pending.controller.abort(new Error('Sippycup is shutting down'));
    for (const call of this.activeCalls.values()) {
      if (call.dialog?.connected) call.dialog.destroy();
      await call.cleanup('shutdown', 'Sippycup is shutting down').catch(() => {});
    }
    this.activeCalls.clear();
    this.connected = false;
    // The Drachtio control socket is closed when the Node process exits.
  }
}

module.exports = { SipGateway, parseSipUser, parseDigestHeader };
