// End-to-end test of the sign-in service against a mock upstream (an Auth0 stand-in):
// self-registration, upstream login, permission screen, token, refresh, refusals.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import express from 'express';
import Provider from 'oidc-provider';
import { createRemoteJWKSet, jwtVerify, decodeJwt } from 'jose';

import { createApp, normaliseRegistration } from '../src/server.js';

const MCP = 'https://mcp.example.test/http';
let upstreamServer; let authServer; let dataDir;
let upstreamUrl; let authUrl;
let upstreamUser = { sub: 'auth0|123', email: 'Pessoa@Example.com', email_verified: true };

function listen(app) {
  return new Promise((resolve) => {
    const server = createServer(app).listen(0, '127.0.0.1', () => resolve(server));
  });
}

before(async () => {
  // Mock upstream: logs the current upstreamUser in without a form.
  const upApp = express();
  upstreamServer = await listen(upApp);
  upstreamUrl = `http://127.0.0.1:${upstreamServer.address().port}`;
  dataDir = mkdtempSync(join(tmpdir(), 'fiwell-auth-test-'));
  const authApp = express();
  authServer = await listen(authApp);
  authUrl = `http://127.0.0.1:${authServer.address().port}`;
  const up = new Provider(upstreamUrl, {
    clients: [{ client_id: 'gateway', client_secret: 'gateway-secret', redirect_uris: [`${authUrl}/login/callback`] }],
    claims: { openid: ['sub'], email: ['email', 'email_verified'] },
    findAccount: async (ctx, sub) => ({ accountId: sub, claims: async () => ({ ...upstreamUser, sub }) }),
    features: { devInteractions: { enabled: false } },
    interactions: { url: (ctx, i) => `/interaction/${i.uid}` },
    pkce: { required: () => true },
  });
  upApp.get('/interaction/:uid', async (req, res) => {
    const d = await up.interactionDetails(req, res);
    if (d.prompt.name === 'login') {
      return up.interactionFinished(req, res, { login: { accountId: upstreamUser.sub } }, { mergeWithLastSubmission: false });
    }
    const grant = new up.Grant({ accountId: d.session.accountId, clientId: d.params.client_id });
    grant.addOIDCScope('openid email');
    grant.addOIDCClaims(['email', 'email_verified']);
    return up.interactionFinished(req, res, { consent: { grantId: await grant.save() } }, { mergeWithLastSubmission: true });
  });
  upApp.use(up.callback());

  const { app } = await createApp({
    issuer: authUrl, dataDir, upstreamIssuer: upstreamUrl,
    upstreamClientId: 'gateway', upstreamClientSecret: 'gateway-secret',
    resources: [MCP], accessTokenTtl: 600, refreshTokenTtl: 3600,
    registrationsPerHour: 100, allowInsecureUpstream: true,
  });
  authApp.use(app);
});

