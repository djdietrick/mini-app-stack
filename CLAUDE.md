# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Repo purpose

Monorepo (pnpm workspaces) of small microservices and the shared data infrastructure that backs them. Apps live under `apps/`, shared TS code under `packages/`. The data layer (Postgres + Redis) is defined in `infra/` and orchestrated by the root `docker-compose.yml`.

**There are two deployment targets and both are permanent**: the self-hosted Docker stack, and Firebase/GCP. The same domain code and route tables serve both — see "Dual deployment targets" below. When changing anything data- or transport-related, assume you must satisfy both.

## Common commands

Run from the repo root.

```bash
# Infrastructure (Postgres + Redis)
pnpm infra:up       # start data services in the background
pnpm infra:down     # stop services, keep volumes
pnpm infra:logs     # tail logs from all services
pnpm infra:reset    # DESTROY all data volumes (re-runs init scripts on next up)

# Typecheck a single workspace package
pnpm --filter @stack/db-clients typecheck

# Whole workspace
pnpm typecheck
pnpm build:web
pnpm test

# Run tests with a Firestore emulator, so the Firestore contract tests run
# instead of self-skipping. This is what CI does.
pnpm exec firebase emulators:exec --only firestore --project demo-ci "pnpm test"

# Firebase emulator suite (auth + firestore + functions + hosting)
pnpm emulators:up
pnpm emulators:down
```

Workspace install: `pnpm install` at the root. Adding a dependency to a specific package: `pnpm --filter <name> add <dep>`.

## Architecture

### Shared-everything data model

The stack is deliberately *not* "one DB per app." There is one shared database per engine, and apps share a single user identity. This is the core architectural decision; most other things follow from it.

- **Postgres** — single database `appstack`. Each app gets its own schema (`crate`, `pantry`, …) plus a dedicated login role that owns it. A separate `shared` schema holds cross-app tables. App roles get **read-only** access to `shared` and have `search_path = <app>, shared, public`, so unqualified table references resolve naturally.
- **Firestore** (cloud only) — single database per environment. Apps namespace via collection prefixes (`crate_queue`, `pantry_items`); the `createFirestoreClient` helper applies the prefix automatically.
- **Redis** — single instance. Apps namespace via `keyPrefix` and/or logical db index (0–15).

### Dual deployment targets

Everything that differs between self-hosted and Firebase sits behind exactly three ports. Nothing else in the codebase knows which target it is running on, and **no domain code may import Fastify, Express, `postgres`, or `firebase-admin` directly.**

1. **Transport** — `@stack/service-kit`. A route is a descriptor: `method`, `path`, optional zod `input` (`params`/`query`/`body`), and `handler(ctx, input)`. `ctx` carries `{ repo, user, scope, log }` and deliberately has no request or reply on it. `toFastifyPlugin` serves the table self-hosted; `toExpressApp` serves it inside a Cloud Function. Domain code throws `AppError` (`notFound()`, `conflict("CODE")`, …) and each adapter maps it to HTTP.
2. **Data** — a per-app repository port at `apps/<app>/src/repo/types.ts`, implemented by `postgres.ts` and `firestore.ts`. Repo methods return `boolean` for "did it match" rather than throwing; the route decides the 404.
3. **Identity** — `SessionVerifier` in `@stack/auth-client`: `stackVerifier` (calls `apps/auth`) or `firebaseVerifier` (verifies a Firebase session cookie).

Selected by entrypoint, not env: `apps/<app>/src/index.ts` wires the self-hosted implementations and `functions/src/index.ts` the cloud ones. There are no `DATA_BACKEND`-style runtime switches, and adding one would be the wrong fix for anything. Frontends pick their auth provider at build time with `VITE_AUTH_MODE`.

All six apps run on both targets, and so does `apps/mcp`, the Claude connector that exposes some of them as MCP tools. `apps/crate` is the reference implementation; `apps/pantry` is the example to copy for per-request scope (its active household) or multi-user data; `apps/ytdigest` is the example for scheduled work and secrets (`src/domain/poll.ts` is driven by `scheduler.ts` self-hosted and by an `onSchedule` function in the cloud); `apps/fretwork` is the example for pure code shared between the server and its SPA (`src/theory/`); `apps/crumb` is the example for notifications (Web Push reminders); `apps/highroller` is the example for money-like state that must change atomically (a balance, its ledger and stats in one transaction built by a pure step).

**Things that will bite you when writing a Firestore implementation:**

- No joins. Denormalise onto the document (crate copies album/artist metadata onto each queue doc) and accept that the copy does not retro-update.
- No unique constraints. Either use a deterministic document id, or do the check and the write inside one `runTransaction`.
- Transactions must do all reads before any write, cap at 500 writes, and **the callback must be idempotent** — it is retried on contention, so no side effects outside the transaction.
- `in` filters cap at 30 values; chunk anything larger (see `statusFor`).
- No `ORDER BY random()` and no `GROUP BY`; aggregate in memory when the set is per-user and small.
- Document ids are app-generated UUIDs, not Firestore auto-ids, so `z.string().uuid()` route validation holds on both backends.
- Firestore TTL is a per-collection policy on a timestamp field and deletes asynchronously, so code still checks `expiresAt` on read.

**And one that bites the Postgres side:** timestamps from Postgres are strings, and Date parameters throw. `createPostgresClient` wraps postgres.js in Drizzle, which replaces its date parsers and serializers: `timestamptz` comes back as `"2026-09-27 16:40:17.324+00"`, `bigint` as a string, and passing a JS `Date` as a query parameter throws. Repos pass ISO strings in and convert to `Date`/`Number` on the way out wherever domain code does arithmetic (see `apps/ytdigest/src/repo/postgres.ts`).

