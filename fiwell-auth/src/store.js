// SQLite storage for the sign-in service: oidc-provider models (clients, grants,
// codes, tokens, sessions, interactions), the accounts it has seen, the upstream
// (Auth0) login attempts in flight, and its own keys.
import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

export function openStore(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  const db = new Database(join(dataDir, 'fiwell-auth.sqlite'));
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS oidc (
      model TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL,
      grant_id TEXT, user_code TEXT, uid TEXT, expires_at INTEGER,
      PRIMARY KEY (model, id));
    CREATE INDEX IF NOT EXISTS oidc_grant ON oidc (grant_id);
    CREATE INDEX IF NOT EXISTS oidc_uid ON oidc (model, uid);
    CREATE INDEX IF NOT EXISTS oidc_exp ON oidc (expires_at);
    CREATE TABLE IF NOT EXISTS accounts (
      sub TEXT PRIMARY KEY, email TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS upstream_logins (
      state TEXT PRIMARY KEY, uid TEXT NOT NULL, verifier TEXT NOT NULL,
      nonce TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS kv (name TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);

  const now = () => Math.floor(Date.now() / 1000);

  function purgeExpired() {
    db.prepare('DELETE FROM oidc WHERE expires_at IS NOT NULL AND expires_at < ?').run(now());
    db.prepare('DELETE FROM upstream_logins WHERE created_at < ?').run(now() - 3600);
  }

  class Adapter {
    constructor(model) {
      this.model = model;
    }

    async upsert(id, payload, expiresIn) {
      db.prepare(`INSERT INTO oidc (model, id, payload, grant_id, user_code, uid, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (model, id) DO UPDATE SET payload = excluded.payload,
          grant_id = excluded.grant_id, user_code = excluded.user_code,
          uid = excluded.uid, expires_at = excluded.expires_at`).run(
        this.model, id, JSON.stringify(payload), payload.grantId ?? null,
        payload.userCode ?? null, payload.uid ?? null,
        expiresIn ? now() + expiresIn : null);
    }

    #row(where, value) {
      const row = db.prepare(`SELECT payload, expires_at FROM oidc WHERE model = ? AND ${where} = ?`)
        .get(this.model, value);
      if (!row) return undefined;
      if (row.expires_at !== null && row.expires_at < now()) return undefined;
      return JSON.parse(row.payload);
    }

    async find(id) { return this.#row('id', id); }
    async findByUid(uid) { return this.#row('uid', uid); }
    async findByUserCode(userCode) { return this.#row('user_code', userCode); }

    async consume(id) {
      const payload = this.#row('id', id);
      if (!payload) return;
      payload.consumed = now();
      db.prepare('UPDATE oidc SET payload = ? WHERE model = ? AND id = ?')
        .run(JSON.stringify(payload), this.model, id);
    }

    async destroy(id) {
      db.prepare('DELETE FROM oidc WHERE model = ? AND id = ?').run(this.model, id);
    }

    async revokeByGrantId(grantId) {
      db.prepare('DELETE FROM oidc WHERE grant_id = ?').run(grantId);
    }
  }

  return {
    db,
    Adapter,
    purgeExpired,
    getKv: (name) => db.prepare('SELECT value FROM kv WHERE name = ?').get(name)?.value,
    setKv: (name, value) => db.prepare('INSERT OR REPLACE INTO kv (name, value) VALUES (?, ?)').run(name, value),
    saveAccount: (sub, email) => db.prepare(`INSERT INTO accounts (sub, email, updated_at) VALUES (?, ?, ?)
      ON CONFLICT (sub) DO UPDATE SET email = excluded.email, updated_at = excluded.updated_at`).run(sub, email, now()),
    findAccount: (sub) => db.prepare('SELECT sub, email FROM accounts WHERE sub = ?').get(sub),
    saveUpstreamLogin: (state, uid, verifier, nonce) => db.prepare(
      'INSERT INTO upstream_logins (state, uid, verifier, nonce, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(state, uid, verifier, nonce, now()),
    takeUpstreamLogin: (state) => {
      const row = db.prepare('SELECT * FROM upstream_logins WHERE state = ?').get(state);
      if (row) db.prepare('DELETE FROM upstream_logins WHERE state = ?').run(state);
      if (!row || row.created_at < now() - 900) return undefined;
      return row;
    },
  };
}
