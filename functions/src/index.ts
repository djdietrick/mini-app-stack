import express from "express";
import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { setGlobalOptions } from "firebase-functions/v2";
import { onRequest } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { firebaseVerifier } from "@stack/auth-client/firebase";
import { firestoreCache, firestoreLease } from "@stack/service-kit";
import { toExpressApp } from "@stack/service-kit/express";
import { crateRoutes } from "@stack/crate/domain";
import { crumbRoutes } from "@stack/crumb/domain";
import { dispatchReminders } from "@stack/crumb/domain/reminders";
import { createFirestoreCrumbRepo } from "@stack/crumb/repo/firestore";
import { createWebPush, generateVapidKeys, vapidSubject } from "@stack/crumb/webpush";
import { createItunesGateway } from "@stack/crate/domain/itunes";
import { createFirestoreCrateRepo } from "@stack/crate/repo/firestore";
import { fretworkRoutes } from "@stack/fretwork/domain";
import { cryptoRng } from "@stack/highroller/crypto-rng";
import { highrollerRoutes, resolveHighrollerScope } from "@stack/highroller/domain";
import { createFirestoreHighrollerRepo } from "@stack/highroller/repo/firestore";
import { createFirestoreFretworkRepo } from "@stack/fretwork/repo/firestore";
import { bearerVerifier, createGateway, mcpRoutes, oauthRoutes } from "@stack/mcp/domain";
import { createFirestoreMcpRepo } from "@stack/mcp/repo/firestore";
import { pantryRoutes, resolvePantryScope } from "@stack/pantry/domain";
import { createFirestorePantryRepo } from "@stack/pantry/repo/firestore";
import { ytdigestRoutes } from "@stack/ytdigest/domain";
import { pollChannels } from "@stack/ytdigest/domain/poll";
import { createYouTubeClient, type YouTubeGateway } from "@stack/ytdigest/domain/youtube";
import { createFirestoreYtdigestRepo } from "@stack/ytdigest/repo/firestore";
import { createAuthApi } from "./auth.js";

/**
 * Cloud entrypoint. Mirrors apps/crate/src/index.ts: same route table, same
 * domain code, different implementations wired underneath — Firestore instead
 * of Postgres, Firebase Auth instead of apps/auth, Firestore-with-TTL instead
 * of Redis.
 *
 * One function per app rather than one per route: routes in an app share a
 * trust level so per-route IAM buys nothing, and a single function keeps one
 * warm instance serving the whole API instead of cold-starting each endpoint.
 */
initializeApp();

setGlobalOptions({
  region: process.env.FUNCTIONS_REGION ?? "us-central1",
  // Small and cheap; these are personal-scale apps. maxInstances caps the
  // damage a runaway loop can do to the bill.
  memory: "256MiB",
  maxInstances: 10,
  concurrency: 40,
});

// Must be `__session`: Firebase Hosting strips every other cookie from requests
// it rewrites to a function, so any other name reaches authApi and the app
// APIs as "not signed in". The Hosting emulator does not strip cookies, so
// this cannot be caught locally. Not configurable for the same reason.
const COOKIE_NAME = "__session";
const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000; // Firebase's maximum.

/**
 * Per-function runtime identities, read at deploy time from the values
 * Terraform emits as `function_service_accounts`.
 *
 * Without these, functions run as the default compute service account, which
 * carries project Editor — so a bug in crate's API would have Firebase Auth
 * admin rights it has no use for. Undefined when unset, which is what the
 * emulator wants.
 */
const crateServiceAccount = process.env.CRATE_FUNCTION_SA || undefined;
const pantryServiceAccount = process.env.PANTRY_FUNCTION_SA || undefined;
const ytdigestServiceAccount = process.env.YTDIGEST_FUNCTION_SA || undefined;
const fretworkServiceAccount = process.env.FRETWORK_FUNCTION_SA || undefined;
const crumbServiceAccount = process.env.CRUMB_FUNCTION_SA || undefined;
const highrollerServiceAccount = process.env.HIGHROLLER_FUNCTION_SA || undefined;
const mcpServiceAccount = process.env.MCP_FUNCTION_SA || undefined;
const authServiceAccount = process.env.AUTH_FUNCTION_SA || undefined;

