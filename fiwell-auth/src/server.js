// Fiwell MCP sign-in: one OAuth authorization server for all of Fiwell's MCP servers.
//
// Any AI client (Claude, ChatGPT, Grok, Gemini, Grok Build...) registers itself here
// (Dynamic Client Registration), the person signs in with their usual Fiwell login
// (Auth0, through ONE Auth0 application), confirms on a permission screen, and the
// client gets a short-lived JWT access token for the MCP it asked for, carrying the
// person's verified email in `fiwell_email`. The MCP checks that token against this
// server's keys (OIDC_ISSUER), so it needs configuration only, no code.
import express from 'express';
import Provider, { errors } from 'oidc-provider';
import * as oidc from 'openid-client';
import { generateKeyPairSync, randomBytes } from 'node:crypto';

import { openStore } from './store.js';
import { consentPage, errorPage } from './pages.js';

export function readConfig(env = process.env) {
  const required = (name) => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`${name} is required`);
    return value;
  };
  const resources = required('MCP_RESOURCES').split(',').map((s) => s.trim()).filter(Boolean);
  for (const r of resources) new URL(r);
  return {
    issuer: required('ISSUER').replace(/\/$/, ''),
    port: Number(env.PORT || 8080),
    dataDir: env.DATA_DIR || '/data',
    upstreamIssuer: required('UPSTREAM_ISSUER'),
    upstreamClientId: required('UPSTREAM_CLIENT_ID'),
    upstreamClientSecret: required('UPSTREAM_CLIENT_SECRET'),
    resources,
    accessTokenTtl: Number(env.ACCESS_TOKEN_TTL || 3600),
    refreshTokenTtl: Number(env.REFRESH_TOKEN_TTL || 30 * 24 * 3600),
    registrationsPerHour: Number(env.REGISTRATIONS_PER_IP_PER_HOUR || 30),
    allowInsecureUpstream: env.ALLOW_INSECURE_UPSTREAM === 'true',
  };
}

function loadOrCreateKeys(store) {
  let jwks = store.getKv('jwks');
  if (!jwks) {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = privateKey.export({ format: 'jwk' });
    jwk.kid = randomBytes(8).toString('hex');
    jwk.use = 'sig';
    jwk.alg = 'RS256';
    jwks = JSON.stringify({ keys: [jwk] });
    store.setKv('jwks', jwks);
  }
  let cookieKeys = store.getKv('cookie_keys');
  if (!cookieKeys) {
    cookieKeys = JSON.stringify([randomBytes(32).toString('base64url')]);
    store.setKv('cookie_keys', cookieKeys);
  }
  return { jwks: JSON.parse(jwks), cookieKeys: JSON.parse(cookieKeys) };
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

// Registration policy, applied before oidc-provider sees the request.
// - A client that registers a custom scheme (cursor://...) is a native app: mark it so,
//   because many clients omit application_type and oidc-provider's default (web) refuses
//   custom schemes.
// - http is allowed only on loopback addresses (desktop apps); everything else is https.
export function normaliseRegistration(body) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.redirect_uris)) return body;
  const parsed = body.redirect_uris.map((u) => URL.parse(String(u)));
  if (parsed.some((u) => !u)) return body; // let oidc-provider report it
  for (const u of parsed) {
    if (u.protocol === 'http:' && !LOOPBACK.has(u.hostname)) {
      const error = new Error('redirect_uris may use http only on loopback addresses');
      error.status = 400;
      error.oauth = { error: 'invalid_redirect_uri', error_description: error.message };
      throw error;
    }
  }
  const native = parsed.some((u) => u.protocol !== 'https:' && u.protocol !== 'http:')
    || parsed.some((u) => u.protocol === 'http:');
  if (native && body.application_type === undefined) {
    // native refuses https on loopback, which no real client registers.
    return { ...body, application_type: 'native' };
  }
  return body;
}

