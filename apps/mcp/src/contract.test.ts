import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { Firestore } from "@google-cloud/firestore";
import express from "express";
import Fastify from "fastify";
import { crateRoutes } from "@stack/crate/domain";
import type { ItunesGateway, NormalizedAlbum } from "@stack/crate/domain/itunes";
import { createFirestoreCrateRepo } from "@stack/crate/repo/firestore";
import { createPostgresClient } from "@stack/db-clients";
import { pantryRoutes, resolvePantryScope } from "@stack/pantry/domain";
import { createFirestorePantryRepo } from "@stack/pantry/repo/firestore";
import { type SessionUser, runMigrations } from "@stack/service-kit";
import { toExpressApp } from "@stack/service-kit/express";
import { toFastifyPlugin } from "@stack/service-kit/fastify";
import { bearerVerifier, createGateway, mcpRoutes, oauthRoutes } from "./domain.js";
import { createFirestoreMcpRepo } from "./repo/firestore.js";
import { createPostgresMcpRepo } from "./repo/postgres.js";
import type { McpRepo } from "./repo/types.js";

/**
 * The connector end to end, as Claude drives it: discovery, registration,
 * consent, code exchange with PKCE, refresh rotation, then MCP calls that
 * reach Crate and Pantry through their real route tables.
 *
 * The connector's own store runs on each backend that is reachable:
 *   Firestore  FIRESTORE_EMULATOR_HOST     (CI sets this)
 *   Postgres   MCP_TEST_DATABASE_URL       as the `mcp` role
 * Crate and Pantry always run on the Firestore emulator here (they have their
 * own contract tests on both backends), so the tool checks need it too.
 */

const here = dirname(fileURLToPath(import.meta.url));
const PUBLIC_URL = "https://mcp.test";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const emulator = !!process.env.FIRESTORE_EMULATOR_HOST;

interface Backend {
  repo: McpRepo;
  stop(): Promise<void>;
}

const backends: Record<string, { skip: string | false; start: () => Promise<Backend> }> = {
  firestore: {
    skip: emulator ? false : "FIRESTORE_EMULATOR_HOST not set",
    async start() {
      const db = new Firestore({ projectId: "demo-mcp", ignoreUndefinedProperties: true });
      const repo = createFirestoreMcpRepo(db, `t${Date.now()}_${randomBytes(3).toString("hex")}_`);
      return { repo, stop: () => db.terminate() };
    },
  },
  postgres: {
    skip: process.env.MCP_TEST_DATABASE_URL ? false : "MCP_TEST_DATABASE_URL not set",
    async start() {
      const pg = createPostgresClient({ url: process.env.MCP_TEST_DATABASE_URL!, schema: "mcp" });
      await runMigrations(pg, join(here, "..", "migrations"));
      const repo = createPostgresMcpRepo(pg);
      return { repo, stop: () => repo.close() };
    },
  },
};

// ---------- fixtures ----------

const album = (id: string, title: string, artist: string, year: number): NormalizedAlbum => ({
  providerAlbumId: id,
  providerArtistId: `a-${artist}`,
  title,
  artist,
  year,
  artworkUrl: null,
  appleMusicUrl: `https://music.apple.com/album/${id}`,
  genre: "Rock",
});

const CATALOGUE = [
  album("101", "Blue (Deluxe Edition)", "Joni Mitchell", 1971),
  album("102", "Blue", "Joni Mitchell", 1971),
  album("201", "Blue", "Weezer", 1994),
];

/** Matches every word of the query against artist + title, like a crude iTunes. */
const fakeItunes: ItunesGateway = {
  async search(q) {
    const words = q.toLowerCase().split(/\s+/);
    return {
      artists: [],
      albums: CATALOGUE.filter((a) =>
        words.every((w) => `${a.artist} ${a.title}`.toLowerCase().includes(w)),
      ),
    };
  },
  async artistAlbums() {
    return { albums: [] } as never;
  },
};

// ---------- servers ----------

/** The consent routes know a person by this header; the real stack uses the session cookie. */
const cookieVerify = async (h: Record<string, string | string[] | undefined>): Promise<SessionUser | null> =>
  h["x-test-user"]
    ? { userId: String(h["x-test-user"]), email: `${h["x-test-user"]}@example.com`, displayName: "Test" }
    : null;