// Module scope on purpose: these are reused across warm invocations.
const db = getFirestore();
const verifier = firebaseVerifier({ auth: getAuth(), cookieName: COOKIE_NAME });

/**
 * Firebase Hosting forwards the ORIGINAL path to the rewritten function — a
 * request to /api/search arrives here as /api/search, not /search. So each
 * function mounts its route table under the same prefix Hosting rewrites,
 * exactly as the Fastify side does with `{ prefix: "/api" }`.
 */
function mount(prefix: string, handler: express.Express): express.Express {
  const outer = express();
  outer.disable("x-powered-by");
  outer.use(prefix, handler);
  return outer;
}

export const authApi = onRequest(
  { serviceAccount: authServiceAccount },
  mount(
    "/auth",
    createAuthApi({
      cookieName: COOKIE_NAME,
      // Hosting is always HTTPS, so unlike the local stack this is never false.
      cookieSecure: true,
      cookieDomain: process.env.AUTH_COOKIE_DOMAIN || undefined,
      sessionTtlMs: SESSION_TTL_MS,
    }),
  ),
);

export const crateApi = onRequest(
  { serviceAccount: crateServiceAccount },
  mount(
    "/api",
    toExpressApp(crateRoutes({ itunes: createItunesGateway(firestoreCache(db)) }), {
      repo: createFirestoreCrateRepo(db),
      verify: verifier.verify,
    }),
  ),
);

export const pantryApi = onRequest(
  { serviceAccount: pantryServiceAccount },
  mount(
    "/api",
    toExpressApp(pantryRoutes(), {
      repo: createFirestorePantryRepo(db),
      verify: verifier.verify,
      // Resolves the caller's active household, as the Fastify side does.
      resolveScope: resolvePantryScope,
    }),
  ),
);

// Grading runs in the browser; this only stores exercises and results.
export const fretworkApi = onRequest(
  { serviceAccount: fretworkServiceAccount },
  mount(
    "/api",
    toExpressApp(fretworkRoutes(), {
      repo: createFirestoreFretworkRepo(db),
      verify: verifier.verify,
    }),
  ),
);

// ---------- ytdigest ----------

/**
 * Secret Manager secrets, created by Terraform (modules/environment) and given
 * values out of band. Bound per function below, so only the functions that
 * list a secret can read it.
 */
const YOUTUBE_API_KEY = defineSecret("YOUTUBE_API_KEY");

/**
 * Secret values exist only while a function is handling a call, not at
 * module load (which is also when the CLI inspects this file during deploy).
 * So the YouTube client is built on first use.
 */
let youtubeClient: YouTubeGateway | undefined;
const youtubeNow = () => (youtubeClient ??= createYouTubeClient(YOUTUBE_API_KEY.value()));
const youtube: YouTubeGateway = {
  resolveChannel: (q) => youtubeNow().resolveChannel(q),
  searchChannels: (q) => youtubeNow().searchChannels(q),
  listNewUploads: (...a) => youtubeNow().listNewUploads(...a),
  batchGetVideoStats: (ids) => youtubeNow().batchGetVideoStats(ids),
};

const ytdigestRepo = createFirestoreYtdigestRepo(db);

export const ytdigestApi = onRequest(
  // Searching and subscribing call YouTube.
  { serviceAccount: ytdigestServiceAccount, secrets: [YOUTUBE_API_KEY] },
  mount(
    "/api",
    toExpressApp(ytdigestRoutes({ youtube }), {
      repo: ytdigestRepo,
      verify: verifier.verify,
    }),
  ),
);

/**
 * The self-hosted poll timer, as a Cloud Scheduler job. The Firestore lease
 * still matters: Scheduler delivers at least once, so a retried trigger must
 * not start a second poll over the first.
 */
