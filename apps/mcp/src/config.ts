function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required env var: ${name}`);
  return value;
}

const list = (value: string | undefined) =>
  (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

export const config = {
  port: Number(process.env.MCP_PORT ?? 3107),
  /**
   * The origin Claude reaches this server at, e.g. https://mcp.example.com.
   * It is the OAuth issuer and the resource id, so it must be exactly what is
   * entered in Claude's connector settings (plus /mcp), and it must be public:
   * Claude connects from Anthropic's servers, not from the browser.
   */
  publicUrl: required("MCP_PUBLIC_URL"),
  /** The connector's own schema (OAuth clients, codes, tokens), as the `mcp` role. */
  databaseUrl: required("DATABASE_URL"),
  /**
   * Crate's and Pantry's databases, as *their* roles. The connector runs their
   * route tables in-process, so it needs exactly the access those apps have,
   * and no app role can read another's schema.
   */
  crateDatabaseUrl: required("CRATE_DATABASE_URL"),
  pantryDatabaseUrl: required("PANTRY_DATABASE_URL"),
  redisUrl: required("REDIS_URL"),
  authUrl: required("AUTH_URL"),
  authVerifySecret: required("AUTH_VERIFY_SECRET"),
  authCookieName: process.env.AUTH_COOKIE_NAME ?? "stack_session",
  extraRedirectUris: list(process.env.MCP_EXTRA_REDIRECT_URIS),
};
