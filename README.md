# N-able MCP proxy (Cloudflare Worker)

An OAuth-fronting reverse proxy that lets Claude's **custom connector** talk to
N-able's hosted MCP server (`api.n-able.com`) — org-wide, on web and mobile,
with nothing running on anyone's machine.

## Why this exists

Claude's connector flow requires OAuth 2.1 + Dynamic Client Registration (DCR)
+ PKCE. N-able MCP currently accepts only a **static bearer token**, so Claude
can't register with it directly — that's the *"Couldn't register with
N-central's sign-in service"* error.

This Worker speaks the OAuth side Claude expects, and on each authorized request
forwards transparently to N-able with your static token injected. Claude never
sees the N-able token.

```
Claude (web/mobile)  --OAuth-->  this Worker  --Bearer token-->  api.n-able.com
```

## ⚠️ Security model — understand before deploying

- The `/mcp` endpoint is protected by the token **this Worker** issues.
- Tokens are only handed out at the `/authorize` consent screen, which requires
  a shared **access code** (`PROXY_GATE_SECRET`). That keeps the public URL from
  being an open door into your tenant.
- **There is no per-user scoping.** Everyone who knows the access code and
  connects gets exactly the N-able scope of the single `NABLE_API_TOKEN`.
  Scope that token deliberately via the N-able user who creates it.
- Default upstream is **read-only** (`/mcp-read-only`). Switching to `/mcp`
  grants write access including script execution on devices.

## Prerequisites

- A Cloudflare account (free tier is fine) with `wrangler` installed
  (`npm i -g wrangler` or use `npx wrangler`).
- An N-able API token from <https://n-able.app/api-token-management>, created by
  a user scoped to exactly the customers/devices the team should see.
- For org-wide rollout: a Claude **Team or Enterprise** plan (that's what lets an
  Owner deploy a connector to everyone). On an individual Pro/Max plan this same
  Worker still works as a personal connector — it fixes the DCR error either way.

## Deploy

```bash
# 1. Install deps
npm install
# (if the oauth provider version pin fails, run:
#  npm install @cloudflare/workers-oauth-provider@latest )

# 2. Authenticate wrangler to your Cloudflare account
npx wrangler login

# 3. Create the KV namespace and paste its id into wrangler.jsonc
npx wrangler kv namespace create OAUTH_KV
#   -> copy the printed id into the "kv_namespaces" id field

# 4. Set the two secrets
npx wrangler secret put NABLE_API_TOKEN     # your N-able API token
npx wrangler secret put PROXY_GATE_SECRET   # a strong shared access code

# 5. Deploy
npx wrangler deploy
```

Wrangler prints your Worker URL, e.g.
`https://nable-mcp-proxy.<your-subdomain>.workers.dev`.
Your connector URL is that host **+ `/mcp`**:
`https://nable-mcp-proxy.<your-subdomain>.workers.dev/mcp`

Quick check: opening the base URL in a browser should say
*"N-able MCP proxy is running."*

## Add it in Claude (Team/Enterprise, org-wide)

1. An Owner/Primary Owner goes to **Organization settings → Connectors → Add → Custom**.
2. Name it (e.g. *N-central*) and paste the `/mcp` URL. Leave the OAuth Client
   ID/Secret fields blank.
3. Save. The connector is now available to the org (web, desktop, and mobile).
4. Each member opens **Customize → Connectors**, clicks **Connect** on it, and
   when the consent screen appears enters the **team access code**
   (`PROXY_GATE_SECRET`). After that they enable it per chat with the **+** menu.

(Individual plan: same as step 2–4, but under **Customize → Connectors → Add custom connector**.)

## Day-2 operations

- **Rotate the N-able token:** `npx wrangler secret put NABLE_API_TOKEN` then
  `npx wrangler deploy`. No connector changes needed.
- **Change the access code:** `npx wrangler secret put PROXY_GATE_SECRET`,
  redeploy. Existing connected sessions keep working until their tokens expire;
  new authorizations need the new code.
- **Go read/write:** change `NABLE_MCP_URL` in `wrangler.jsonc` to
  `https://api.n-able.com/mcp` and redeploy. Do this knowingly — it enables
  script execution and device changes.
- **Logs:** `npx wrangler tail`.

## Optional hardening

- Put **Cloudflare Access** in front of the `/authorize` route only (not `/mcp`,
  which is already token-protected). That swaps the shared access code for real
  SSO on the browser step. Do **not** gate `/mcp` with Access — Claude's MCP
  client can't complete an Access login.
- Restrict the Worker to N-able's region/IPs upstream if you have egress
  controls.

## Files

- `src/index.ts` — the Worker (OAuth provider + N-able reverse proxy)
- `wrangler.jsonc` — config (KV binding, upstream URL var)
- `package.json` / `tsconfig.json` — build setup
