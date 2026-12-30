import { AppError, type SessionUser } from "@stack/service-kit";
import type { McpRepo } from "../repo/types.js";
import { type ScopeId, parseScope } from "../scopes.js";
import { hashSecret } from "./crypto.js";
import { RESOURCE_METADATA_PATH } from "./routes.js";

/** The caller of /mcp: the user a token speaks for, plus what it may touch. */
export interface TokenUser extends SessionUser {
  scopes: ScopeId[];
  clientId: string;
}

type Headers = Record<string, string | string[] | undefined>;

/**
 * Bearer-token verifier for /mcp, in the adapters' `verify` shape.
 *
 * It throws its own 401 rather than returning null, because Claude only starts
 * sign-in on a 401 whose WWW-Authenticate points at the protected resource
 * metadata (RFC 9728). The adapters' plain 401 carries no header.
 */
export function bearerVerifier(
  repo: McpRepo,
  opts: { publicUrl: string; now?: () => number },
): (headers: Headers) => Promise<TokenUser> {
  const base = opts.publicUrl.replace(/\/+$/, "");
  const now = opts.now ?? Date.now;
  const metadata = `${base}${RESOURCE_METADATA_PATH}`;

  const challenge = (error?: "invalid_token") =>
    new AppError(401, error ?? "not signed in", undefined, {
      "www-authenticate": error
        ? `Bearer resource_metadata="${metadata}", error="${error}"`
        : `Bearer resource_metadata="${metadata}"`,
    });

  return async (headers) => {
    const raw = headers["authorization"];
    const value = Array.isArray(raw) ? raw[0] : raw;
    const match = value?.match(/^Bearer\s+(\S+)\s*$/i);
    if (!match) throw challenge();

    const token = await repo.getToken(hashSecret(match[1]), "access");
    if (!token || token.expiresAt <= now()) throw challenge("invalid_token");

    return {
      userId: token.userId,
      email: token.email,
      displayName: token.displayName,
      scopes: parseScope(token.scope),
      clientId: token.clientId,
    };
  };
}
