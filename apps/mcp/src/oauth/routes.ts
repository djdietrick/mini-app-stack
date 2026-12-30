import { type AnyRoute, AppError, createRouteBuilder } from "@stack/service-kit";
import { z } from "zod";
import type { Grant, McpRepo } from "../repo/types.js";
import { SCOPES, SCOPE_IDS, grantScopes, parseScope } from "../scopes.js";
import { hashSecret, newSecret, pkceMatches } from "./crypto.js";
import { isAllowedRedirect, redirectMatches } from "./redirects.js";

/**
 * The connector's OAuth 2.1 authorization server, as Claude's custom
 * connectors expect it (claude.com/docs/connectors/building/authentication):
 * discovery metadata, dynamic client registration, the authorization code
 * flow with S256 PKCE, and rotating refresh tokens. Public clients only:
 * Claude registers with token_endpoint_auth_method "none".
 *
 * There is no sign-in of its own. The consent page (web/) is an ordinary
 * stack SPA behind <AuthGate>, so the person signs in exactly as they do to
 * Crate or Pantry, and the two consent routes below are cookie-authenticated
 * like any app route. The code they mint carries that user's id, so tokens act
 * as the same user the apps already know.
 */

export interface OAuthOptions {
  /** Origin the connector is reached at, no trailing slash. Issuer and resource derive from it. */
  publicUrl: string;
  /** Redirect URIs allowed beyond Claude's own (see redirects.ts). */
  extraRedirectUris?: string[];
  now?: () => number;
  codeTtlMs?: number;
  accessTtlMs?: number;
  refreshTtlMs?: number;
}

const DEFAULTS = {
  codeTtlMs: 5 * 60 * 1000,
  accessTtlMs: 60 * 60 * 1000,
  // Sliding: every refresh issues a new one. The daily album routine keeps it alive.
  refreshTtlMs: 90 * 24 * 60 * 60 * 1000,
};

/** Paths, relative to publicUrl. The SPA serves AUTHORIZE_PATH; the rest are routes below. */
export const AUTHORIZE_PATH = "/oauth/authorize";
export const MCP_PATH = "/mcp";
export const RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource";

const route = createRouteBuilder<McpRepo>();

/** OAuth errors are `{ "error": "<code>" }` with the RFC's codes. */
const oauthError = (code: string, status = 400) => new AppError(status, code);

const authorizeParams = z.object({
  response_type: z.literal("code"),
  client_id: z.string().uuid(),
  redirect_uri: z.string().url(),
  code_challenge: z.string().min(43).max(128),
  code_challenge_method: z.literal("S256"),
  state: z.string().max(2000).optional(),
  scope: z.string().max(500).optional(),
  resource: z.string().max(500).optional(),
});
type AuthorizeParams = z.infer<typeof authorizeParams>;

const tokenBody = z
  .object({
    grant_type: z.string(),
    client_id: z.string().optional(),
    code: z.string().optional(),
    redirect_uri: z.string().optional(),
    code_verifier: z.string().optional(),
    refresh_token: z.string().optional(),
    scope: z.string().optional(),
    resource: z.string().optional(),
  })
  .passthrough();

const registerBody = z
  .object({
    redirect_uris: z.array(z.string().max(500)).min(1).max(10),
    client_name: z.string().max(200).optional(),
  })
  .passthrough();

const NO_STORE = { "cache-control": "no-store", pragma: "no-cache" };

