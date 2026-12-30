import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import fastifyHttpProxy from "@fastify/http-proxy";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AuthClient } from "@stack/auth-client";
import { stackVerifier } from "@stack/auth-client/verifier";
import { crateRoutes } from "@stack/crate/domain";
import { createItunesGateway } from "@stack/crate/domain/itunes";
import { createPostgresCrateRepo } from "@stack/crate/repo/postgres";
import { createPostgresClient, createRedisClient } from "@stack/db-clients";
import { pantryRoutes, resolvePantryScope } from "@stack/pantry/domain";
import { createPostgresPantryRepo } from "@stack/pantry/repo/postgres";
import { redisCache, runMigrations } from "@stack/service-kit";
import { toFastifyPlugin } from "@stack/service-kit/fastify";
import { config } from "./config.js";
import { bearerVerifier, createGateway, mcpRoutes, oauthRoutes } from "./domain.js";
import { createPostgresMcpRepo } from "./repo/postgres.js";

/**
 * Self-hosted entrypoint: the Claude connector for the stack. Serves
 *
 *   /mcp                      the MCP endpoint (bearer tokens)
 *   /.well-known/*, /api/oauth/*   OAuth discovery, registration, token, consent
 *   /oauth/authorize          the consent page (web/), signed in like any app
 *   /auth/*                   proxied to apps/auth, for the consent page's sign-in
 *
 * Crate's and Pantry's route tables run in-process against their own
 * Postgres schemas. This service does not run their migrations: they own them.
 */
const here = dirname(fileURLToPath(import.meta.url));

const pg = createPostgresClient({ url: config.databaseUrl, schema: "mcp" });
const cratePg = createPostgresClient({ url: config.crateDatabaseUrl, schema: "crate", max: 4 });
const pantryPg = createPostgresClient({ url: config.pantryDatabaseUrl, schema: "pantry", max: 4 });
// Crate's prefix on purpose: iTunes lookups are shared with the Crate app's cache.
const redis = createRedisClient({ url: config.redisUrl, keyPrefix: "crate:" });

await runMigrations(pg, join(here, "..", "migrations"));

const repo = createPostgresMcpRepo(pg);
const crateRepo = createPostgresCrateRepo(cratePg);
const pantryRepo = createPostgresPantryRepo(pantryPg);

const gateway = createGateway({
  crate: { routes: crateRoutes({ itunes: createItunesGateway(redisCache(redis)) }), repo: crateRepo },
  pantry: { routes: pantryRoutes(), repo: pantryRepo, resolveScope: resolvePantryScope },
});

const auth = new AuthClient({
  authUrl: config.authUrl,
  cookieName: config.authCookieName,
  verifySecret: config.authVerifySecret,
});

const app = Fastify({ logger: true });

// Two tables, two kinds of caller: the consent routes know the person by their
// session cookie, /mcp knows Claude by its bearer token. Separate plugins, so
// neither credential is accepted where the other belongs.
await app.register(
  toFastifyPlugin(
    oauthRoutes({ publicUrl: config.publicUrl, extraRedirectUris: config.extraRedirectUris }),
    { repo, verify: stackVerifier(auth).verify, logger: app.log },
  ),
);
await app.register(
  toFastifyPlugin(mcpRoutes(), {
    repo: gateway,
    verify: bearerVerifier(repo, { publicUrl: config.publicUrl }),
    logger: app.log,
  }),
);

await app.register(fastifyHttpProxy, {
  upstream: config.authUrl,
  prefix: "/auth",
  rewritePrefix: "",
});

app.get("/health", async () => ({ ok: true }));

const webDist = join(here, "..", "web", "dist");
await app.register(fastifyStatic, { root: webDist });
const NOT_SPA = ["/api", "/auth", "/mcp", "/.well-known"];
app.setNotFoundHandler((req, reply) => {
  if (req.method !== "GET" || NOT_SPA.some((p) => req.url.startsWith(p))) {
    return reply.code(404).send({ error: "not found" });
  }
  return reply.sendFile("index.html");
});

// Expired codes and tokens are refused on read; this only keeps the tables small.
const purge = () =>
  repo.purgeExpired(Date.now()).catch((err) => app.log.error(err, "token purge failed"));
await purge();
const purgeTimer = setInterval(purge, 60 * 60 * 1000);

const shutdown = async () => {
  clearInterval(purgeTimer);
  await app.close();
  await Promise.all([repo.close(), crateRepo.close(), pantryRepo.close()]);
  redis.disconnect();
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await app.listen({ port: config.port, host: "0.0.0.0" });