export const ytdigestPoll = onSchedule(
  {
    schedule: "every 60 minutes",
    serviceAccount: ytdigestServiceAccount,
    secrets: [YOUTUBE_API_KEY],
    timeoutSeconds: 540,
  },
  async () => {
    await pollChannels({ repo: ytdigestRepo, youtube, lease: firestoreLease(db) });
  },
);

// ---------- crumb ----------

const crumbRepo = createFirestoreCrumbRepo(db);

/**
 * Web Push. The VAPID key pair is made on first use and kept in Firestore
 * (crumb_config/vapid), so there is no secret to provision. The subject
 * defaults to the MAIL_FROM address; push services want a way to reach the
 * sender. Read at call time, like every other env value here.
 */
const crumbPush = createWebPush({
  keys: () => crumbRepo.vapidKeys(generateVapidKeys),
  subject: () => vapidSubject(process.env.CRUMB_VAPID_SUBJECT, process.env.MAIL_FROM),
});

export const crumbApi = onRequest(
  { serviceAccount: crumbServiceAccount },
  mount(
    "/api",
    toExpressApp(crumbRoutes({ push: crumbPush }), {
      repo: crumbRepo,
      verify: verifier.verify,
    }),
  ),
);

/**
 * The self-hosted one-minute dispatch timer, as a Cloud Scheduler job. No
 * lease: the repo claims due reminders in a transaction, so a retried or
 * overlapping trigger never sends one twice.
 */
export const crumbReminders = onSchedule(
  {
    schedule: "every 1 minutes",
    serviceAccount: crumbServiceAccount,
    timeoutSeconds: 120,
    // One run at a time is plenty, and keeps a backlog from fanning out.
    maxInstances: 1,
  },
  async () => {
    await dispatchReminders({ repo: crumbRepo, push: crumbPush });
  },
);

// ---------- highroller ----------

/**
 * Every outcome is decided here, never in the browser: cryptoRng deals,
 * spins and shuffles, injected the same way src/index.ts does self-hosted.
 * No schedule and no secrets: quests are picked deterministically and the
 * feed and settled hands expire by TTL policy.
 */
export const highrollerApi = onRequest(
  { serviceAccount: highrollerServiceAccount },
  mount(
    "/api",
    toExpressApp(highrollerRoutes({ rng: cryptoRng }), {
      repo: createFirestoreHighrollerRepo(db),
      verify: verifier.verify,
      resolveScope: resolveHighrollerScope,
    }),
  ),
);

/**
 * The Claude connector (apps/mcp): OAuth for Claude plus the MCP endpoint,
 * whose tools run Crate's and Pantry's route tables in-process against their
 * Firestore collections. Two route tables in one function, with different
 * verifiers: the consent routes take the session cookie like any app, /mcp
 * takes only a bearer token. Mounted at the root, because Hosting rewrites
 * /mcp, /.well-known/** and /api/** here with their paths intact.
 *
 * MCP_PUBLIC_URL is the connector's Hosting origin, which is the OAuth issuer
 * and must match the URL entered in Claude exactly. It comes from
 * functions/.env.<project id>, a public value, so it is set per project there.
 */
const mcpPublicUrl = process.env.MCP_PUBLIC_URL || "http://localhost:5000";
const mcpRepo = createFirestoreMcpRepo(db);

export const mcpApi = onRequest(
  { serviceAccount: mcpServiceAccount },
  (() => {
    const app = express();
    app.disable("x-powered-by");
    app.use(
      toExpressApp(oauthRoutes({ publicUrl: mcpPublicUrl }), {
        repo: mcpRepo,
        verify: verifier.verify,
      }),
    );
    app.use(
      toExpressApp(mcpRoutes(), {
        repo: createGateway({
          crate: {
            routes: crateRoutes({ itunes: createItunesGateway(firestoreCache(db)) }),
            repo: createFirestoreCrateRepo(db),
          },
          pantry: {
            routes: pantryRoutes(),
            repo: createFirestorePantryRepo(db),
            resolveScope: resolvePantryScope,
          },
        }),
        verify: bearerVerifier(mcpRepo, { publicUrl: mcpPublicUrl }),
      }),
    );
    return app;
  })(),
);