interface Server {
  base: string;
  stop(): Promise<void>;
}

function tables(repo: McpRepo, clock: { now: number }) {
  const db = new Firestore({ projectId: "demo-mcp", ignoreUndefinedProperties: true });
  const prefix = `t${Date.now()}_${randomBytes(3).toString("hex")}_`;
  const pantryRepo = createFirestorePantryRepo(db, { prefix: `${prefix}pantry_`, usersCollection: `${prefix}users` });
  const gateway = createGateway({
    crate: { routes: crateRoutes({ itunes: fakeItunes }), repo: createFirestoreCrateRepo(db, `${prefix}crate_`) },
    pantry: { routes: pantryRoutes(), repo: pantryRepo, resolveScope: resolvePantryScope },
  });
  const now = () => clock.now;
  return {
    oauth: oauthRoutes({ publicUrl: PUBLIC_URL, now }),
    oauthOpts: { repo, verify: cookieVerify },
    mcp: mcpRoutes(),
    mcpOpts: { repo: gateway, verify: bearerVerifier(repo, { publicUrl: PUBLIC_URL, now }) },
    pantryRepo,
    db,
  };
}

async function startFastify(t: ReturnType<typeof tables>): Promise<Server> {
  const app = Fastify();
  await app.register(toFastifyPlugin(t.oauth, t.oauthOpts));
  await app.register(toFastifyPlugin(t.mcp, t.mcpOpts));
  await app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.address() as { port: number };
  return { base: `http://127.0.0.1:${port}`, stop: () => app.close() };
}

async function startExpress(t: ReturnType<typeof tables>): Promise<Server> {
  // The same composition functions/src/index.ts uses: two apps, one function.
  const outer = express();
  outer.use(toExpressApp(t.oauth, t.oauthOpts));
  outer.use(toExpressApp(t.mcp, t.mcpOpts));
  const server = outer.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const { port } = server.address() as { port: number };
  return {
    base: `http://127.0.0.1:${port}`,
    stop: () => new Promise<void>((r) => server.close(() => r())),
  };
}

// ---------- client helpers ----------

interface Res {
  status: number;
  body: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  headers: Headers;
}

async function http(
  base: string,
  method: string,
  path: string,
  opts: { json?: unknown; form?: Record<string, string>; headers?: Record<string, string> } = {},
): Promise<Res> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(opts.json !== undefined ? { "content-type": "application/json" } : {}),
      ...(opts.form ? { "content-type": "application/x-www-form-urlencoded" } : {}),
      ...opts.headers,
    },
    body: opts.form ? new URLSearchParams(opts.form).toString() : opts.json !== undefined ? JSON.stringify(opts.json) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
}

const pkcePair = () => {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};

// ---------- the contract ----------