export function oauthRoutes(opts: OAuthOptions): AnyRoute<McpRepo>[] {
  const base = opts.publicUrl.replace(/\/+$/, "");
  const now = opts.now ?? Date.now;
  const ttl = { ...DEFAULTS, ...opts };
  const resource = `${base}${MCP_PATH}`;

  const protectedResource = () => ({
    resource,
    authorization_servers: [base],
    scopes_supported: SCOPE_IDS,
    bearer_methods_supported: ["header"],
    resource_name: "Mini app stack",
  });

  const authorizationServer = () => ({
    issuer: base,
    authorization_endpoint: `${base}${AUTHORIZE_PATH}`,
    token_endpoint: `${base}/api/oauth/token`,
    registration_endpoint: `${base}/api/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: SCOPE_IDS,
    authorization_response_iss_parameter_supported: true,
  });

  function checkResource(value: string | undefined) {
    if (value !== undefined && value.replace(/\/+$/, "") !== resource) {
      throw oauthError("invalid_target");
    }
  }

  /** Everything the consent page and the approval check before trusting a request. */
  async function validate(repo: McpRepo, p: AuthorizeParams) {
    const client = await repo.getClient(p.client_id);
    if (!client) throw oauthError("invalid_client");
    if (!redirectMatches(client.redirectUris, p.redirect_uri)) {
      throw oauthError("invalid_redirect_uri");
    }
    checkResource(p.resource);
    return { client, scopes: grantScopes(p.scope) };
  }

  function redirectWith(p: AuthorizeParams, params: Record<string, string>) {
    const url = new URL(p.redirect_uri);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    if (p.state !== undefined) url.searchParams.set("state", p.state);
    url.searchParams.set("iss", base);
    return url.toString();
  }

  async function issue(repo: McpRepo, grant: Grant) {
    const access = newSecret();
    const refresh = newSecret();
    const t = now();
    await repo.saveTokens(grant, [
      { hash: hashSecret(access), kind: "access", expiresAt: t + ttl.accessTtlMs },
      { hash: hashSecret(refresh), kind: "refresh", expiresAt: t + ttl.refreshTtlMs },
    ]);
    return {
      access_token: access,
      token_type: "Bearer",
      expires_in: Math.floor(ttl.accessTtlMs / 1000),
      refresh_token: refresh,
      scope: grant.scope,
    };
  }

  const invalidRequest = () => oauthError("invalid_request");

  return [
    // ---------- discovery (RFC 9728, RFC 8414) ----------

    route({
      method: "GET",
      path: RESOURCE_METADATA_PATH,
      public: true,
      handler: async () => protectedResource(),
    }),
    route({
      method: "GET",
      path: `${RESOURCE_METADATA_PATH}${MCP_PATH}`,
      public: true,
      handler: async () => protectedResource(),
    }),
    route({
      method: "GET",
      path: "/.well-known/oauth-authorization-server",
      public: true,
      handler: async () => authorizationServer(),
    }),

    // ---------- dynamic client registration (RFC 7591) ----------

    route({
      method: "POST",
      path: "/api/oauth/register",
      public: true,
      input: { body: registerBody },
      onInvalid: () => oauthError("invalid_client_metadata"),
      status: () => 201,
      headers: NO_STORE,
      handler: async ({ repo }, { body }) => {
        const extra = opts.extraRedirectUris ?? [];
        if (!body.redirect_uris.every((u) => isAllowedRedirect(u, extra))) {
          throw oauthError("invalid_redirect_uri");
        }
        const client = await repo.createClient({
          name: body.client_name ?? null,
          redirectUris: body.redirect_uris,
        });
        return {
          client_id: client.id,
          client_id_issued_at: Math.floor(new Date(client.createdAt).getTime() / 1000),
          client_name: client.name ?? undefined,
          redirect_uris: client.redirectUris,
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        };
      },
    }),

    // ---------- consent (cookie-authenticated, called by web/) ----------

    route({
      method: "GET",
      path: "/api/oauth/request",
      input: { query: authorizeParams },
      onInvalid: invalidRequest,
      handler: async ({ repo, user }, { query }) => {
        const { client, scopes } = await validate(repo, query);
        return {
          clientName: client.name,
          redirectHost: new URL(query.redirect_uri).host,
          scopes: scopes.map((id) => ({ id, label: SCOPES[id] })),
          user: { email: user.email, displayName: user.displayName },
        };
      },
    }),

    route({
      method: "POST",
      path: "/api/oauth/approve",
      input: { body: authorizeParams.extend({ decision: z.enum(["allow", "deny"]) }) },
      onInvalid: invalidRequest,
      handler: async ({ repo, user }, { body }) => {
        const { scopes } = await validate(repo, body);
        if (body.decision === "deny") {
          return { redirectTo: redirectWith(body, { error: "access_denied" }) };
        }
        const code = newSecret();
        await repo.saveCode(hashSecret(code), {
          clientId: body.client_id,
          userId: user.userId,
          email: user.email,
          displayName: user.displayName,
          scope: scopes.join(" "),
          redirectUri: body.redirect_uri,
          codeChallenge: body.code_challenge,
          expiresAt: now() + ttl.codeTtlMs,
        });
        return { redirectTo: redirectWith(body, { code }) };
      },
    }),

    // ---------- token endpoint (form-encoded) ----------

    route({
      method: "POST",
      path: "/api/oauth/token",
      public: true,
      input: { body: tokenBody },
      onInvalid: invalidRequest,
      headers: NO_STORE,
      handler: async ({ repo }, { body }) => {
        checkResource(body.resource);

        if (body.grant_type === "authorization_code") {
          const { code, client_id, redirect_uri, code_verifier } = body;
          if (!code || !client_id || !redirect_uri || !code_verifier) throw invalidRequest();
          // Taken before checking, so a code gets exactly one attempt.
          const stored = await repo.takeCode(hashSecret(code));
          if (
            !stored ||
            stored.expiresAt <= now() ||
            stored.clientId !== client_id ||
            stored.redirectUri !== redirect_uri ||
            !pkceMatches(code_verifier, stored.codeChallenge)
          ) {
            throw oauthError("invalid_grant");
          }
          return issue(repo, stored);
        }

        if (body.grant_type === "refresh_token") {
          const { refresh_token, client_id } = body;
          if (!refresh_token || !client_id) throw invalidRequest();
          // Rotation: the old refresh token is gone whatever happens next.
          const stored = await repo.takeToken(hashSecret(refresh_token), "refresh");
          if (!stored || stored.expiresAt <= now() || stored.clientId !== client_id) {
            throw oauthError("invalid_grant");
          }
          // A refresh may narrow the scope, never widen it.
          const held = parseScope(stored.scope);
          const scope = body.scope
            ? held.filter((s) => grantScopes(body.scope).includes(s))
            : held;
          return issue(repo, { ...stored, scope: (scope.length ? scope : held).join(" ") });
        }

        throw oauthError("unsupported_grant_type");
      },
    }),
  ];
}