**Wire formats are contracts.** crate's queue rows are snake_case because they began as Postgres rows and `apps/crate/web/src/api.ts` reads those keys. The Firestore repo reproduces them exactly. Do not "clean up" field names.

**Cloud routing.** Firebase Hosting forwards the *original* path to a rewritten function, so `/api/search` arrives as `/api/search`. Each function mounts its route table under the prefix Hosting rewrites to, mirroring Fastify's `{ prefix: "/api" }`.

**Cloud cookies.** Hosting strips every cookie except `__session` from rewritten requests, so the cloud session cookie is `__session` (fixed in `functions/src/index.ts`), not `stack_session`. The emulator does not strip cookies, so a wrong name only fails in production: sign-in succeeds, then `/auth/me` returns 401.

**`firestore.rules` is deny-all on purpose.** Browsers never touch Firestore; everything goes through Functions on the Admin SDK, which bypasses rules. That is what makes the public Firebase web API key harmless.

### Infrastructure as code

`infra/terraform/` owns GCP resources; `firebase.json` / `firestore.rules` / `firestore.indexes.json` own Firebase config. Deliberately outside Terraform: Cloud Scheduler jobs (created by `onSchedule`, would show as permanent drift), function source, and secret *values* (Terraform creates the secrets, never the versions — a value in a variable lands in state). Bootstrap once from `infra/terraform/bootstrap/`; CI authenticates over Workload Identity Federation, so there is no service account key.

Terraform is never applied from a pull request. PRs get a plan comment; apply happens on merge to `main`.

Staging is opt-in. Every staging job or step in `.github/workflows/` is gated on `vars.STAGING_PROJECT_ID != ''`, so prod runs on its own until that variable is set. Any new staging step needs the same guard.

### Auth / identity boundary

Shared identity is the load-bearing piece of the design — a user signs up once and has access to every app. To make this safe:

- `shared.users` (id, email, display_name, email_verified_at) is readable by every app role.
- `shared.user_credentials` (password_hash) is **owned by `shared_admin`** and never granted to app roles. Apps cannot read password hashes even by accident.
- `shared.sessions` (with `token_hash`) is issued by `apps/auth`, which connects as the dedicated `auth_writer` login role. Other apps **never** touch this table directly — they call `apps/auth` `/sessions/verify` via `@stack/auth-client`.
- `shared.app_config` holds per-app feature flags as JSONB; app roles read, only `shared_admin` writes.

When adding any new shared concept, follow this pattern: data in `shared`, writes restricted to `shared_admin`, reads granted via `10-app-schemas.sh`.

### Provisioning lifecycle

`infra/postgres/init/*` is mounted into the official image's init directory. **It only runs on an empty data volume.** Editing it and restarting does nothing — you must either run the equivalent SQL by hand or `pnpm infra:reset` (destructive).

The Postgres init runs in lexicographic order:

1. `00-extensions.sql` — enables `uuid-ossp`, `pgcrypto`, `citext` cluster-wide.
2. `05-shared-schema.sql` — creates `shared_admin` role and the `shared.*` tables.
3. `10-app-schemas.sh` — iterates over the `APPS=()` bash array, creating each app's schema + role and granting read access to `shared`.

To add a new app to the data layer: append its name to `APPS=()` in `10-app-schemas.sh`, add `APP_<NAME>_PASSWORD` to `.env` (and `.env.example`), and pass it through to the `postgres` service in `docker-compose.yml`. Then reset (destructive) or — for a live database with existing data — run the role/schema/grant SQL by hand against the running container (back up first with `pg_dump`); see README "Adding a new app" for the exact snippet.

### Shared TS clients

`packages/db-clients` (`@stack/db-clients`) is the only sanctioned way for apps to open connections. Each helper returns a handle with a `close()` method:

- `createPostgresClient({ url, schema })` — postgres.js + Drizzle, sets `search_path` from `schema`.
- `createFirestoreClient({ projectId?, databaseId?, collectionPrefix? })` — `@google-cloud/firestore`. Use `handle.collection("items")` so the prefix is applied automatically. Picks up `FIRESTORE_EMULATOR_HOST` on its own, so local and cloud share one code path.
- `createRedisClient({ url, keyPrefix?, db? })` — ioredis.

Apps should depend on `@stack/db-clients` rather than importing `postgres` / `@google-cloud/firestore` / `ioredis` directly, so connection conventions (pool sizes, prefixing, search_path) stay consistent.

### Auth

`apps/auth` is the only service that writes to `shared.*`. It runs as the `auth_writer` Postgres role (provisioned by `infra/postgres/init/07-auth-role.sh`) and exposes:

- `POST /signup`, `POST /login`, `POST /logout`, `GET /me` — user-facing endpoints. Sets/clears an opaque session cookie (`AUTH_COOKIE_NAME`, default `stack_session`).
- `POST /sessions/verify` — service-to-service. Body `{ token }`. Requires header `x-auth-verify-secret: $AUTH_VERIFY_SECRET`. Returns `{ userId, email, displayName }` or 401.

Tokens are 32 random bytes stored hashed (SHA-256) in `shared.sessions.token_hash`, so a DB leak does not yield usable sessions. Password hashing uses argon2id.

#### How other apps use auth

- **Backend**: depend on `@stack/auth-client` and register the Fastify hook:
  ```ts
  import { AuthClient } from "@stack/auth-client";
  import { registerAuth } from "@stack/auth-client/fastify";

  const auth = new AuthClient({ authUrl: process.env.AUTH_URL!, verifySecret: process.env.AUTH_VERIFY_SECRET! });
  registerAuth(app, { client: auth });
  // routes can now read req.user.userId
  ```
  The hook reads the session cookie, calls `/sessions/verify`, caches the result in-process for 5s, and returns 401 on miss. `/health` is public by default.

