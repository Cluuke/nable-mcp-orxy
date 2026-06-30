/**
 * N-able MCP proxy
 * -------------------------------------------------------------------------
 * A Cloudflare Worker that sits in front of N-able's hosted MCP server.
 *
 * Why it exists:
 *   Claude's custom-connector flow requires OAuth 2.1 + Dynamic Client
 *   Registration (DCR) + PKCE. N-able MCP currently only accepts a STATIC
 *   bearer token, so Claude's connector cannot register with it directly
 *   (the "Couldn't register with N-central's sign-in service" error).
 *
 * What this does:
 *   - Speaks the full OAuth provider side that Claude expects (handled by
 *     @cloudflare/workers-oauth-provider: metadata, /register, /authorize,
 *     /token, PKCE). Claude registers and authenticates against THIS worker.
 *   - For every authorized MCP request, transparently forwards it upstream to
 *     N-able, injecting the static `Authorization: Bearer <NABLE_API_TOKEN>`.
 *     The N-able token lives in a Worker secret and is NEVER seen by Claude.
 *   - Gates who is allowed to authorize with a shared access code, so the
 *     public worker URL is not an open door into your N-able tenant.
 *
 * Security model (read this):
 *   - The /mcp endpoint is protected by the OAuth token THIS worker issues.
 *   - The only thing that hands out those tokens is the /authorize consent
 *     screen, which requires the shared access code (PROXY_GATE_SECRET).
 *   - There is no per-user scoping. Everyone who knows the access code and
 *     connects gets exactly the N-able scope of the single NABLE_API_TOKEN.
 *     Scope that token (via the N-able user who creates it) accordingly.
 */

import { OAuthProvider } from "@cloudflare/workers-oauth-provider";

export interface Env {
  // KV namespace used by the OAuth provider for token/grant/client storage.
  OAUTH_KV: KVNamespace;
  // Injected by the OAuth provider library; exposes completeAuthorization(), etc.
  OAUTH_PROVIDER: any;
  // --- secrets (set with `wrangler secret put ...`) ---
  NABLE_API_TOKEN: string; // static N-able API token (the upstream credential)
  PROXY_GATE_SECRET: string; // shared access code required at the consent screen
  // --- vars (set in wrangler.jsonc) ---
  NABLE_MCP_URL: string; // upstream, e.g. https://api.n-able.com/mcp-read-only
}

const DEFAULT_UPSTREAM = "https://api.n-able.com/mcp-read-only";

/* ------------------------------------------------------------------ *
 * API handler: transparent MCP reverse proxy to N-able.
 * Only reached AFTER the OAuth provider has validated the client token.
 * ------------------------------------------------------------------ */
const apiHandler = {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const upstreamUrl = env.NABLE_MCP_URL || DEFAULT_UPSTREAM;

    // Copy client headers, then strip what must not be forwarded and inject the
    // upstream credential. fetch() will set a correct Host for api.n-able.com.
    const headers = new Headers(request.headers);
    headers.delete("authorization"); // remove the token Claude sent to US
    headers.delete("host");
    headers.delete("content-length"); // body may be streamed; let it re-chunk
    headers.set("authorization", `Bearer ${env.NABLE_API_TOKEN}`);

    const hasBody = request.method !== "GET" && request.method !== "HEAD";

    const upstream = await fetch(upstreamUrl, {
      method: request.method,
      headers,
      body: hasBody ? request.body : undefined,
      // Required by the runtime when forwarding a streaming request body.
      ...(hasBody ? { duplex: "half" } : {}),
    } as RequestInit);

    // Stream the response straight back. Copying all response headers preserves
    // Content-Type and the Streamable-HTTP `Mcp-Session-Id` handshake header.
    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: new Headers(upstream.headers),
    });
  },
};

/* ------------------------------------------------------------------ *
 * Default handler: serves the /authorize consent screen (access-code
 * gated) plus a small landing page. Everything that is not an API call
 * with a valid token lands here.
 * ------------------------------------------------------------------ */
