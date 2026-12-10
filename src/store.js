'use strict';

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const session = require('express-session');

class SQLiteSessionStore extends session.Store {
  constructor(db) {
    super();
    this.db = db;
    this.getStatement = db.prepare('SELECT sess FROM sessions WHERE sid = ? AND expire > ?');
    this.setStatement = db.prepare(`INSERT INTO sessions (sid, sess, expire)
      VALUES (@sid, @sess, @expire)
      ON CONFLICT(sid) DO UPDATE SET sess = excluded.sess, expire = excluded.expire`);
    this.touchStatement = db.prepare('UPDATE sessions SET expire = ? WHERE sid = ?');
    this.deleteStatement = db.prepare('DELETE FROM sessions WHERE sid = ?');
  }

  get(sid, callback) {
    try {
      const row = this.getStatement.get(sid, Date.now());
      callback(null, row ? JSON.parse(row.sess) : null);
    } catch (error) {
      callback(error);
    }
  }

  set(sid, sess, callback = () => {}) {
    try {
      const expires = sess.cookie && sess.cookie.expires ? new Date(sess.cookie.expires).getTime() : Date.now() + 86400000;
      this.setStatement.run({ sid, sess: JSON.stringify(sess), expire: expires });
      callback(null);
    } catch (error) {
      callback(error);
    }
  }

  touch(sid, sess, callback = () => {}) {
    try {
      const expires = sess.cookie && sess.cookie.expires ? new Date(sess.cookie.expires).getTime() : Date.now() + 86400000;
      this.touchStatement.run(expires, sid);
      callback(null);
    } catch (error) {
      callback(error);
    }
  }

  destroy(sid, callback = () => {}) {
    try {
      this.deleteStatement.run(sid);
      callback(null);
    } catch (error) {
      callback(error);
    }
  }

  pruneExpired() {
    this.db.prepare('DELETE FROM sessions WHERE expire <= ?').run(Date.now());
  }
}

function createStore(databasePath) {
  const absolutePath = path.resolve(databasePath);
  fs.mkdirSync(path.dirname(absolutePath), { recursive: true });

  const db = new Database(absolutePath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS routes (
      extension TEXT PRIMARY KEY,
      type TEXT NOT NULL CHECK(type IN ('channel', 'user')),
      guild_id TEXT NOT NULL,
      target_id TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      call_id TEXT,
      caller TEXT NOT NULL DEFAULT '',
      destination TEXT NOT NULL DEFAULT '',
      route_extension TEXT NOT NULL DEFAULT '',
      route_label TEXT NOT NULL DEFAULT '',
      started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      ended_at TEXT,
      duration_seconds INTEGER,
      status TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS registrations (
      username TEXT PRIMARY KEY,
      contact TEXT NOT NULL,
      source_ip TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      sid TEXT PRIMARY KEY,
      sess TEXT NOT NULL,
      expire INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS calls_started_at_idx ON calls(started_at DESC);
    CREATE INDEX IF NOT EXISTS registrations_expires_at_idx ON registrations(expires_at);
  `);

  const selectRoutes = db.prepare('SELECT * FROM routes ORDER BY CAST(extension AS INTEGER), extension');
  const selectRoute = db.prepare('SELECT * FROM routes WHERE extension = ?');
  const upsertRoute = db.prepare(`INSERT INTO routes (extension, type, guild_id, target_id, label, enabled)
    VALUES (@extension, @type, @guild_id, @target_id, @label, @enabled)
    ON CONFLICT(extension) DO UPDATE SET type=excluded.type, guild_id=excluded.guild_id,
    target_id=excluded.target_id, label=excluded.label, enabled=excluded.enabled,
    updated_at=CURRENT_TIMESTAMP`);
  const deleteRoute = db.prepare('DELETE FROM routes WHERE extension = ?');
  const insertCall = db.prepare(`INSERT INTO calls (call_id, caller, destination, route_extension, route_label, status, detail)
    VALUES (@call_id, @caller, @destination, @route_extension, @route_label, @status, @detail)`);
  const finishCall = db.prepare(`UPDATE calls SET ended_at=CURRENT_TIMESTAMP,
    duration_seconds=CAST((julianday(CURRENT_TIMESTAMP)-julianday(started_at))*86400 AS INTEGER),
    status=@status, detail=@detail WHERE id=@id`);
  const saveRegistration = db.prepare(`INSERT INTO registrations (username, contact, source_ip, expires_at)
    VALUES (@username, @contact, @source_ip, @expires_at)
    ON CONFLICT(username) DO UPDATE SET contact=excluded.contact, source_ip=excluded.source_ip,
    expires_at=excluded.expires_at, updated_at=CURRENT_TIMESTAMP`);
  const getRegistration = db.prepare('SELECT * FROM registrations WHERE username = ? AND expires_at > ?');
  const isRegisteredSource = db.prepare('SELECT 1 FROM registrations WHERE source_ip = ? AND username = ? AND expires_at > ? LIMIT 1');
  const selectCalls = db.prepare('SELECT * FROM calls ORDER BY id DESC LIMIT ?');
  const getSetting = db.prepare('SELECT value FROM settings WHERE key = ?');
  const setSetting = db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`);

  const sessionStore = new SQLiteSessionStore(db);
  const sessionPruner = setInterval(() => sessionStore.pruneExpired(), 15 * 60 * 1000);
  sessionPruner.unref();

  return {
    db,
    sessionStore,
    listRoutes: () => selectRoutes.all().map((row) => ({
      extension: row.extension,
      type: row.type,
      guildId: row.guild_id,
      targetId: row.target_id,
      label: row.label,
      enabled: Boolean(row.enabled),
      createdAt: row.created_at,
    })),
    getRoute: (extension) => {
      const row = selectRoute.get(extension);
      if (!row) return null;
      return { extension: row.extension, type: row.type, guildId: row.guild_id, targetId: row.target_id, label: row.label, enabled: Boolean(row.enabled) };
    },
    upsertRoute: (route) => upsertRoute.run({
      extension: route.extension,
      type: route.type,
      guild_id: route.guildId,
      target_id: route.targetId,
      label: route.label || '',
      enabled: route.enabled === false ? 0 : 1,
    }),
    deleteRoute: (extension) => deleteRoute.run(extension),
    createCall: (call) => insertCall.run({
      call_id: call.callId || null,
      caller: call.caller || '',
      destination: call.destination || '',
      route_extension: call.routeExtension || '',
      route_label: call.routeLabel || '',
      status: call.status || 'attempting',
      detail: call.detail || '',
    }).lastInsertRowid,
    finishCall: (id, status, detail = '') => finishCall.run({ id, status, detail }),
    saveRegistration: (registration) => saveRegistration.run(registration),
    getRegistration: (username) => getRegistration.get(username, Math.floor(Date.now() / 1000)) || null,
    isRegisteredSource: (sourceIp, username) => Boolean(isRegisteredSource.get(sourceIp, username, Math.floor(Date.now() / 1000))),
    listCalls: (limit = 50) => selectCalls.all(Math.max(1, Math.min(200, Number(limit) || 50))),
    getSetting: (key, fallback = null) => {
      const row = getSetting.get(key);
      return row ? row.value : fallback;
    },
    setSetting: (key, value) => setSetting.run(key, String(value)),
    close: () => {
      clearInterval(sessionPruner);
      db.close();
    },
  };
}

module.exports = { createStore };
