import type { PostgresClient } from "@stack/db-clients";
import type {
  AuthCode,
  Grant,
  McpRepo,
  NewToken,
  OAuthClient,
  StoredToken,
  TokenKind,
} from "./types.js";

/**
 * Self-hosted implementation, in the `mcp` schema. Timestamps go in as ISO
 * strings and come back as Postgres text, so they are converted to epoch
 * milliseconds here, where the domain code does its arithmetic.
 */
export function createPostgresMcpRepo(pg: PostgresClient): McpRepo {
  const { sql } = pg;
  const iso = (ms: number) => new Date(ms).toISOString();
  const ms = (ts: string) => new Date(ts).getTime();

  interface ClientRow {
    id: string;
    name: string | null;
    redirect_uris: string[];
    created_at: string;
  }
  const toClient = (r: ClientRow): OAuthClient => ({
    id: r.id,
    name: r.name,
    redirectUris: r.redirect_uris,
    createdAt: new Date(r.created_at).toISOString(),
  });

  interface GrantRow {
    client_id: string;
    user_id: string;
    email: string;
    display_name: string | null;
    scope: string;
    expires_at: string;
  }
  const toGrant = (r: GrantRow): Grant & { expiresAt: number } => ({
    clientId: r.client_id,
    userId: r.user_id,
    email: r.email,
    displayName: r.display_name,
    scope: r.scope,
    expiresAt: ms(r.expires_at),
  });

  return {
    async createClient({ name, redirectUris }) {
      const [row] = await sql<ClientRow[]>`
        INSERT INTO oauth_clients (name, redirect_uris)
        VALUES (${name}, ${sql.array(redirectUris)})
        RETURNING id, name, redirect_uris, created_at
      `;
      return toClient(row);
    },

    async getClient(id) {
      const [row] = await sql<ClientRow[]>`
        SELECT id, name, redirect_uris, created_at FROM oauth_clients WHERE id = ${id}
      `;
      return row ? toClient(row) : null;
    },

    async saveCode(hash, c: AuthCode) {
      await sql`
        INSERT INTO oauth_codes
          (code_hash, client_id, user_id, email, display_name, scope, redirect_uri, code_challenge, expires_at)
        VALUES (${hash}, ${c.clientId}, ${c.userId}, ${c.email}, ${c.displayName}, ${c.scope},
                ${c.redirectUri}, ${c.codeChallenge}, ${iso(c.expiresAt)})
      `;
    },

    async takeCode(hash) {
      const [row] = await sql<(GrantRow & { redirect_uri: string; code_challenge: string })[]>`
        DELETE FROM oauth_codes WHERE code_hash = ${hash}
        RETURNING client_id, user_id, email, display_name, scope, redirect_uri, code_challenge, expires_at
      `;
      if (!row) return null;
      return { ...toGrant(row), redirectUri: row.redirect_uri, codeChallenge: row.code_challenge };
    },

    async saveTokens(g: Grant, tokens: NewToken[]) {
      await sql.begin(async (tx) => {
        for (const t of tokens) {
          await tx`
            INSERT INTO oauth_tokens
              (token_hash, kind, client_id, user_id, email, display_name, scope, expires_at)
            VALUES (${t.hash}, ${t.kind}, ${g.clientId}, ${g.userId}, ${g.email}, ${g.displayName},
                    ${g.scope}, ${iso(t.expiresAt)})
          `;
        }
      });
    },

    async getToken(hash, kind: TokenKind) {
      const [row] = await sql<GrantRow[]>`
        SELECT client_id, user_id, email, display_name, scope, expires_at
        FROM oauth_tokens WHERE token_hash = ${hash} AND kind = ${kind}
      `;
      return row ? ({ ...toGrant(row), kind } satisfies StoredToken) : null;
    },

    async takeToken(hash, kind: TokenKind) {
      const [row] = await sql<GrantRow[]>`
        DELETE FROM oauth_tokens WHERE token_hash = ${hash} AND kind = ${kind}
        RETURNING client_id, user_id, email, display_name, scope, expires_at
      `;
      return row ? ({ ...toGrant(row), kind } satisfies StoredToken) : null;
    },

    async purgeExpired(now) {
      const cutoff = iso(now);
      const codes = await sql`DELETE FROM oauth_codes WHERE expires_at < ${cutoff}`;
      const tokens = await sql`DELETE FROM oauth_tokens WHERE expires_at < ${cutoff}`;
      return codes.count + tokens.count;
    },

    close: () => pg.close(),
  };
}
