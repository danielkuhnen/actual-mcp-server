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
| `fly.staging.toml` | Fly.io app `fiwell-v2-mcp-staging` (region fra; Fly no longer takes new machines in cdg), writes on with every toolset but `admin` (plus bank sync and budget switching), pointing at `https://fiwell-v2-staging.fly.dev`, sign-in through Auth0 |
| `.github/workflows/fiwell-staging-deploy.yml` | Deploys to Fly on every push to `fiwell` |

## Sign-in through Auth0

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

Writes are on since 2026-12-18 (`MCP_READ_ONLY=false`), with every toolset but `admin`
(`MCP_TOOLSETS` in `fly.staging.toml`). From `admin`, `MCP_TOOLS` adds bank sync
(`manage_accounts`) and switching between the person's own budgets (`manage_budget_files`),
and `MCP_TOOLS_EXCLUDE` keeps that tool's import and export off. Each person can only change
the budgets Fiwell shares with them. Set `MCP_READ_ONLY` back to `true` to turn writes off again.

What exists if a write goes wrong:

- The AI clients: Claude and ChatGPT see which tools write (the tool annotations) and can be
  set to ask before each one. That is the first line of defence.
- The sync-server's history: every change to a budget is a message on the sync-server, with
  its time and the client that made it, and nothing in Actual is deleted outright (a delete
  sets a tombstone). So the MCP's changes after a given time can be found and reverted with new
  messages, without touching what the person changed themselves. No tool does this yet.
- Fly volume snapshots of `fiwell-v2-staging` (the sync-server): daily, kept 30 days (raised from 5 on 2026-12-18). Restoring
  one rolls back the whole server, everyone's budgets, so it is for disasters only.
- Not the app's undo: Ctrl+Z in Fiwell only undoes that tab's own last changes; changes that
  arrive by sync, the MCP's included, are not in it.

## Fork changes to upstream code

`MCP_TOOLS_EXCLUDE` (2026-12-18) takes single operations out after `MCP_TOOLSETS` and
`MCP_TOOLS` select, so `manage_budget_files` can switch budgets without import and export.
It touches `src/config.ts`, `src/lib/toolsets.ts`, `src/actualToolsManager.ts`, `.env.example`
and `docs/reference/configuration.md`, and `src/compact/tools/manage_budget_files.ts` describes
only the actions a server publishes (the full text is upstream's, unchanged), and
`tests/unit/config_drift.test.js` counts the new default; its test is `tests/fiwell/tools_exclude.test.js`
(`npm run build && node tests/fiwell/tools_exclude.test.js`). It is generic, so it is a
candidate for an upstream pull request. On an upstream merge keep it, unless upstream has
added an equivalent setting by then.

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
