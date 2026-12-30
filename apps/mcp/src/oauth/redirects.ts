/**
 * Where an authorization code may be sent.
 *
 * Anyone can register a client (that is what dynamic client registration is
 * for), so the redirect URI is the real gate: a code only ever goes back to
 * Claude. Without this, a stranger could register a client pointing at their
 * own site and send David a sign-in link that hands them his Pantry.
 *
 * Claude's hosted apps (web, desktop, mobile, Cowork) use one fixed callback.
 * Claude Code uses a loopback redirect on a port that changes every session
 * (RFC 8252), so loopback URIs match with the port ignored. Anything else has
 * to be listed in MCP_EXTRA_REDIRECT_URIS.
 */
export const CLAUDE_REDIRECT_URIS = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
];

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function parse(uri: string): URL | null {
  try {
    return new URL(uri);
  } catch {
    return null;
  }
}

function isLoopback(url: URL): boolean {
  return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
}

/** May a client register this redirect URI at all? */
export function isAllowedRedirect(uri: string, extra: readonly string[] = []): boolean {
  if (CLAUDE_REDIRECT_URIS.includes(uri) || extra.includes(uri)) return true;
  const url = parse(uri);
  return !!url && isLoopback(url) && !url.username && !url.password && !url.hash;
}

/** Does a requested redirect URI match one the client registered? */
export function redirectMatches(registered: readonly string[], requested: string): boolean {
  if (registered.includes(requested)) return true;
  const want = parse(requested);
  if (!want || !isLoopback(want)) return false;
  return registered.some((r) => {
    const have = parse(r);
    return (
      !!have &&
      isLoopback(have) &&
      have.hostname === want.hostname &&
      have.pathname === want.pathname &&
      have.search === want.search
    );
  });
}
