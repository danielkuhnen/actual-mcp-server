# Fiwell fork of actual-mcp-server

This is Fiwell's fork of [agigante80/actual-mcp-server](https://github.com/agigante80/actual-mcp-server),
the MCP server that lets Claude and other assistants talk to an Actual Budget server.
Fiwell v2 is itself a fork of Actual Budget ([danielkuhnen/actual](https://github.com/danielkuhnen/actual)).

## Branches

- `main` mirrors upstream. Never commit to it; update it with GitHub's **Sync fork** button.
- `fiwell` is what we deploy. It is pinned to a reviewed upstream release tag plus the
  Fiwell-only files below. Changes reach it through pull requests.

`fiwell` is currently pinned to upstream **v0.47.0** (`@actual-app/api` 26.12.0). Since v0.29 the server publishes the
compact tool surface by default (15 tools), which suits claude.ai better than the legacy
`actual_*` tools, one per operation.

Keep Fiwell changes in new files where possible (a new tool is one new file in
`src/tools/`), so updating from upstream stays a clean merge. Fixes that are not
Fiwell-specific should go upstream as a pull request instead.

## Fiwell-only files

| File | Purpose |
|------|---------|
| `FIWELL.md` | This page |
| `fly.staging.toml` | Fly.io app `fiwell-v2-mcp-staging` (region fra; Fly no longer takes new machines in cdg), writes on with every toolset but `admin`, pointing at `https://fiwell-v2-staging.fly.dev`, sign-in through Auth0 |
| `.github/workflows/fiwell-staging-deploy.yml` | Deploys to Fly on every push to `fiwell` |
| `fiwell-auth/` | Fiwell's single sign-in for MCP clients (its own Fly app `fiwell-mcp-auth-staging`) |
| `.github/workflows/fiwell-auth-staging-deploy.yml` | Tests `fiwell-auth/` and deploys it when it changes on `fiwell` |

## Sign-in through Auth0

Since 2026-12-27 the MCP trusts the sign-in gateway instead (see "Single sign-in for MCP
clients" below); this section describes the direct Auth0 setup, which is the rollback.

Clients such as claude.ai and ChatGPT sign in with OAuth (`AUTH_PROVIDER=oidc`) against
Fiwell's Auth0 tenant, through its custom domain `https://auth.fiwell.com.br/` (the
`OIDC_ISSUER` secret; tokens carry the domain the person signed in through, so don't mix it
with the tenant's `.us.auth0.com` address). Auth0 needs:

- An API whose identifier is exactly `https://fiwell-v2-mcp-staging.fly.dev/http`
  (`OIDC_RESOURCE`), so access tokens are JWTs with that audience. Its "Default
  Permissions for Third-Party Applications" grant user-delegated access (client access
  stays off: the server never uses client credentials). Delete the machine-to-machine test
  application Auth0 creates with a new API.
- The tenant's Resource Parameter Compatibility Profile turned on, so the `resource`
  parameter MCP clients send is treated as the audience.
- A post-login Action that puts the user's email in tokens for that API. The server reads
  it from the token (`AUTH_BUDGET_ACL_IDENTITY_SOURCE=token`,
  `AUTH_BUDGET_ACL_CLAIM=fiwell_email`), because claude.ai asks only for `offline_access`,
  and Auth0's UserInfo endpoint refuses a token without `openid`. The claim is set only
  for a verified email: sign-up is open, so an unverified address could name someone
  else's budget. A student whose email is not verified is refused until they verify it
  (or it is marked verified in Auth0 > User Management > Users):

  ```js
  exports.onExecutePostLogin = async (event, api) => {
    const mcpApis = ['https://fiwell-v2-mcp-staging.fly.dev/http'];
    if (mcpApis.includes(event.resource_server?.identifier) && event.user.email && event.user.email_verified) {
      api.accessToken.setCustomClaim('fiwell_email', event.user.email);
    }
  };
  ```

- How each AI client is registered, without Dynamic Client Registration (which would add
  an application per connection):
  - Claude registers through a Client ID Metadata Document (CIMD): tenant setting "Client
    ID Metadata Document (CIMD) Registration" on, "Dynamic CIMD Registration" off, and the
    application imported once with Applications > Create Application > Import from URL,
    `https://claude.ai/oauth/mcp-oauth-client-metadata`. It is a third-party public client,
    so the login connection (Username-Password-Authentication) is promoted to domain level.
    People add the connector with the URL alone.
  - Clients without a usable CIMD (ChatGPT's needs `private_key_jwt`, an Enterprise
    feature) get a Regular Web Application with their callback, for example
    `https://chatgpt.com/connector_platform_oauth_redirect` (Client Secret Basic), and people
    paste its client ID and secret into the connector settings. "Claude (MCP staging)"
    (Client Secret Post) is kept as a fallback of that kind.

## Who sees which budget

The server does not keep a list of people. With `AUTH_BUDGET_ACL_SOURCE=actual` and
`AUTH_BUDGET_DISCOVERY=true` it asks the Fiwell sync-server which budgets are shared with the
signed-in user, matching the user's Auth0 email to the user name Fiwell stored at that user's
first OpenID login. A person with one budget lands on it; a person with several chooses one.

So adding someone (for example a course student) needs no change here:

1. Add them to Fiwell's user directory, and let them sign in to Fiwell with Auth0 and create
   their budget.
2. Give them the connector URL `https://fiwell-v2-mcp-staging.fly.dev/http` (with ChatGPT,
   also the client ID and secret of its application).
3. They add it in that client and sign in with the same Auth0 login.

Limits to keep in mind:

- The server still reaches Fiwell with the sync-server password, which opens every budget.
  It only hands each person their own, but that password is the one secret to protect.
- It keeps one budget open at a time. People using it at the same moment take turns, and
  each switch reloads the other budget. Fine for a pilot; slow for a whole class at once.
- The sync-server must be in OpenID mode. In password mode no user has a name, so every
  caller is refused. The startup log line `dynamic ACL preflight` lists the user names it
  can match.

## Later: each person's own budget API key

Actual 26.12 adds budget-scoped API keys (**Settings → General → Security → API keys**),
passed to `@actual-app/api` as `sessionToken`. No MCP server, this one included, accepts a
key per signed-in user yet. Doing so would remove the shared sync-server password: each
person would paste their own key once at sign-in, and could revoke it in Fiwell. That needs
code (a key form in the OAuth flow, keys stored encrypted per user), best proposed upstream.

## Writes and what to do when one goes wrong

Writes are on since 2026-12-18 (`MCP_READ_ONLY=false`), with every toolset but `admin`, plus bank sync (`MCP_TOOLS=manage_accounts`)
(`MCP_TOOLSETS` in `fly.staging.toml`). Each person can only change the budgets Fiwell shares
with them. Set `MCP_READ_ONLY` back to `true` to turn writes off again.

What exists if a write goes wrong:

- The AI clients: Claude and ChatGPT see which tools write (the tool annotations) and can be
  set to ask before each one. That is the first line of defence.
- The sync-server's history: every change to a budget is a message on the sync-server, with
  its time and the client that made it, and nothing in Actual is deleted outright (a delete
  sets a tombstone). So the MCP's changes after a given time can be found and reverted with new
  messages, without touching what the person changed themselves. No tool does this yet.
- Fly volume snapshots of `fiwell-v2-staging` (the sync-server): daily, kept 5 days. Restoring
  one rolls back the whole server, everyone's budgets, so it is for disasters only.
- Not the app's undo: Ctrl+Z in Fiwell only undoes that tab's own last changes; changes that
  arrive by sync, the MCP's included, are not in it.

## Single sign-in for MCP clients (`fiwell-auth/`)

Today each AI service needs its own Auth0 application (Claude and Grok through CIMD,
ChatGPT with a manual client id and secret), and the Auth0 Free plan allows 10. `fiwell-auth`
is a small OAuth server in front of Auth0 that removes that:

- any AI client registers itself (Dynamic Client Registration), nothing is created in Auth0;
- the person signs in with their usual Fiwell login, through ONE Auth0 application
  ("Fiwell MCP login"), and must have a verified email;
- a permission screen (Portuguese) names the AI client, its redirect host and the account,
  because anyone can register a client;
- the client gets a 1-hour JWT access token for the MCP it asked for (`aud` = that MCP's
  `OIDC_RESOURCE`, claim `fiwell_email`) and a 30-day refresh token.

The MCP needs configuration only: `OIDC_ISSUER` = this server. It keeps
`AUTH_BUDGET_ACL_CLAIM=fiwell_email`. Built on `oidc-provider` and `openid-client`, SQLite
on a Fly volume (clients, grants, tokens, its own signing key). Tests: `cd fiwell-auth && npm test`
(full flow against a mock Auth0).

### Setting it up on staging

1. Fly (Daniel): `fly apps create fiwell-mcp-auth-staging -o personal`, then
   `fly volumes create fiwell_mcp_auth_data -a fiwell-mcp-auth-staging -r fra -s 1`, and a deploy
   token `fly tokens create deploy -a fiwell-mcp-auth-staging` saved as the GitHub secret
   `FLY_AUTH_API_TOKEN` of this repository.
2. Auth0: application "Fiwell MCP login", Regular Web Application, Allowed Callback URL
   `https://fiwell-mcp-auth-staging.fly.dev/login/callback`, grant Authorization Code,
   only the Username-Password-Authentication connection, token endpoint auth Client Secret (Post).
3. Fly secrets (Daniel): `fly secrets set -a fiwell-mcp-auth-staging UPSTREAM_CLIENT_ID=... UPSTREAM_CLIENT_SECRET=...`.
4. Merge to `fiwell`: the workflow tests and deploys. Check
   `https://fiwell-mcp-auth-staging.fly.dev/.well-known/oauth-authorization-server`.
5. Switch the MCP: `OIDC_ISSUER = 'https://fiwell-mcp-auth-staging.fly.dev'` in `fly.staging.toml`
   `[env]`, merged, then `fly secrets unset OIDC_ISSUER -a fiwell-v2-mcp-staging` (the secret would
   win over `[env]`). Every connected AI client signs in once more. To go back, set the secret
   to `https://auth.fiwell.com.br/` again. Done 2026-12-27.
   Only Auth0 users whose email is verified get through the gateway: an old account that never
   clicked the confirmation link needs "Send verification email" (or the email marked
   verified) in Auth0 first.
6. Once every client works through it, the per-service Auth0 applications (Claude, Cursor,
   ChatGPT) and the Auth0 Action that adds `fiwell_email` can go.

## Updating to a new upstream release

1. Sync `main` with upstream.
2. Read the upstream changes between the pinned tag and the new one (release notes and diff),
   paying attention to auth, HTTP and anything that sends data off the server.
3. Check that the new release's `@actual-app/api` version is at least the version the
   Fiwell sync-server runs. An older API cannot be trusted to open a budget a newer client
   has migrated.
4. Open a pull request merging the new tag into `fiwell`, and bump `VERSION` in
   `fly.staging.toml`. Merging it deploys.

## Upstream workflows

The upstream workflows (`ci-cd.yml`, `dependency-update.yml`, `api-surface-drift.yml`, and
the rest) publish npm packages and Docker images and open release pull requests. They are not
meant to run in this fork: disable them in the repository's Actions tab and keep only
**Fiwell MCP staging deploy** enabled.
