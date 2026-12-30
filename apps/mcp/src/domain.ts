import type { AppBinding } from "./mcp/apps.js";
import type { McpGateway } from "./mcp/routes.js";
import { crateTools } from "./mcp/tools/crate.js";
import { pantryTools } from "./mcp/tools/pantry.js";
import type { ScopeId } from "./scopes.js";

/**
 * Everything the two entrypoints need, transport-free. src/index.ts wires the
 * Postgres/apps/auth implementations self-hosted; functions/src/index.ts wires
 * Firestore/Firebase Auth in the cloud.
 */
export { oauthRoutes, type OAuthOptions } from "./oauth/routes.js";
export { bearerVerifier, type TokenUser } from "./oauth/verifier.js";
export { mcpRoutes, type McpGateway } from "./mcp/routes.js";
export type { AppBinding } from "./mcp/apps.js";
export { SCOPES, type ScopeId } from "./scopes.js";

export const TOOLS = [...crateTools, ...pantryTools];

export const SERVER_INFO = {
  name: "mini-app-stack",
  version: "1.0.0",
  instructions:
    "Tools for the user's own apps. Crate is their album listening queue; Pantry tracks what food and household items they have and their grocery list. Act on what the user asks: add albums they want to hear, and record pantry changes they describe. Pantry quantities are totals, not amounts to add.",
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function createGateway(apps: Record<ScopeId, AppBinding<any, any>>): McpGateway {
  return { tools: TOOLS, apps, info: SERVER_INFO };
}