const defaultHandler = {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/authorize") {
      // Parse the inbound OAuth authorization request from the MCP client.
      const oauthReqInfo = await env.OAUTH_PROVIDER.parseAuthRequest(request);

      if (request.method === "GET") {
        return html(consentPage(encodeState(oauthReqInfo), ""));
      }

      if (request.method === "POST") {
        const form = await request.formData();
        const code = String(form.get("access_code") ?? "");
        const reqInfo = decodeState(String(form.get("state") ?? ""));

        if (!env.PROXY_GATE_SECRET || code !== env.PROXY_GATE_SECRET) {
          return html(
            consentPage(encodeState(reqInfo), "Incorrect access code — please try again."),
            401,
          );
        }

        // Approve. We do not store any per-user props; the upstream N-able
        // token is injected from env inside the API handler.
        const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
          request: reqInfo,
          userId: "nable-team",
          metadata: { label: "N-able MCP (team proxy)" },
          scope: reqInfo.scope,
          props: {},
        });
        return Response.redirect(redirectTo, 302);
      }
    }

    if (url.pathname === "/" || url.pathname === "/health") {
      return new Response(
        "N-able MCP proxy is running. Use this worker's /mcp URL as the connector URL in Claude.",
        { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    }

    return new Response("Not found", { status: 404 });
  },
};

/* ------------------------------ helpers ------------------------------ */

function encodeState(obj: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function decodeState(s: string): any {
  const bin = atob(s);
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}

function html(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function consentPage(state: string, error: string): string {
  const err = error
    ? `<p style="color:#b00020;margin:0 0 16px">${error}</p>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Connect to N-able MCP</title>
<style>
  body { font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
         background:#0f1115; color:#e8e8ea; display:flex; min-height:100vh;
         align-items:center; justify-content:center; margin:0; }
  .card { background:#191b22; border:1px solid #2a2d36; border-radius:14px;
          padding:32px; width:min(420px,92vw); box-shadow:0 10px 40px rgba(0,0,0,.4); }
  h1 { font-size:18px; margin:0 0 6px; }
  p.sub { color:#9aa0ab; font-size:14px; margin:0 0 22px; }
  label { display:block; font-size:13px; margin:0 0 6px; color:#c7ccd4; }
  input { width:100%; box-sizing:border-box; padding:11px 12px; border-radius:9px;
          border:1px solid #343844; background:#0f1115; color:#e8e8ea; font-size:15px; }
  button { margin-top:18px; width:100%; padding:12px; border:0; border-radius:9px;
           background:#5a6cff; color:#fff; font-size:15px; font-weight:600; cursor:pointer; }
  button:hover { background:#4a5cf0; }
  .note { margin-top:16px; font-size:12px; color:#7d828c; line-height:1.5; }
</style>
</head>
<body>
  <div class="card">
    <h1>Connect Claude to N-able</h1>
    <p class="sub">This connector proxies to your N-able platform. Enter the team access code to authorize.</p>
    ${err}
    <form method="post" action="/authorize">
      <input type="hidden" name="state" value="${state}" />
      <label for="access_code">Team access code</label>
      <input id="access_code" name="access_code" type="password" autocomplete="off" autofocus />
      <button type="submit">Authorize</button>
    </form>
    <p class="note">Authorizing grants Claude the access level of this proxy's
    N-able token. Only continue if you trust this Claude account.</p>
  </div>
</body>
</html>`;
}

/* ------------------------------------------------------------------ *
 * Export the OAuth provider as the Worker entrypoint. It serves the
 * OAuth endpoints itself and routes /mcp (post-auth) to apiHandler.
 * ------------------------------------------------------------------ */
export default new OAuthProvider({
  apiRoute: "/mcp",
  apiHandler,
  defaultHandler,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/token",
  clientRegistrationEndpoint: "/register",
});
