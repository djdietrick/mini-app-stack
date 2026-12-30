import { isAppError } from "@stack/service-kit";
import { zodToJsonSchema } from "zod-to-json-schema";
import type { ScopeId } from "../scopes.js";
import type { ToolContext, ToolDef } from "./tool.js";

/**
 * The MCP server itself, as a pure function of one HTTP request body.
 *
 * Streamable HTTP in its simplest legal form: stateless, no session id, no
 * server-initiated messages, and every request answered with one JSON body
 * rather than an SSE stream. That is all a tools-only server needs, and it
 * runs unchanged in a Cloud Function, which can't hold a stream open.
 *
 * Returns null for a body of only notifications or responses, which the
 * route answers with 202 and no content.
 */

export const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;

export interface ServerInfo {
  name: string;
  version: string;
  instructions?: string;
}

export interface McpEnv {
  tools: ToolDef[];
  /** Scopes the caller's token holds; tools outside them are invisible. */
  scopes: ScopeId[];
  context: () => ToolContext;
  info: ServerInfo;
}

type Id = string | number | null;

export type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: Id; result: unknown }
  | { jsonrpc: "2.0"; id: Id; error: { code: number; message: string; data?: unknown } };

export const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const ok = (id: Id, result: unknown): JsonRpcResponse => ({ jsonrpc: "2.0", id, result });
const fail = (id: Id, code: number, message: string): JsonRpcResponse => ({
  jsonrpc: "2.0",
  id,
  error: { code, message },
});

export async function handleMcpBody(
  body: unknown,
  env: McpEnv,
): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
  // Batches were dropped from the protocol in 2025-06-18, but answering one
  // costs nothing and keeps older clients working.
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => handleMessage(m, env)))).filter(
      (r): r is JsonRpcResponse => r !== null,
    );
    return out.length ? out : null;
  }
  return handleMessage(body, env);
}

async function handleMessage(msg: unknown, env: McpEnv): Promise<JsonRpcResponse | null> {
  if (!isObject(msg) || msg.jsonrpc !== "2.0") return fail(null, INVALID_REQUEST, "invalid request");

  const hasId = "id" in msg && (typeof msg.id === "string" || typeof msg.id === "number");
  // A response to something we never sent, or a notification: nothing to say.
  if (typeof msg.method !== "string") return null;
  if (!hasId) return null;

  const id = msg.id as string | number;
  const params = isObject(msg.params) ? msg.params : {};

  switch (msg.method) {
    case "initialize": {
      const asked = params.protocolVersion;
      const version = PROTOCOL_VERSIONS.find((v) => v === asked) ?? PROTOCOL_VERSIONS[0];
      return ok(id, {
        protocolVersion: version,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: env.info.name, version: env.info.version },
        ...(env.info.instructions ? { instructions: env.info.instructions } : {}),
      });
    }

    case "ping":
      return ok(id, {});

    case "tools/list":
      return ok(id, { tools: visible(env).map(describeTool) });

    case "tools/call": {
      const name = params.name;
      const tool = visible(env).find((t) => t.name === name);
      if (!tool) return fail(id, INVALID_PARAMS, `unknown tool: ${String(name)}`);
      return ok(id, await callTool(tool, params.arguments ?? {}, env));
    }

    default:
      return fail(id, METHOD_NOT_FOUND, `method not found: ${msg.method}`);
  }
}

const visible = (env: McpEnv) => env.tools.filter((t) => env.scopes.includes(t.scope));

const schemaCache = new WeakMap<ToolDef, object>();

function inputSchema(tool: ToolDef): object {
  let schema = schemaCache.get(tool);
  if (!schema) {
    const { $schema: _drop, ...rest } = zodToJsonSchema(tool.input, {
      target: "jsonSchema7",
      $refStrategy: "none",
    }) as Record<string, unknown>;
    schema = rest;
    schemaCache.set(tool, schema);
  }
  return schema;
}

function describeTool(tool: ToolDef) {
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: inputSchema(tool),
    ...(tool.annotations ? { annotations: { title: tool.title, ...tool.annotations } } : {}),
  };
}

function toolResult(value: unknown, isError = false) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return {
    content: [{ type: "text", text }],
    ...(isObject(value) ? { structuredContent: value } : {}),
    ...(isError ? { isError: true } : {}),
  };
}

/**
 * Tool failures come back as results with isError, not JSON-RPC errors, so
 * the model reads them and can correct itself (bad arguments, no household).
 */
async function callTool(tool: ToolDef, args: unknown, env: McpEnv) {
  const parsed = tool.input.safeParse(args);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`);
    return toolResult(`Invalid arguments. ${issues.join("; ")}`, true);
  }

  const ctx = env.context();
  try {
    return toolResult(await tool.run(ctx, parsed.data));
  } catch (err) {
    if (isAppError(err)) return toolResult(describeAppError(err), true);
    ctx.log.error(err);
    return toolResult("The app hit an internal error. Try again shortly.", true);
  }
}

function describeAppError(err: { status: number; code: string; details?: unknown }): string {
  if (err.code === "NO_HOUSEHOLD") {
    return "Pantry has no active household for this account yet. Open Pantry once to create or join one, then try again.";
  }
  if (err.status === 404) return "Not found. It may have been removed already.";
  const details = err.details === undefined ? "" : ` ${JSON.stringify(err.details)}`;
  return `The app refused this (${err.status} ${err.code}).${details}`;
}
