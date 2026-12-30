import type { Logger } from "@stack/service-kit";
import type { ZodTypeAny, z } from "zod";
import type { TokenUser } from "../oauth/verifier.js";
import type { ScopeId } from "../scopes.js";
import type { AppCaller } from "./apps.js";

export interface ToolContext {
  user: TokenUser;
  /** One caller per app, already bound to the user. */
  apps: Record<ScopeId, AppCaller>;
  log: Logger;
}

/** MCP tool annotations: hints for the client, not guarantees. */
export interface ToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface ToolDef<S extends ZodTypeAny = ZodTypeAny> {
  /** snake_case, prefixed with the app, e.g. crate_add_album. */
  name: string;
  title: string;
  /** Written for the model: what it does, when to use it, what comes back. */
  description: string;
  scope: ScopeId;
  input: S;
  annotations?: ToolAnnotations;
  run(ctx: ToolContext, input: z.infer<S>): Promise<unknown>;
}

/** Keeps each tool's `run` typed by its own schema. */
export const defineTool = <S extends ZodTypeAny>(tool: ToolDef<S>): ToolDef => tool as ToolDef;