for (const [backendName, backend] of Object.entries(backends)) {
  for (const [adapterName, start] of [
    ["fastify", startFastify],
    ["express", startExpress],
  ] as const) {
    describe(`mcp on ${backendName} via ${adapterName}`, { skip: backend.skip }, () => {
      const clock = { now: Date.now() };
      const userId = `u${randomBytes(6).toString("hex")}`;
      const asUser = { "x-test-user": userId };
      let b: Backend;
      let t: ReturnType<typeof tables>;
      let server: Server;
      let base: string;
      let clientId: string;
      let tokens: { access_token: string; refresh_token: string; scope: string };

      before(async () => {
        b = await backend.start();
        t = tables(b.repo, clock);
        server = await start(t);
        base = server.base;
      });

      after(async () => {
        await server?.stop();
        await t?.db.terminate();
        await b?.stop();
      });

      const authorize = (challenge: string, extra: Record<string, string> = {}) => ({
        response_type: "code",
        client_id: clientId,
        redirect_uri: REDIRECT,
        code_challenge: challenge,
        code_challenge_method: "S256",
        state: "st-1",
        ...extra,
      });

      async function getCode(extra: Record<string, string> = {}) {
        const { verifier, challenge } = pkcePair();
        const res = await http(base, "POST", "/api/oauth/approve", {
          headers: asUser,
          json: { ...authorize(challenge, extra), decision: "allow" },
        });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        const url = new URL(res.body.redirectTo);
        return { code: url.searchParams.get("code")!, verifier, url };
      }

      const exchange = (code: string, verifier: string) =>
        http(base, "POST", "/api/oauth/token", {
          form: { grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT },
        });

      let rpcId = 0;
      const rpc = (token: string, method: string, params?: unknown) =>
        http(base, "POST", "/mcp", {
          headers: { authorization: `Bearer ${token}` },
          json: { jsonrpc: "2.0", id: ++rpcId, method, ...(params ? { params } : {}) },
        });
      const tool = async (name: string, args: unknown) => {
        const res = await rpc(tokens.access_token, "tools/call", { name, arguments: args });
        assert.equal(res.status, 200);
        assert.ok(res.body.result, JSON.stringify(res.body));
        return res.body.result as { isError?: boolean; structuredContent: any; content: { text: string }[] }; // eslint-disable-line @typescript-eslint/no-explicit-any
      };

      // --- discovery ---

      it("publishes resource and authorization server metadata", async () => {
        const pr = await http(base, "GET", "/.well-known/oauth-protected-resource");
        assert.equal(pr.body.resource, `${PUBLIC_URL}/mcp`);
        assert.deepEqual(pr.body.authorization_servers, [PUBLIC_URL]);
        const as = await http(base, "GET", "/.well-known/oauth-authorization-server");
        assert.equal(as.body.issuer, PUBLIC_URL);
        assert.equal(as.body.token_endpoint, `${PUBLIC_URL}/api/oauth/token`);
        assert.deepEqual(as.body.code_challenge_methods_supported, ["S256"]);
      });

      it("answers an unauthenticated /mcp with a 401 that points at the metadata", async () => {
        const res = await http(base, "POST", "/mcp", { json: { jsonrpc: "2.0", id: 1, method: "ping" } });
        assert.equal(res.status, 401);
        assert.equal(
          res.headers.get("www-authenticate"),
          `Bearer resource_metadata="${PUBLIC_URL}/.well-known/oauth-protected-resource"`,
        );
        const bad = await http(base, "POST", "/mcp", {
          headers: { authorization: "Bearer nope" },
          json: { jsonrpc: "2.0", id: 1, method: "ping" },
        });
        assert.equal(bad.status, 401);
        assert.match(bad.headers.get("www-authenticate")!, /error="invalid_token"/);
      });

      // --- registration ---

      it("registers only clients that redirect to Claude", async () => {
        const evil = await http(base, "POST", "/api/oauth/register", {
          json: { client_name: "x", redirect_uris: ["https://evil.example/cb"] },
        });
        assert.equal(evil.status, 400);
        assert.deepEqual(evil.body, { error: "invalid_redirect_uri" });

        const res = await http(base, "POST", "/api/oauth/register", {
          json: { client_name: "Claude", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" },
        });
        assert.equal(res.status, 201);
        assert.equal(res.body.token_endpoint_auth_method, "none");
        assert.equal(res.headers.get("cache-control"), "no-store");
        clientId = res.body.client_id;
      });

      // --- consent ---

      it("shows the consent request only to a signed-in person", async () => {
        const q = new URLSearchParams(authorize(pkcePair().challenge)).toString();
        assert.equal((await http(base, "GET", `/api/oauth/request?${q}`)).status, 401);
        const res = await http(base, "GET", `/api/oauth/request?${q}`, { headers: asUser });
        assert.equal(res.status, 200);
        assert.equal(res.body.clientName, "Claude");
        assert.equal(res.body.redirectHost, "claude.ai");
        assert.deepEqual(res.body.scopes.map((s: { id: string }) => s.id), ["crate", "pantry"]);
      });

      it("refuses a redirect the client did not register", async () => {
        const res = await http(base, "POST", "/api/oauth/approve", {
          headers: asUser,
          json: { ...authorize(pkcePair().challenge, { redirect_uri: "https://claude.com/api/mcp/auth_callback" }), decision: "allow" },
        });
        assert.equal(res.status, 400);
        assert.deepEqual(res.body, { error: "invalid_redirect_uri" });
      });

      it("sends a denial back as access_denied", async () => {
        const res = await http(base, "POST", "/api/oauth/approve", {
          headers: asUser,
          json: { ...authorize(pkcePair().challenge), decision: "deny" },
        });
        const url = new URL(res.body.redirectTo);
        assert.equal(url.searchParams.get("error"), "access_denied");
        assert.equal(url.searchParams.get("state"), "st-1");
        assert.equal(url.searchParams.get("code"), null);
      });

      // --- token endpoint ---

      it("gives a code one attempt, checked against its PKCE verifier", async () => {
        const { code, url } = await getCode();
        assert.equal(url.origin + url.pathname, REDIRECT);
        assert.equal(url.searchParams.get("state"), "st-1");
        assert.equal(url.searchParams.get("iss"), PUBLIC_URL);
        const wrong = await exchange(code, pkcePair().verifier);
        assert.equal(wrong.status, 400);
        assert.deepEqual(wrong.body, { error: "invalid_grant" });
      });

      it("exchanges a code once for an access and refresh token", async () => {
        const { code, verifier } = await getCode();
        const res = await exchange(code, verifier);
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(res.body.token_type, "Bearer");
        assert.equal(res.body.expires_in, 3600);
        assert.equal(res.body.scope, "crate pantry");
        assert.equal(res.headers.get("cache-control"), "no-store");
        tokens = res.body;
        assert.equal((await exchange(code, verifier)).status, 400);
      });

      it("refuses an expired code", async () => {
        const { code, verifier } = await getCode();
        clock.now += 6 * 60 * 1000;
        try {
          assert.deepEqual((await exchange(code, verifier)).body, { error: "invalid_grant" });
        } finally {
          clock.now -= 6 * 60 * 1000;
        }
      });

      // --- MCP ---

      it("initializes and lists the tools the token's scopes allow", async () => {
        const init = await rpc(tokens.access_token, "initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "0" },
        });
        assert.equal(init.status, 200);
        assert.equal(init.body.result.protocolVersion, "2025-06-18");
        assert.ok(init.body.result.capabilities.tools);

        const note = await http(base, "POST", "/mcp", {
          headers: { authorization: `Bearer ${tokens.access_token}` },
          json: { jsonrpc: "2.0", method: "notifications/initialized" },
        });
        assert.equal(note.status, 202);

        const list = await rpc(tokens.access_token, "tools/list");
        const names = list.body.result.tools.map((x: { name: string }) => x.name);
        assert.equal(names.length, 10);
        assert.ok(names.includes("crate_add_album") && names.includes("pantry_update_items"));
        const add = list.body.result.tools.find((x: { name: string }) => x.name === "crate_add_album");
        assert.equal(add.inputSchema.type, "object");
        assert.deepEqual(add.inputSchema.required, ["artist", "title"]);

        const unknown = await rpc(tokens.access_token, "resources/list");
        assert.equal(unknown.body.error.code, -32601);
      });

      it("adds an album to Crate once, picking the plain edition", { skip: !emulator }, async () => {
        const first = await tool("crate_add_album", { artist: "joni mitchell", title: "Blue" });
        assert.equal(first.isError, undefined, first.content[0].text);
        assert.equal(first.structuredContent.added, true);
        assert.equal(first.structuredContent.album.providerAlbumId, "102");

        const again = await tool("crate_add_album", { artist: "Joni Mitchell", title: "Blue" });
        assert.equal(again.structuredContent.alreadyInCrate, true);

        const none = await tool("crate_add_album", { artist: "Nobody", title: "Blue" });
        assert.equal(none.structuredContent.added, false);
        assert.equal(none.structuredContent.reason, "no_match");
        assert.ok(none.structuredContent.candidates.length > 0);
      });

      it("lists, rates and removes Crate albums", { skip: !emulator }, async () => {
        const list = await tool("crate_list_queue", {});
        assert.equal(list.structuredContent.total, 1);
        const { queueId } = list.structuredContent.albums[0];

        await tool("crate_update_album", { queueId, status: "listened", rating: 5 });
        const listened = await tool("crate_list_queue", { status: "listened" });
        assert.equal(listened.structuredContent.albums[0].rating, 5);

        const bad = await tool("crate_update_album", { queueId });
        assert.equal(bad.isError, true);

        await tool("crate_remove_album", { queueId });
        const gone = await tool("crate_update_album", { queueId: randomUUID(), status: "queued" });
        assert.equal(gone.isError, true);
        assert.equal((await tool("crate_list_queue", { status: "listened" })).structuredContent.total, 0);
      });

      it("explains a missing Pantry household instead of failing", { skip: !emulator }, async () => {
        const res = await tool("pantry_list_items", {});
        assert.equal(res.isError, true);
        assert.match(res.content[0].text, /no active household/);
      });

      it("updates Pantry by name, creating what is new", { skip: !emulator }, async () => {
        await t.pantryRepo.createHousehold(userId, "Home");

        const created = await tool("pantry_update_items", {
          changes: [{ name: "Eggs", quantity: 12 }, { name: "Milk", status: "low" }],
        });
        assert.deepEqual(
          created.structuredContent.results.map((r: { action: string }) => r.action),
          ["created", "created"],
        );

        const out = await tool("pantry_update_items", { changes: [{ name: "egg", quantity: 0 }] });
        assert.equal(out.structuredContent.results[0].action, "updated");
        assert.equal(out.structuredContent.results[0].item.status, "out");

        const strict = await tool("pantry_update_items", {
          changes: [{ name: "Saffron", quantity: 1 }],
          createMissing: false,
        });
        assert.equal(strict.structuredContent.results[0].action, "not_found");

        const outs = await tool("pantry_list_items", { status: "out" });
        assert.deepEqual(outs.structuredContent.items.map((i: { name: string }) => i.name), ["Eggs"]);
      });

      it("builds a grocery list, linking known items", { skip: !emulator }, async () => {
        assert.equal((await tool("pantry_get_grocery_list", {})).structuredContent.list, null);
        const res = await tool("pantry_add_to_grocery_list", {
          items: [{ name: "eggs" }, { name: "Paper towels", quantity: 2 }],
        });
        assert.equal(res.structuredContent.startedNewList, true);
        assert.deepEqual(
          res.structuredContent.added.map((a: { linkedToPantryItem: boolean }) => a.linkedToPantryItem),
          [true, false],
        );
        await tool("pantry_add_to_grocery_list", { items: [{ name: "Milk" }] });
        const list = await tool("pantry_get_grocery_list", {});
        assert.equal(list.structuredContent.list.items.length, 3);

        const removed = await tool("pantry_remove_items", { names: ["eggs", "caviar"] });
        assert.deepEqual(
          removed.structuredContent.results.map((r: { action: string }) => r.action),
          ["removed", "not_found"],
        );
      });

      // --- refresh ---

      it("rotates refresh tokens and lets a refresh narrow the scope", async () => {
        const old = tokens;
        const res = await http(base, "POST", "/api/oauth/token", {
          form: { grant_type: "refresh_token", refresh_token: old.refresh_token, client_id: clientId, scope: "crate" },
        });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(res.body.scope, "crate");
        assert.notEqual(res.body.refresh_token, old.refresh_token);

        const reuse = await http(base, "POST", "/api/oauth/token", {
          form: { grant_type: "refresh_token", refresh_token: old.refresh_token, client_id: clientId },
        });
        assert.deepEqual(reuse.body, { error: "invalid_grant" });

        const list = await rpc(res.body.access_token, "tools/list");
        const names: string[] = list.body.result.tools.map((x: { name: string }) => x.name);
        assert.ok(names.length > 0 && names.every((n) => n.startsWith("crate_")));
        const blocked = await rpc(res.body.access_token, "tools/call", { name: "pantry_list_items", arguments: {} });
        assert.equal(blocked.body.error.code, -32602);
      });

      it("stops accepting an access token once it expires", async () => {
        clock.now += 61 * 60 * 1000;
        const res = await rpc(tokens.access_token, "ping");
        assert.equal(res.status, 401);
        assert.match(res.headers.get("www-authenticate")!, /invalid_token/);
      });
    });
  }
}
