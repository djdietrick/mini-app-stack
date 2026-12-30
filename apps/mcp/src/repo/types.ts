import type { Closable } from "@stack/service-kit";

/**
 * The connector's own data: the OAuth clients Claude registers, the one-time
 * authorization codes, and the access and refresh tokens. Crate's and
 * Pantry's data is never stored here; tools reach it through those apps' own
 * repos and route tables.
 *
 * Codes and tokens are looked up by the SHA-256 of their value, so a leak of
 * this store yields nothing usable. Expiry is decided in src/oauth, not here:
 * repos store the time and return it.
 */

export interface OAuthClient {
  id: string;
  name: string | null;
  redirectUris: string[];
  createdAt: string;
}

/** Who a code or token speaks for, copied from the session that approved it. */
export interface Grant {
  clientId: string;
  userId: string;
  email: string;
  displayName: string | null;
  /** Space-separated, e.g. "crate pantry". */
  scope: string;
}

export interface AuthCode extends Grant {
  redirectUri: string;
  codeChallenge: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

export type TokenKind = "access" | "refresh";

export interface StoredToken extends Grant {
  kind: TokenKind;
  /** Epoch milliseconds. */
  expiresAt: number;
}

export interface NewToken {
  hash: string;
  kind: TokenKind;
  expiresAt: number;
}

export interface McpRepo extends Closable {
  createClient(input: { name: string | null; redirectUris: string[] }): Promise<OAuthClient>;
  getClient(id: string): Promise<OAuthClient | null>;

  saveCode(hash: string, code: AuthCode): Promise<void>;
  /** Reads and deletes in one step, so a code can be exchanged at most once. */
  takeCode(hash: string): Promise<AuthCode | null>;

  /** Stores an access/refresh pair for one grant. */
  saveTokens(grant: Grant, tokens: NewToken[]): Promise<void>;
  /** An access token, without consuming it. */
  getToken(hash: string, kind: TokenKind): Promise<StoredToken | null>;
  /** Reads and deletes a token in one step: refresh tokens rotate on use. */
  takeToken(hash: string, kind: TokenKind): Promise<StoredToken | null>;

  /** Self-hosted housekeeping. The cloud relies on Firestore TTL instead. */
  purgeExpired(now: number): Promise<number>;
}