- **Frontend**: depend on `@stack/auth-ui`, wrap the root in `<AuthProvider authUrl="...">`, and gate the app with `<AuthGate>`:
  ```tsx
  <AuthProvider authUrl="">
    <AuthGate>
      <App />
    </AuthGate>
  </AuthProvider>
  ```
  `authUrl=""` works when the app's backend proxies `/login`, `/signup`, `/me`, `/logout` to `apps/auth`. Use a full origin (e.g. `https://auth.stack.local`) for cross-subdomain setups; the cookie domain (`AUTH_COOKIE_DOMAIN`) must cover both.

The cookie is HttpOnly + SameSite=Lax. In production, set `AUTH_COOKIE_SECURE=true` and `AUTH_COOKIE_DOMAIN=.your-domain` so subdomain apps share the session.

#### Google sign-in

`AuthContextValue.loginWithGoogle` is optional: each provider sets it only when Google sign-in can work, and `<GoogleButton>` (rendered by `LoginForm`/`SignupForm`) shows nothing without it. So no app code changes for Google, and a backend without it looks exactly as before.

- **Firebase**: `FirebaseAuthProvider` uses `signInWithRedirect`, finished by `getRedirectResult` on the way back, then the usual `POST /auth/session`. **`authDomain` is the page's own host at runtime** (`sameOriginAuthDomain`), not the configured `<project>.firebaseapp.com`: the SDK reads the result back through storage on `authDomain`, which is third-party (and blocked by Safari, Firefox, Chrome's partitioning and home-screen apps) unless it is the app's own origin. Symptom when that breaks: Google succeeds, you land back on the login form, and no Firebase user is created. Every Hosting site serves `/__/auth/handler`, but each `https://<host>/__/auth/handler` must be a redirect URI on the OAuth client (`terraform output oauth_redirect_uris`) — there is no API for that, so it is a manual step. The provider itself is enabled in the Firebase console, not Terraform — its resource takes the client secret. The page's domain must also be in `authorized_domains` (`modules/environment` lists every app site's `.web.app` and `.firebaseapp.com`). `getRedirectResult` only runs after a redirect this tab started (a sessionStorage flag), so normal loads never wait on Google's scripts.
- **Self-hosted**: `apps/auth` runs an authorization-code + PKCE flow (`src/google.ts`): `GET /google/start?returnTo=` → Google → `GET /google/callback` → session cookie → back to `returnTo`. Reached through each app's `/auth/*` proxy, so the redirect URI is `<app origin>/auth/google/callback`. Enabled by `GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET`; `returnTo` must be an origin in `GOOGLE_ALLOWED_ORIGINS` (it is a redirect target — never loosen that check). `GET /providers` tells the SPA whether to show the button; failures come back as `?auth_error=`, which `AuthProvider` reads into `authError`.
- **Accounts are matched by verified email on both targets.** Taking over an existing account whose email was never verified drops its password and sessions (`src/users.ts`), matching Firebase's behaviour. Keep that: it is what stops pre-registering someone else's address.

## Conventions

- **Package manager**: pnpm (declared in `packageManager`). Node ≥ 20.
- **Module system**: ESM throughout (`"type": "module"`). TS imports use `.js` extensions for relative paths so the same source works after compilation.
- **Env handling**: `.env` at the repo root drives `docker-compose.yml`. Required vars use the `${VAR:?message}` form so compose fails fast if they're missing.
- Every app SPA is installable to the Home Screen: `web/public/` holds `manifest.webmanifest`, `icons/` (PNGs rendered from `icon.svg`, art inside the maskable safe zone) and `sw.js`, registered from `web/src/main.tsx` in production builds only. The service workers are copies of fretwork's (crumb's adds push and notification-click handlers at the end); keep them in step, and never let one handle `/api/`, `/auth/` or `/__/`. `firebase.json` serves `sw.js` and the manifest `no-cache`.
- When scaffolding a new app, follow the shared-everything pattern above, depend on `@stack/db-clients` and `@stack/service-kit`, and structure it like `apps/crate`: route descriptors in `src/domain/`, a repository port in `src/repo/types.ts` with `postgres.ts` and `firestore.ts` implementations, and `src/index.ts` as wiring only. The Fastify backend serves its own Vite/React SPA, proxies `/auth/*` to `apps/auth`, and runs SQL migrations from `migrations/*.sql` on boot via `runMigrations` from `@stack/service-kit`.

### apps/landing

Static page listing every app, with links. Vanilla TS + Vite, no React and no auth: it is on its own origin, so it cannot see any app's session anyway.

- The list is `src/catalog.ts`. **Adding an app to the stack means adding it here too.**
- URLs are fixed at build time by `src/urls.ts`: `VITE_APP_URL_<ID>` if set, else the app's Hosting site for `VITE_FIREBASE_PROJECT_ID` from `.firebaserc` (`https://<site>.web.app`), else `http://localhost:<compose port>`. CI needs no extra variables.
- Cloud: its own `landing` Hosting target/site (`google_firebase_hosting_site.landing` in `modules/environment`), no function. Self-hosted: the `landing` compose service, nginx on `LANDING_PORT` (3000).

### apps/pantry

Kitchen inventory + grocery lists. Runs as the `pantry` Postgres role on port `3102`.

