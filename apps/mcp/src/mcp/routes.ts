import { type AnyRoute, AppError, createRouteBuilder } from "@stack/service-kit";
import { z } from "zod";
import { MCP_PATH } from "../oauth/routes.js";
import type { TokenUser } from "../oauth/verifier.js";
import { SCOPE_IDS, type ScopeId } from "../scopes.js";
import { type AppBinding, type AppCaller, bindApp } from "./apps.js";
import { INVALID_REQUEST, type JsonRpcResponse, type ServerInfo, handleMcpBody } from "./protocol.js";
import type { ToolDef } from "./tool.js";

/**
 * What the /mcp route table runs on: the tools and, per scope, the app they
 * reach. Plays the part of a repo for service-kit; it is built once at boot.
 */
export interface McpGateway {
  tools: ToolDef[];
  apps: Record<ScopeId, AppBinding<any, any>>; // eslint-disable-line @typescript-eslint/no-explicit-any
  info: ServerInfo;
}

const route = createRouteBuilder<McpGateway>();

const notAllowed = async (): Promise<{ ok: false }> => {
  // No SSE stream: this server never sends anything unprompted.
  throw new AppError(405, "method not allowed", undefined, { allow: "POST" });
};

type McpOut = JsonRpcResponse | JsonRpcResponse[] | null;

function statusFor(out: McpOut): number {
  if (out === null) return 202;
  if (!Array.isArray(out) && "error" in out && out.error.code === INVALID_REQUEST) return 400;
  return 200;
}

/**
 * Served with the bearer verifier (src/oauth/verifier.ts), so ctx.user is a
 * TokenUser and carries the token's scopes.
 */
export function mcpRoutes(): AnyRoute<McpGateway>[] {
  return [
    route({
      method: "POST",
      path: MCP_PATH,
      input: { body: z.unknown() },
      status: statusFor,
      handler: async ({ repo: gateway, user, log }, { body }): Promise<McpOut> => {
        const caller = user as TokenUser;
        return handleMcpBody(body, {
          tools: gateway.tools,
          scopes: caller.scopes,
          info: gateway.info,
          context: () => ({
            user: caller,
            log,
            apps: Object.fromEntries(
              SCOPE_IDS.map((s) => [s, bindApp(gateway.apps[s], caller, log)]),
            ) as Record<ScopeId, AppCaller>,
          }),
        });
      },
    }),
    route({ method: "GET", path: MCP_PATH, public: true, handler: notAllowed }),
    route({ method: "DELETE", path: MCP_PATH, public: true, handler: notAllowed }),
  ];
}
