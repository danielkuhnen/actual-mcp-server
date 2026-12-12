# Fiwell fork of actual-mcp-server

This is Fiwell's fork of [agigante80/actual-mcp-server](https://github.com/agigante80/actual-mcp-server),
the MCP server that lets Claude and other assistants talk to an Actual Budget server.
Fiwell v2 is itself a fork of Actual Budget ([danielkuhnen/actual](https://github.com/danielkuhnen/actual)).

## Branches

- `main` mirrors upstream. Never commit to it; update it with GitHub's **Sync fork** button.
- `fiwell` is what we deploy. It is pinned to a reviewed upstream release tag plus the
  Fiwell-only files below. Changes reach it through pull requests.

`fiwell` is currently pinned to upstream **v0.42.1** (`@actual-app/api` 26.12.0). Since v0.29 the server publishes the
compact tool surface by default (15 tools over the same 85 operations), which suits
claude.ai better than the 85 legacy `actual_*` tools.

Keep Fiwell changes in new files where possible (a new tool is one new file in
`src/tools/`), so updating from upstream stays a clean merge. Fixes that are not
Fiwell-specific should go upstream as a pull request instead.

## Fiwell-only files

| File | Purpose |
|------|---------|
| `FIWELL.md` | This page |
| `fly.staging.toml` | Fly.io app `fiwell-v2-mcp-staging` (region fra; Fly no longer takes new machines in cdg), read-only, pointing at `https://fiwell-v2-staging.fly.dev`, sign-in through Auth0 |
| `.github/workflows/fiwell-staging-deploy.yml` | Deploys to Fly on every push to `fiwell` |

## Sign-in through Auth0

Clients such as claude.ai and ChatGPT sign in with OAuth (`AUTH_PROVIDER=oidc`) against
Fiwell's Auth0 tenant, through its custom domain `https://auth.fiwell.com.br/` (the
`OIDC_ISSUER` secret; tokens carry the domain the person signed in through, so don't mix it
with the tenant's `.us.auth0.com` address). Auth0 needs:

- An API whose identifier is exactly `https://fiwell-v2-mcp-staging.fly.dev/http`
  (`OIDC_RESOURCE`), so access tokens are JWTs with that audience. Its user-delegated
  access is per-app: only the AI client applications below are authorized. A new client
  needs its own application and that authorization, or its tokens are refused. Delete the
  machine-to-machine test application Auth0 creates with a new API; the server never uses
  client credentials.
- The tenant's Resource Parameter Compatibility Profile turned on, so the `resource`
  parameter MCP clients send is treated as the audience.
- One Regular Web Application per AI client, each with that client's callback:
  `https://claude.ai/api/mcp/auth_callback` for Claude (Client Secret Post) and
  `https://chatgpt.com/connector_platform_oauth_redirect` for ChatGPT (Client Secret Basic).
  Which method each client uses is not documented: if the token exchange fails, Auth0's logs
  say why and the method is one setting. Each client ID and secret goes into that client's
  connector settings, not into Fly.
- Each application's grant to request `openid` and `email`, so the server can read the
  caller's email from Auth0's UserInfo endpoint.

## Who sees which budget

The server does not keep a list of people. With `AUTH_BUDGET_ACL_SOURCE=actual` and
`AUTH_BUDGET_DISCOVERY=true` it asks the Fiwell sync-server which budgets are shared with the
signed-in user, matching the user's Auth0 email to the user name Fiwell stored at that user's
first OpenID login. A person with one budget lands on it; a person with several chooses one.

So adding someone (for example a course student) needs no change here:

1. Add them to Fiwell's user directory, and let them sign in to Fiwell with Auth0 and create
   their budget.
2. Give them the connector URL `https://fiwell-v2-mcp-staging.fly.dev/http` and the client
   ID and secret of the application for the AI client they use (Claude or ChatGPT).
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