- Data model (`pantry` schema):
  - `items` — name, quantity, size, status (`stocked`/`low`/`out`), notes; unique per `(household_id, name)`.
  - `tags` — typed by `kind` (`store`/`section`/`general`); joined via `item_tags`.
  - `households`, `household_members`, `household_invites`, `user_settings` — pantry data is scoped by household, not by user (`migrations/0002_households.sql`). `resolvePantryScope` (the adapters' `resolveScope` hook) resolves the caller's active household into `ctx.scope`; data routes 409 `NO_HOUSEHOLD` without one.
  - `grocery_lists` + `grocery_list_items` — list items snapshot `name_snapshot` and optionally reference an `items.id` (nullable so ad-hoc untracked entries are supported).
- Key endpoint: `POST /lists/:id/finish` accepts `{ updates: [{ listItemId, quantity }] }`, defaults missing quantities to 1, writes each linked `items.quantity` and flips its status to `stocked`, then marks the list completed. This is the only path that mutates inventory from list activity — checking items off during shopping only toggles `checked_off`.
- Firestore layout differs from the SQL on purpose: item tags are a `tagIds` array on the item, and grocery-list entries are embedded in the list document. Uniqueness is enforced on a lowercased `nameKey` (the columns are `citext`). See the header of `src/repo/firestore.ts`.
- `src/domain/contract.test.ts` runs the whole HTTP contract against both real backends through both adapters. Postgres runs when `PANTRY_TEST_DATABASE_URL` (as the `pantry` role) and `PANTRY_TEST_ADMIN_DATABASE_URL` (a superuser, to seed `shared.users`) are set; Firestore when `FIRESTORE_EMULATOR_HOST` is. CI sets all three.
- UX is mobile-first: flat filterable Pantry screen with inline 3-state status toggle; list builder pre-selects everything that's not `stocked` and groups results Out → Low → Other; Shopping view groups items by their first `section` tag for in-store flow.

### apps/ytdigest

YouTube channel feed. Runs as the `ytdigest` Postgres role on port `3103`. There is no email: the daily digest was removed, and the in-app feed is the only place videos show up.

- The feed (`GET /feed`, `GET /videos/:youtubeVideoId`, `src/domain/feed.ts`) shows what passes your filters, using `matchVideo` (`src/domain/match.ts`): every upload in notify mode `all`, else the first enabled rule that matches. A channel's own rules replace the global ("All channels") ones rather than adding to them; globals apply only to a channel with no enabled rules of its own (`applicableRules`). The feed stores nothing; it is that match applied on read, scanning `feedCandidates` in batches (capped per request) and paging with an opaque `(published_at, id)` cursor, so a rule edit shows immediately. The feed's Refresh button and pull-to-refresh (`web/src/components/PullToRefresh.tsx`, geometry in `web/src/pull.ts`) rerun it from the top; they don't poll YouTube, so new uploads appear after the next poll.
- Finding channels: `GET /channels/search?q=` (`searchChannels` in `src/domain/youtube.ts`) takes a name, an `@handle`, a `UC…` id or a youtube.com channel URL (`parseChannelInput` sorts them). A name costs a `search.list` call (100 of the default 10,000 daily quota units) plus one `channels.list`; the rest are one `channels.list` (1 unit). Searches are cached in process for 10 minutes and the SPA searches on submit, never per keystroke, to keep quota down. Subscribing to a result posts its channel id as `query`. The first subscription to a channel fetches its uploads and stats at once (`pollChannel`), so its page isn't empty until the next poll.
- A channel's page (`#/channels/<subscription id>`, `GET /subscriptions/:id/videos`, `channelVideos` in `src/domain/feed.ts`) lists every stored video of one subscription, newest first, each with `matched` for whether the feed lets it through. It pages with the feed's cursor and reuses `feedCandidates` with a subscription filter. The feed or channel page you opened a video from stays mounted under the player.
- The SPA's player (`web/src/player/YouTubePlayer.tsx`) is YouTube's IFrame API on the nocookie host with `rel=0`. The embed can't be told to show no suggestions, so the component covers the end screen and the paused "More videos" shelf itself; keep that if you touch it. Routes are hash-based (`web/src/route.ts`), with `#/feed` the default.
- One job, `pollChannels` in `src/domain/poll.ts` (new uploads plus a stats snapshot per tracked video), every hour: self-hosted, `src/scheduler.ts` runs it on a timer (`POLL_INTERVAL_MINUTES`, default 60); in the cloud, `ytdigestPoll` in `functions/src/index.ts` is an `onSchedule` function. A `Lease` (Redis or Firestore) stops two polls overlapping.
- Leftovers of the old email digest, kept so no migration is needed: subscriptions still carry `cadence` (the API defaults it to `daily`; the SPA no longer shows it), `digest_day_of_week` and `last_digested_at`, and the `digest_runs`, `digest_items` and `notified_videos` tables (Firestore: `ytdigest_digest_runs`, `ytdigest_notified`) are no longer read or written. Terraform still creates an unused `SMTP_PASSWORD` secret; dropping it from `modules/environment` destroys it on the next apply.
- Watch progress: the player reports its position (every 10 s while playing, on pause/end, and when closed or the page is hidden) to `PUT /videos/:youtubeVideoId/progress`, one row per user and video (`watch_progress` / `ytdigest_progress/{userId}_{videoId}`, read with `getAll`). Feed items and `GET /videos/:id` carry it as `watch_progress`; the resume rules (skip under 10 s, finished within the last 20 s or 95%) are `web/src/progress.ts`, which also holds this page's own reports so the feed under the player updates without a refetch.
- Colours are tokens (`rgb(var(--…))` in `web/src/index.css`), so dark mode needs no `dark:` variants: use `bg-surface` for cards, never `bg-white`. The theme (device / light / dark) is per device in localStorage (`web/src/theme.ts`), applied before first paint by an inline script in `index.html` that must stay in step with it.
- Secret: `YOUTUBE_API_KEY`. Self-hosted it is an env var; in the cloud it is a Secret Manager secret bound with `defineSecret`, created by Terraform and filled in by hand. It is read at call time, never at module load, because the CLI loads the module during deploy without it.
- `video_id` is an internal UUID on Postgres; link to YouTube with `youtube_video_id`.
- `src/domain/contract.test.ts` covers the HTTP contract and the poll on both backends (fake YouTube). Postgres runs when `YTDIGEST_TEST_DATABASE_URL` and `YTDIGEST_TEST_ADMIN_DATABASE_URL` are set; CI sets them.

### apps/fretwork

Guitar fretboard trainer: find notes, play scales and arpeggios, graded from the microphone. Runs as the `fretwork` Postgres role on port `3104`. Build plan and status: [`apps/fretwork/PLAN.md`](apps/fretwork/PLAN.md) and the GitHub issues labelled `fretwork`.

- Audio never leaves the browser. Pitch detection and grading run in the SPA; the API stores exercises and graded runs only.
- `src/theory/` is pure, dependency-free TS (notes, tuning, fretboard positions, scale/arpeggio formulas, sequence patterns). The server and the SPA both import it, the SPA by relative path (`../../src/theory/index.js`), which Vite resolves to the `.ts` sources. Keep Node and DOM APIs out of it. `web/src/api.ts` imports the wire types from `src/domain/types.ts` type-only, so zod stays out of the bundle.
- A microphone hears pitch, not position: E4 is fret 0, 5 or 9 depending on the string. Exercises are designed around that (see the header of `src/theory/fretboard.ts`). Do not build UI that claims to know which string was played.
- An exercise is an engine (`find` | `sequence` | `respond`) plus a zod-validated config, stored verbatim as JSONB or a Firestore map. New config fields must be optional or defaulted, or old rows stop parsing.
- Built-in exercises live in `src/domain/catalog.ts` with fixed UUIDs (never change one) and are read-only (403 `BUILTIN_READ_ONLY`); only user-created exercises are in the database. That is also why `runs.exercise_id` has no foreign key.
- Phone first: `web/src/components/AppShell.tsx` swaps the bottom tab bar for a left rail at `lg` (icons only until `xl`). Breakpoints live in `web/src/breakpoints.ts`, which `tailwind.config.js` imports, so screens never hard-code widths; each practice screen has its own wide layout from `lg`. `Fretboard` measures its container and lays out in real pixels. It turns vertical (nut at the top, strings as columns) whenever horizontal cells would be narrower than a thumb, so a full 0–12 neck fits a 360 px phone with 44 px+ tap targets. It stays presentational: engines pass dots and `onPress` in, and it reads handedness and label mode from `web/src/settings.ts` (localStorage).
- Pitch detection is `src/theory/pitch.ts` (McLeod/MPM) plus `onsets.ts` (per-frame pitch → one event per note), tested with synthetic plucks. In the browser, `web/public/capture.worklet.js` posts ~10 ms frames and `web/src/audio/noteStream.ts` owns the single mic. Screens use `useNoteStream()`, which also takes taps (`tap(midi)`) so every engine works without a mic. The worklet lives in `public/` because Vite would inline it as a `data:` URL.
- Each engine's grading is a pure reducer in `src/practice/` (`find.ts`, `respond.ts`, `sequence.ts`), node-tested and fed timestamped notes (and, for random draws, a number in the action rather than `Math.random()` inside); its screen is in `web/src/practice/` behind `#/practice/:id`. Taps carry the tapped position (`tap(midi, position)`); mic notes never do, so a grader may use a position only to explain a tap, never to reject a mic note.
- Progress aggregates (per-exercise ladder, per-position stats) are folded from each run inside the transaction that inserts it, by the pure functions in `src/domain/progress.ts`, so both repos apply one rule; per-day totals are computed from runs on read. Only find and respond runs feed the position map (sequence times are set by the click). Aggregates are not backfilled.
- Sound (`web/src/audio/output.ts`: tones, drone, metronome click) shares the mic's one AudioContext (`web/src/audio/context.ts`), which must be unlocked from a tap. Prompt tones hold the mic deaf while they sound (`holdInput`) so it never grades the app's own notes; the click stays above the detector's range instead, and the drone is for headphones. The click's timing is pure (`src/practice/metronome.ts`); keep scheduling on the audio clock, never on timers.
- `typecheck` also checks `web/` (`tsc -p web`), unlike the older apps.
- Installable and hands-free: `web/public/sw.js` (production builds only) must never handle `/api/`, `/auth/` or `/__/`, and serves pages network first so a deploy is picked up on the next online load. Practice screens hold a screen wake lock (`useWakeLock`), bind Space/R/N only while mounted (`usePracticeKeys`), and move on by themselves through `AutoNext` when the Hands-free setting is on.
- Sequence sources are a formula (`scale`/`arpeggio`), a `notes` order, or `parts` played in turn (each part may have its own window and a degree filter); `shape` picks the layout (`src/theory/sequence.ts`). Always go through `sequenceTargets`/`sequenceParts` in `src/practice/sequence.ts` rather than reading `source.root` or `source.formula`, which not every source has.
- The suggested session is the pure `src/domain/suggest.ts`, computed per request from progress and position stats; routines are plain CRUD (`routines` table, `fretwork_routines` collection sorted in memory). The builder's rules (defaults, auto-name, preview warnings) are `web/src/builder.ts`.
- `src/domain/contract.test.ts` runs the HTTP contract on both backends through both adapters. Postgres runs when `FRETWORK_TEST_DATABASE_URL` (as the `fretwork` role) and `FRETWORK_TEST_ADMIN_DATABASE_URL` are set; CI sets both.

### apps/crumb

Sourdough starter care and bake planning. Runs as the `crumb` Postgres role on port `3105`.

- `src/fermentation/` is pure, dependency-free TS shared by the server and the SPA (relative import, like fretwork's theory): the starter model (`starter.ts`: time to peak is `4 h + 1.3 h × ratio` at 75°F, doubling every 15°F cooler, times a per-starter speed learned as the median observed ÷ predicted over logged peaks), the feed calculator (`planFeed`), baker's percentages (`formula.ts`, levain counted inside hydration) and the backward bake planner (`plan.ts`). The SPA's plan preview runs the same `planBake` the server saves, so they cannot disagree.
- Recipe step durations are for dough at 76°F; `temp` steps scale with the kitchen, `flex` steps (cold retards) are set within their range when planning, and the levain step's time comes from the starter model, never from its `minutes`. A starter in the fridge gets a revival-feed step prepended. Bake steps are stored as the planner's `BakeStep` wire shape (JSONB / an embedded array) and rewritten whole as the bake moves (`completeStep`, `shiftRemaining`, `logFold`).
- Built-in recipes live in `src/domain/catalog.ts` with fixed UUIDs (never change one) and are read-only (403 `BUILTIN_READ_ONLY`), like fretwork's exercises; `bakes.recipe_id` has no foreign key for the same reason.
- **Reminders are derived state.** Routes recompute a starter's or bake's reminders whenever it changes and replace that group whole (`replaceReminders`); nothing edits a reminder in place. `dispatchReminders` (`src/domain/reminders.ts`) claims due ones atomically (`FOR UPDATE SKIP LOCKED` / a Firestore transaction on `pending`), so it needs no lease; it runs from a one-minute timer self-hosted (`src/scheduler.ts`) and from `crumbReminders` (`onSchedule`) in the cloud. A claimed reminder more than 3 h late is dropped, not sent.
- Delivery: Web Push to every subscribed device, and nothing else: there is no email channel, so a user with no subscribed device gets no reminders.
- Web Push is `src/webpush.ts` on `node:crypto` (VAPID + RFC 8291 aes128gcm, tested against the RFC's vector), not the `web-push` package, which breaks once bundled into the functions' ESM. The VAPID key pair is generated on first use and stored by the repo (`vapid_keys` / `crumb_config/vapid`); it must never change, because every subscription is tied to its public key. iOS only delivers push to the app opened from the Home Screen; `web/src/push.ts` says so instead of failing.
- It is meant for new bakers, so every explainer lives in `web/src/help.ts`: `TIPS` (the ⓘ on a `Field` or `Section`, via its `help` prop), `STEP_HOWTO` ("How do I do this?" per step kind) and `GUIDE` (the `#/guide` page the tips link to). Tips open inline on tap, not on hover, because the app is used on phones. Add a tip there rather than writing explanations into screens, and keep any numbers in step with `src/fermentation`.
- `src/domain/contract.test.ts` runs the HTTP contract and the dispatcher on both backends through both adapters. Postgres runs when `CRUMB_TEST_DATABASE_URL` (as the `crumb` role) and `CRUMB_TEST_ADMIN_DATABASE_URL` are set; CI sets both.

### apps/highroller

Casino simulator played with fun chips: table games and slots against the house. Runs as the `highroller` Postgres role on port `3106`. Build plan and status: [`apps/highroller/PLAN.md`](apps/highroller/PLAN.md) and the GitHub issues labelled `highroller` (#38 tracks them).

- **The server decides every outcome.** The browser sends bets and decisions and animates what comes back. Randomness enters only through the `Rng` port (`src/games/rng.ts`): `cryptoRng` (`src/cryptoRng.ts`, `crypto.randomInt`) is injected by the two entrypoints, tests use `seededRng`. Domain and game code never import `node:crypto` for this.
- `src/games/` is pure, dependency-free TS shared with the SPA (relative import, like fretwork's theory): cards, the Rng, the `GameEngine` interface (`engine.ts`) and the Monte Carlo harness (`simulate.ts`) every game's house-edge test uses. Keep Node and DOM APIs out of it.
- **Adding a game** is an engine in `src/games/<game>/`, an entry in `src/domain/registry.ts` (zod bet and action schemas, table limits) and a scene; no route, repo or migration changes. Wave 1 is registered: `blackjack`, `uth` and `roulette` (variants `european`/`american`), with side bets (Perfect Pairs and 21+3 on blackjack, Trips on UTH, `limits.side` 5–500). So is wave 2: `baccarat`, `threecard` (ranked by `poker/rank3.ts`, where a straight beats a flush; Pair Plus 5–500), `videopoker` and `slots` (variant = machine id). Bet schemas are strict, so an unknown spot is refused rather than ignored. A bet that settles mid-hand is paid then: `engine.paidEarly(state)` (never falling), credited by `planStart`/`planAction` as it rises, with settlement paying only the rest; the SPA holds it off the balance pill until shown (`useHand`'s `paidSoFar`). The lifecycle and contract tests also register the toy `coinflip.testkit.ts` engine; `src/domain/games.test.ts` plays the real games through the lifecycle. The test script lists `src/games/*/*.test.ts` itself, because an unquoted `**` only reaches one level.
- Engines draw a hand's whole future in `deal` (blackjack keeps the top 80 cards of a six-deck shoe, enough for any hand), and export a `dealFrom` that tests feed a stacked deck. Simulations compare hands with `handScore` (`src/games/poker/eval.ts`), not `evaluate`, which builds objects and is ten times slower. Roulette bets are checked by kind *and* the numbers covered (`spotKey` names a spot, it doesn't prove one), and `src/games/roulette/felt.ts` holds the phone felt's tap geometry so it is node-tested.
- **Every balance change is one ledger row**, written in the same transaction as the player's `balance` (`applyCreditTo` in `src/domain/economy.ts`). Ledger rows are ordered by a per-player `seq` (the player row holds the last one), not by time: a bet and its payout share a transaction. Chips are whole numbers; Postgres stores `bigint` and the repo converts the strings back with `Number()`.
- **Hand transactions are a read set plus a pure step** (`src/domain/hands.ts`): the repo reads the player (locked `FOR UPDATE` on Postgres), the hand by id, the active hand for that game and the stats rows, then `planStart`/`planAction` returns every write or throws an AppError. `engine.deal` runs *before* the transaction, so a Firestore retry recomputes the same writes. Settlement (`settle.ts`) is pure too: it folds quests, writes feed events and says what the hand adds to the jackpot.
- Wave 2 specifics. Baccarat and slots settle in `POST /hands` like roulette. Video poker's `deal` keeps the top ten cards (the five dealt, then the replacements in order), so the draw is fixed by the stored state; its action is `{ type: "draw", hold: boolean[5] }`, which is why `useHand().act` takes an action object as well as a type. `bestHold` is exact but takes ~1 s; tests and the SPA's Hint use `simpleHold`. Slots are data (`src/games/slots/machines.ts`: weighted strips, 20 lines, a paytable, wild/scatter/jackpot kinds, free spins drawn in `deal` and never retriggering), and `rtp.ts` multiplies the strips out exactly, so a new machine is an entry there plus a test that its RTP lands in 94–96%. Five jackpot symbols on a line with every line bet sets the `jackpotEligible` fact, like 21+3 and Trips. The slot scene draws reels virtually (four sprites a reel, re-textured from the strip at a float position) and paints symbols with `web/src/games/slots/symbols.ts`, which the paytable sheet shares without Pixi; scenes cache their own painted textures with `TextureKit.custom`.
- **The progressive jackpot** (`src/domain/jackpot.ts`) is fed 2% of every chip an engine reports in `jackpotStake` (slot spins, Perfect Pairs, 21+3, Trips) and won, on top of the hand, when `summary` sets `jackpotEligible`. The pot is kept in **hundredths of a chip** so 2% adds exactly; a hit pays whole chips and resets to the 250,000 seed. Settlement only returns `writes.jackpot` (contribution, hit): the pot is read only on a hit, inside the same transaction after the step, and `payJackpot` (pure) adds the `jackpot` ledger row, the hit record and a `jackpot` feed event. That keeps the hot row out of every other read set. Postgres: one row, `amount = amount + c` as the transaction's last statement, `FOR UPDATE` on a hit, always locked after the player. Firestore: ten shard docs, a contribution increments the shard picked by hashing the hand id (a retry hits the same one) and never reads it; a hit reads all ten and zeroes them. Stats and boards count the hand's own return only. `GET /jackpot` is cached 5 s.
- One active hand per user per game: a partial unique index on Postgres, the `activeHands` map on the player doc on Firestore. Starting the same client-generated hand id twice returns the first hand and never debits twice.
- `engine.view(state)` is all a client ever sees; the full state (deck, hole cards) stays on the server and is kept 90 days after settlement for replay (purged on boot self-hosted, by a TTL policy on `purgeAt` in the cloud). Firestore stores hand `state`/`view`/`results` as JSON strings, because engine state can hold nested arrays.
- "Today" for the daily bonus and the bailout is the player's calendar day in the time zone the SPA sends; leaderboard weeks are ISO weeks in UTC.
- The SPA draws tables with PixiJS v8 (`web/src/table/`): `TableCanvas` owns one Application per screen (ResizeObserver, resolution capped at 2, ticker paused while hidden, WebGL with a canvas fallback, everything destroyed on unmount); a `Scene` lays out in a 390 × 560 portrait design space, animates the difference between two views and decides nothing; `textures.ts` draws cards, backs, felts and chips in code from cosmetic parameter sets (`cosmetics.ts`), so the shop only adds data; `anim.ts` tweens scale with the speed and reduced-motion settings. Table screens (`#/play/<game>[/<variant>]`) are lazy-loaded so Pixi stays out of the lobby bundle; `#/table-demo` is a dev-only test bench. Pixi is a devDependency and must never reach the functions bundle. A payout reaches the balance pill only after its animation: `TableCanvas`'s `onShown` → `useHand().shown`. `textures.ts` makes each `CanvasSource` before drawing and rounds its size with `resize`: Pixi otherwise computes a pixel size like 124.00000000000001, writes it back to the canvas and blanks it (cards that never appear, at some size and density pairs only). A resize re-densities the kit mid-animation (the bet bar swapping for the action bar resizes the canvas), so `flushStale` keeps any stale texture a sprite still shows, and `anim.flip` takes its face as a function, read at the swap; a texture taken before a resize and shown after it crashes the renderer (`reading 'uid'`).
- **Polish (#58).** From `lg` (`WIDE_TABLE` in `breakpoints.ts`) `TableFrame` is landscape: table left, bars in a side column, and roulette bets on the whole felt without zooming. Sound is `web/src/audio/sfx.ts`: synthesised WebAudio, one AudioContext unlocked from a gesture, off by default with a volume; the Animator's stock moves, the wheel and the reels call it. Every table passes `TableFrame` a `description` (`web/src/games/describe.ts`) for its `aria-live` region, built from `useHand().shownHand` so words never get ahead of the cards. Mid-hand controls at blackjack, UTH and three card poker are `ActionTray` (`web/src/components/ActionTray.tsx`): fixed slots in the bet bar's exact footprint (a 48 px row of extra actions or the table's prompt, then a 44 px row with the main choice where Deal sits: Hit and Stand, Check/Fold · 3× · the street's raise, Fold and Play), illegal actions shown disabled, taps ignored briefly after it appears, so switching between betting and playing never resizes the table or moves a button; keep the two bars' row heights in step. Keys go through `useKeys` (`web/src/keys.ts`): `ActionSpec.key`/`SpotSpec.key`, 1–6 for chips, Space to deal or spin; canvas bet spots are repeated as buttons that appear on keyboard focus. Colour is never the only signal (roulette's black numbers are squares, RED/BLACK are lettered). The battery saver setting renders at a pixel ratio of 1, 30 fps, no particles. `build:web` runs `web/budget.mjs`, which fails when the lobby's entry JS passes its gzipped budget or carries Pixi.
- **Progression** (`#/stats`, `#/shop`, `#/quests`). Levels are a badge only. Quests and achievements are code in `src/domain/quests.ts` with fixed ids (never change one); three daily and three weekly are picked from a hash of (user, period), so nothing is stored until there is progress. Progress is folded in the transaction that causes it (settlement, or a purchase for the collector achievement) and never falls; rewards are claimed, never paid automatically. The period is the player's day in the time zone the SPA sends with each start, action and claim. Shop items are `src/domain/catalog.ts`, pure and imported by the SPA, with fixed UUIDs (never change one); a cosmetic is the parameter set `web/src/table/paint.ts` draws, and the shop's previews paint plain canvases with it rather than start Pixi. Defaults are always owned and never stored.
- **Social** (`src/domain/social.ts`, `planGift` in `economy.ts`). Other players see `publicName` only, never an email: a name taken from the email shows as "Player" plus a hash of the id. Leaderboards are this ISO week's (UTC) net and biggest win plus all-time XP, the top 50 plus your own row; rank is 1 + the listed players strictly above (a `count`), and a hidden player (`leaderboard_listed`, copied onto `weekly_stats.listed` so Firestore filters in one indexed query) still sees theirs. Gifting is one transaction over both players with a client gift id, refused below the bailout floor so bailouts can't be farmed; an unknown email and a hidden player get the same 404 `NO_SUCH_PLAYER`. Settlement writes a feed event, keyed by (hand, kind), when a hand returns ≥ 20× and ≥ 5,000 chips, labelled by the registry entry's `label(facts)`; hidden players show as "A player", decided on read. Boards (30 s) and the feed (10 s) are cached in process; tests pass `cacheMs: 0` and a small `boardSize`. Feed events expire after 7 days: a TTL policy in the cloud, boot plus an hourly purge self-hosted, and a check on read.
- `src/domain/contract.test.ts` runs the HTTP contract on both backends through both adapters. Postgres runs when `HIGHROLLER_TEST_DATABASE_URL` (as the `highroller` role) and `HIGHROLLER_TEST_ADMIN_DATABASE_URL` are set; CI sets both.

### apps/mcp

The Claude connector: a remote MCP server for the stack plus the OAuth 2.1 authorization server Claude's custom connectors require. Runs as the `mcp` Postgres role on port `3107`; in the cloud it is the `mcpApi` function on the `mcp` Hosting site. Setup steps are in [`apps/mcp/README.md`](apps/mcp/README.md).

- **Tools run the apps' own route tables in-process.** An `AppBinding` (`src/mcp/apps.ts`) is an app's `routes`, `repo` and `resolveScope`; a tool calls `apps.crate.call("POST", "/queue", { body })`, which goes through that route's zod schema and handler exactly as the SPA's request would. So tools never re-implement an app's rules, and need no HTTP hop. The price: self-hosted, this service connects with Crate's and Pantry's own database roles (`CRATE_DATABASE_URL`, `PANTRY_DATABASE_URL`); it does not run their migrations.
- **Adding an app to the connector** is a scope in `src/scopes.ts`, a binding in both entrypoints (`src/index.ts`, `functions/src/index.ts`) and a `src/mcp/tools/<app>.ts`. A tool belongs to one scope; a token only lists and runs its scopes' tools. Write tool descriptions for the model, and take names rather than ids where people would (`src/mcp/tools/match.ts`).
- **The protocol is `src/mcp/protocol.ts`, pure and hand-rolled**: Streamable HTTP, stateless, one JSON response per POST, no SSE (GET is 405). That is all a tools-only server needs and it fits a Cloud Function. Tool failures (bad arguments, an AppError such as `NO_HOUSEHOLD`) are results with `isError`, not JSON-RPC errors, so the model can read and correct them. Input schemas come from the tools' zod schemas via `zod-to-json-schema`.
- **OAuth** (`src/oauth/routes.ts`): RFC 9728/8414 metadata, dynamic client registration, authorization code with S256 PKCE, refresh tokens that rotate on every use, public clients only. Codes and tokens are stored as SHA-256 hashes (`mcp_oauth_*` collections, `mcp` schema); expiry is checked on read and reclaimed by TTL policies in the cloud and an hourly purge self-hosted. **Redirect URIs are allowlisted** (`src/oauth/redirects.ts`: Claude's callback, loopback for Claude Code, plus `MCP_EXTRA_REDIRECT_URIS`): registration is open by design, so the redirect is what stops a stranger's client from receiving a code. Never loosen it.
- **Two route tables, two verifiers.** The OAuth/consent table uses the normal cookie verifier, so the consent page (`web/`, `/oauth/authorize`) is an ordinary stack SPA behind `<AuthGate>` and a code carries the same user id the apps already use. `/mcp` uses `bearerVerifier`, which throws its own 401 with `WWW-Authenticate: Bearer resource_metadata=...`, because Claude only starts sign-in on that header. Keep them in separate plugins/sub-apps so neither credential is accepted where the other belongs. service-kit supports this with `AppError.headers`, a route-level `headers` option and form-encoded bodies.
- `MCP_PUBLIC_URL` is the OAuth issuer and the resource id, and must equal the URL entered in Claude (plus `/mcp`). Cloud: `functions/.env.<project id>` (public values, `https://mcp-<env>-<suffix>.web.app`). Self-hosted: an env var, and it must be publicly reachable over HTTPS, because Claude connects from Anthropic's servers.
- Not on the landing page and not installable (no manifest or service worker): the consent page is somewhere you pass through, not an app you open.
- `src/contract.test.ts` runs the whole flow (discovery, registration, consent, PKCE exchange, refresh rotation, then tools against Crate and Pantry) on both backends through both adapters. The connector's store runs on Postgres when `MCP_TEST_DATABASE_URL` (as the `mcp` role) is set and on Firestore with the emulator; the tool tests use Crate and Pantry on the emulator only, since those apps have their own contract tests on both.
