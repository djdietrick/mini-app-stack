import {
  type AnyRoute,
  type HttpMethod,
  type Logger,
  type SessionUser,
  parseInput,
} from "@stack/service-kit";

/**
 * How the connector reaches an app: its own route table and repo, run
 * in-process. A tool calls `POST /queue` exactly as Crate's SPA does, through
 * the same zod validation and the same handler, so the connector can't drift
 * from what the app itself allows, and needs no HTTP hop or second sign-in.
 *
 * The entrypoints build these with each app's own implementations: Postgres
 * repos self-hosted (connecting as that app's role), Firestore in the cloud.
 */
export interface AppBinding<Repo = unknown, Scope = unknown> {
  routes: AnyRoute<Repo, Scope>[];
  repo: Repo;
  /** The app's resolveScope hook, e.g. pantry's active household. */
  resolveScope?: (user: SessionUser, repo: Repo) => Promise<Scope>;
}

export interface RawInput {
  params?: Record<string, string>;
  query?: Record<string, string>;
  body?: unknown;
}

/** One app, bound to the caller. */
export interface AppCaller {
  call<T = unknown>(method: HttpMethod, path: string, input?: RawInput): Promise<T>;
}

export function bindApp<Repo, Scope>(
  app: AppBinding<Repo, Scope>,
  user: SessionUser,
  log: Logger,
): AppCaller {
  // Resolved at most once per tool call, on first use, like the adapters do per request.
  let scope: Promise<Scope> | undefined;

  return {
    async call<T>(method: HttpMethod, path: string, input: RawInput = {}): Promise<T> {
      const route = app.routes.find((r) => r.method === method && r.path === path);
      if (!route) throw new Error(`no route ${method} ${path}`);
      scope ??= app.resolveScope
        ? app.resolveScope(user, app.repo)
        : Promise.resolve(undefined as Scope);
      const parsed = parseInput(route, {
        params: input.params ?? {},
        query: input.query ?? {},
        body: input.body,
      });
      return (await route.handler({ repo: app.repo, user, scope: await scope, log }, parsed)) as T;
    },
  };
}