export async function createApp(config, { upstreamConfig } = {}) {
  const store = openStore(config.dataDir);
  store.purgeExpired();
  setInterval(() => store.purgeExpired(), 3600 * 1000).unref();
  const { jwks, cookieKeys } = loadOrCreateKeys(store);

  const upstream = upstreamConfig ?? await oidc.discovery(
    new URL(config.upstreamIssuer),
    config.upstreamClientId,
    config.upstreamClientSecret,
    undefined,
    config.allowInsecureUpstream ? { execute: [oidc.allowInsecureRequests] } : undefined,
  );

  const resources = new Set(config.resources);

  const provider = new Provider(config.issuer, {
    adapter: store.Adapter,
    jwks,
    cookies: { keys: cookieKeys },
    scopes: ['openid', 'email', 'offline_access'],
    claims: { openid: ['sub'], email: ['email', 'email_verified'] },
    clientDefaults: {
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'client_secret_basic',
      id_token_signed_response_alg: 'RS256',
    },
    pkce: { required: () => true },
    // Authorization code only (OAuth 2.1): no implicit or hybrid flows.
    responseTypes: ['code'],
    features: {
      devInteractions: { enabled: false },
      registration: { enabled: true, initialAccessToken: false },
      revocation: { enabled: true },
      userinfo: { enabled: true },
      resourceIndicators: {
        enabled: true,
        // A client that names no resource gets the first MCP (most clients send it).
        defaultResource: (ctx, client, oneOf) => oneOf ?? config.resources[0],
        useGrantedResource: () => true,
        getResourceServerInfo: (ctx, resourceIndicator) => {
          if (!resources.has(resourceIndicator)) throw new errors.InvalidTarget();
          return {
            scope: 'mcp',
            audience: resourceIndicator,
            accessTokenTTL: config.accessTokenTtl,
            accessTokenFormat: 'jwt',
            jwt: { sign: { alg: 'RS256' } },
          };
        },
      },
    },
    findAccount: async (ctx, sub) => {
      const account = store.findAccount(sub);
      if (!account) return undefined;
      return {
        accountId: sub,
        claims: async () => ({ sub, email: account.email, email_verified: true }),
      };
    },
    extraTokenClaims: async (ctx, token) => {
      if (token.kind !== 'AccessToken' || !token.accountId) return undefined;
      const account = store.findAccount(token.accountId);
      return account ? { fiwell_email: account.email } : undefined;
    },
    // A refresh token whenever the client may use the grant, not only with offline_access:
    // MCP clients ask for scopes inconsistently, and an hourly re-login is worse.
    issueRefreshToken: async (ctx, client) => client.grantTypeAllowed('refresh_token'),
    rotateRefreshToken: true,
    ttl: {
      AccessToken: config.accessTokenTtl,
      AuthorizationCode: 120,
      IdToken: 3600,
      Interaction: 1800,
      Session: 14 * 24 * 3600,
      Grant: config.refreshTokenTtl,
      RefreshToken: config.refreshTokenTtl,
    },
    interactions: { url: (ctx, interaction) => `/interaction/${interaction.uid}` },
    renderError: async (ctx, out) => {
      ctx.type = 'html';
      ctx.body = errorPage(out.error_description || out.error || 'Erro desconhecido.');
    },
  });
  provider.proxy = true;

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);

  app.get('/health', (req, res) => res.json({ status: 'ok' }));

  // RFC 8414 metadata: MCP clients look here first. Same document as OIDC discovery.
  app.get('/.well-known/oauth-authorization-server', (req, res, next) => {
    req.url = '/.well-known/openid-configuration';
    next();
  });

  // Every authorization is for an MCP: add the MCP scope when the client did not ask for
  // it (claude.ai asks only for offline_access), so the grant and the permission screen
  // always cover the MCP the token is for.
  app.get('/auth', (req, res, next) => {
    const url = new URL(req.originalUrl, config.issuer);
    const scopes = (url.searchParams.get('scope') ?? '').split(' ').filter(Boolean);
    if (!scopes.includes('mcp')) {
      url.searchParams.set('scope', [...scopes, 'mcp'].join(' '));
      req.url = `${url.pathname}${url.search}`;
    }
    next();
  });

  // Registration: rate limit per IP, then apply the redirect policy.
  const registrations = new Map();
  app.post('/reg', express.json({ limit: '20kb' }), (req, res, next) => {
    const hour = Math.floor(Date.now() / 3600000);
    const key = `${req.ip}:${hour}`;
    const count = (registrations.get(key) ?? 0) + 1;
    registrations.set(key, count);
    if (registrations.size > 10000) registrations.clear();
    if (count > config.registrationsPerHour) {
      res.status(429).json({ error: 'too_many_requests', error_description: 'try again later' });
      return;
    }
    try {
      req.body = normaliseRegistration(req.body);
    } catch (error) {
      if (error.oauth) {
        res.status(400).json(error.oauth);
        return;
      }
      throw error;
    }
    next();
  });

  app.get('/interaction/:uid', async (req, res, next) => {
    try {
      const details = await provider.interactionDetails(req, res);
      if (details.prompt.name === 'login') {
        const verifier = oidc.randomPKCECodeVerifier();
        const state = oidc.randomState();
        const nonce = oidc.randomNonce();
        store.saveUpstreamLogin(state, details.uid, verifier, nonce);
        const url = oidc.buildAuthorizationUrl(upstream, {
          redirect_uri: `${config.issuer}/login/callback`,
          scope: 'openid email',
          code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
          code_challenge_method: 'S256',
          state,
          nonce,
        });
        res.redirect(303, url.href);
        return;
      }
      if (details.prompt.name === 'consent') {
        const client = await provider.Client.find(details.params.client_id);
        const account = store.findAccount(details.session.accountId);
        const redirect = URL.parse(details.params.redirect_uri);
        res.type('html').send(consentPage({
          uid: details.uid,
          clientName: client?.clientName,
          redirectHost: redirect ? (redirect.host || redirect.protocol) : '',
          email: account?.email ?? '',
          isNewClient: true,
        }));
        return;
      }
      res.status(400).type('html').send(errorPage('Pedido de login inesperado.'));
    } catch (error) {
      next(error);
    }
  });

  app.get('/login/callback', async (req, res, next) => {
    try {
      const pending = store.takeUpstreamLogin(String(req.query.state ?? ''));
      if (!pending) {
        res.status(400).type('html').send(errorPage('O login expirou ou já foi usado.'));
        return;
      }
      const interaction = await provider.Interaction.find(pending.uid);
      if (!interaction) {
        res.status(400).type('html').send(errorPage('O login expirou.'));
        return;
      }
      if (req.query.error) {
        interaction.result = { error: 'access_denied', error_description: 'login cancelled' };
        await interaction.save(interaction.exp - Math.floor(Date.now() / 1000));
        res.redirect(303, interaction.returnTo);
        return;
      }
      const tokens = await oidc.authorizationCodeGrant(
        upstream,
        new URL(req.originalUrl, `${config.issuer}/`),
        { pkceCodeVerifier: pending.verifier, expectedState: pending.state, expectedNonce: pending.nonce },
      );
      let claims = tokens.claims();
      if (claims?.sub && (!claims.email || claims.email_verified === undefined)) {
        // Some providers keep email out of the ID token; UserInfo has it.
        const info = await oidc.fetchUserInfo(upstream, tokens.access_token, claims.sub);
        claims = { ...claims, email: info.email, email_verified: info.email_verified };
      }
      if (!claims?.sub || !claims.email) {
        res.status(400).type('html').send(errorPage('Sua conta não informou um e-mail.'));
        return;
      }
      if (claims.email_verified !== true) {
        res.status(403).type('html').send(errorPage(
          'Seu e-mail ainda não foi confirmado no login do Fiwell. Peça ao suporte do Fiwell para reenviar o e-mail de confirmação, clique no link que chegar e tente de novo.'));
        return;
      }
      store.saveAccount(claims.sub, String(claims.email).toLowerCase());
      interaction.result = { login: { accountId: claims.sub } };
      await interaction.save(interaction.exp - Math.floor(Date.now() / 1000));
      res.redirect(303, interaction.returnTo);
    } catch (error) {
      next(error);
    }
  });

  app.post('/interaction/:uid/confirm', express.urlencoded({ extended: false, limit: '2kb' }), async (req, res, next) => {
    try {
      const details = await provider.interactionDetails(req, res);
      if (details.prompt.name !== 'consent' || details.uid !== req.params.uid) {
        res.status(400).type('html').send(errorPage('Pedido de permissão inesperado.'));
        return;
      }
      if (req.body?.decision !== 'allow') {
        await provider.interactionFinished(req, res,
          { error: 'access_denied', error_description: 'the person denied access' },
          { mergeWithLastSubmission: false });
        return;
      }
      const { prompt: { details: missing }, params, session: { accountId } } = details;
      const grant = details.grantId
        ? await provider.Grant.find(details.grantId)
        : new provider.Grant({ accountId, clientId: params.client_id });
      if (missing.missingOIDCScope) grant.addOIDCScope(missing.missingOIDCScope.join(' '));
      if (missing.missingOIDCClaims) grant.addOIDCClaims(missing.missingOIDCClaims);
      if (missing.missingResourceScopes) {
        for (const [indicator, scopes] of Object.entries(missing.missingResourceScopes)) {
          grant.addResourceScope(indicator, scopes.join(' '));
        }
      }
      const grantId = await grant.save();
      await provider.interactionFinished(req, res,
        details.grantId ? {} : { consent: { grantId } },
        { mergeWithLastSubmission: true });
    } catch (error) {
      next(error);
    }
  });

  app.use(provider.callback());

  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    console.error(JSON.stringify({ level: 'error', msg: 'request failed', path: req.path, error: error?.message }));
    res.status(500).type('html').send(errorPage('Algo deu errado do nosso lado.'));
  });

  return { app, provider, store };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const config = readConfig();
  const { app } = await createApp(config);
  app.listen(config.port, () => {
    console.log(JSON.stringify({ level: 'info', msg: 'fiwell-mcp-auth listening', port: config.port, issuer: config.issuer }));
  });
}