after(() => {
  upstreamServer?.close(); authServer?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

// Minimal browser: follows redirects within our two servers, keeps cookies per host.
function browser() {
  const jar = new Map();
  return async function go(url, init = {}) {
    let current = new URL(url);
    let options = init;
    for (let i = 0; i < 20; i++) {
      const cookies = jar.get(current.host) ?? {};
      const headers = { ...(options.headers ?? {}), cookie: Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ') };
      const res = await fetch(current, { ...options, headers, redirect: 'manual' });
      if (process.env.TRACE) console.error(res.status, current.href.slice(0, 160));
      for (const sc of res.headers.getSetCookie()) {
        const [pair] = sc.split(';');
        const idx = pair.indexOf('=');
        const all = jar.get(current.host) ?? {};
        all[pair.slice(0, idx)] = pair.slice(idx + 1);
        jar.set(current.host, all);
      }
      if (res.status >= 300 && res.status < 400) {
        const next = new URL(res.headers.get('location'), current);
        if (![new URL(authUrl).host, new URL(upstreamUrl).host].includes(next.host)) return { redirectedTo: next };
        current = next; options = {};
        continue;
      }
      return { res, url: current, body: await res.text() };
    }
    throw new Error('too many redirects');
  };
}

async function register(body) {
  const res = await fetch(`${authUrl}/reg`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, json: await res.json() };
}

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

async function authorize(go, client, { redirectUri, scope = 'openid email offline_access', resource = MCP, prompt } = {}) {
  const { verifier, challenge } = pkce();
  const u = new URL(`${authUrl}/auth`);
  Object.entries({ response_type: 'code', client_id: client.client_id, redirect_uri: redirectUri, scope,
    code_challenge: challenge, code_challenge_method: 'S256', state: 'xyz', resource, ...(prompt ? { prompt } : {}) })
    .forEach(([k, v]) => u.searchParams.set(k, v));
  return { first: await go(u), verifier };
}

async function token(client, params) {
  const res = await fetch(`${authUrl}/token`, { method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: client.client_id, ...params }) });
  return { status: res.status, json: await res.json() };
}

test('metadata advertises registration on both well-known paths', async () => {
  for (const path of ['/.well-known/openid-configuration', '/.well-known/oauth-authorization-server']) {
    const meta = await (await fetch(authUrl + path)).json();
    assert.equal(meta.issuer, authUrl);
    assert.ok(meta.registration_endpoint);
    assert.ok(meta.code_challenge_methods_supported.includes('S256'));
    assert.deepEqual(meta.response_types_supported, ['code']);
    assert.ok(!meta.grant_types_supported.includes('implicit'));
  }
});

test('registration policy', () => {
  assert.equal(normaliseRegistration({ redirect_uris: ['cursor://x/cb', 'https://a.test/cb'] }).application_type, 'native');
  assert.equal(normaliseRegistration({ redirect_uris: ['https://a.test/cb'] }).application_type, undefined);
  assert.throws(() => normaliseRegistration({ redirect_uris: ['http://evil.test/cb'] }));
});

test('full flow: register (Cursor-like), login, consent, JWT for the MCP, refresh', async () => {
  const redirectUri = 'http://localhost:8787/callback';
  const reg = await register({ client_name: 'Grok Build <script>', token_endpoint_auth_method: 'none',
    redirect_uris: ['cursor://anysphere.cursor-mcp/oauth/callback', 'https://www.cursor.com/agents/mcp/oauth/callback', redirectUri],
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] });
  assert.equal(reg.status, 201, JSON.stringify(reg.json));
  const client = reg.json;
  const go = browser();
  const { first, verifier } = await authorize(go, client, { redirectUri, prompt: 'consent' });
  assert.equal(first.res?.status, 200, (first.body ?? "") + " " + first.url + " " + first.redirectedTo);
  assert.match(first.body, /quer acessar seu Fiwell/);
  assert.match(first.body, /pessoa@example\.com/);
  assert.ok(!first.body.includes('<script>'), 'client name must be escaped');
  const uid = first.url.pathname.split('/')[2];
  const done = await go(`${authUrl}/interaction/${uid}/confirm`, { method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'decision=allow' });
  assert.ok(done.redirectedTo, `expected a redirect to the client, got ${done.res?.status} ${done.body}`);
  const code = done.redirectedTo.searchParams.get('code');
  assert.ok(code, done.redirectedTo.href);

  const t = await token(client, { grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier, resource: MCP });
  assert.equal(t.status, 200, JSON.stringify(t.json));
  assert.ok(t.json.refresh_token, 'refresh token expected');
  const jwks = createRemoteJWKSet(new URL(`${authUrl}/jwks`));
  const { payload } = await jwtVerify(t.json.access_token, jwks, { issuer: authUrl, audience: MCP });
  assert.equal(payload.fiwell_email, 'pessoa@example.com');
  assert.equal(payload.sub, 'auth0|123');

  const r = await token(client, { grant_type: 'refresh_token', refresh_token: t.json.refresh_token, resource: MCP });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(decodeJwt(r.json.access_token).fiwell_email, 'pessoa@example.com');
  assert.equal(decodeJwt(r.json.access_token).aud, MCP);
});

test('client asking only offline_access (like claude.ai) still gets an MCP token', async () => {
  const redirectUri = 'https://claude.example.test/api/mcp/auth_callback';
  const reg = await register({ client_name: 'Claude', token_endpoint_auth_method: 'client_secret_post', redirect_uris: [redirectUri],
    grant_types: ['authorization_code', 'refresh_token'] });
  assert.equal(reg.status, 201, JSON.stringify(reg.json));
  const client = reg.json;
  const go = browser();
  const { first, verifier } = await authorize(go, client, { redirectUri, scope: 'offline_access' });
  assert.ok(first.url, String(first.redirectedTo));
  const uid = first.url.pathname.split('/')[2];
  const done = await go(`${authUrl}/interaction/${uid}/confirm`, { method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'decision=allow' });
  const code = done.redirectedTo.searchParams.get('code');
  const t = await token(client, { grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier,
    resource: MCP, client_secret: client.client_secret });
  assert.equal(t.status, 200, JSON.stringify(t.json));
  assert.equal(decodeJwt(t.json.access_token).aud, MCP);
  assert.equal(decodeJwt(t.json.access_token).fiwell_email, 'pessoa@example.com');
});

test('deny returns access_denied to the client', async () => {
  const redirectUri = 'https://deny.example.test/cb';
  const { json: client } = await register({ redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' });
  const go = browser();
  const { first } = await authorize(go, client, { redirectUri });
  const uid = first.url.pathname.split('/')[2];
  const done = await go(`${authUrl}/interaction/${uid}/confirm`, { method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'decision=deny' });
  assert.equal(done.redirectedTo.searchParams.get('error'), 'access_denied');
});

test('unknown resource is refused', async () => {
  const redirectUri = 'https://other.example.test/cb';
  const { json: client } = await register({ redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' });
  const go = browser();
  const { first } = await authorize(go, client, { redirectUri, resource: 'https://not-ours.test/mcp' });
  assert.equal(first.redirectedTo?.searchParams.get('error'), 'invalid_target');
});

test('unverified email is refused', async () => {
  upstreamUser = { sub: 'auth0|999', email: 'nova@example.com', email_verified: false };
  try {
    const redirectUri = 'https://unverified.example.test/cb';
    const { json: client } = await register({ redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' });
    const go = browser();
    const { first } = await authorize(go, client, { redirectUri });
    assert.equal(first.res.status, 403);
    assert.match(first.body, /não foi confirmado/);
  } finally {
    upstreamUser = { sub: 'auth0|123', email: 'Pessoa@Example.com', email_verified: true };
  }
});

test('http redirect outside loopback is refused at registration', async () => {
  const r = await register({ redirect_uris: ['http://evil.test/cb'] });
  assert.equal(r.status, 400);
});
