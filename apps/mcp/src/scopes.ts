/**
 * One OAuth scope per app the connector exposes. A tool belongs to exactly one
 * scope, and a token only lists (and only runs) the tools of scopes it holds.
 * Adding an app to the connector means adding its scope here.
 */
export const SCOPES = {
  crate: "See and change your Crate queue",
  pantry: "See and change your Pantry items and grocery lists",
} as const;

export type ScopeId = keyof typeof SCOPES;

export const SCOPE_IDS = Object.keys(SCOPES) as ScopeId[];

const isScope = (s: string): s is ScopeId => s in SCOPES;

/**
 * What a request for `scope` is granted. Unknown entries (Claude adds
 * `offline_access`, for instance) are ignored, and a request that names none
 * of ours gets all of them, which is what a client that sends no scope expects.
 */
export function grantScopes(requested: string | undefined): ScopeId[] {
  const asked = (requested ?? "").split(/\s+/).filter(isScope);
  return asked.length ? SCOPE_IDS.filter((s) => asked.includes(s)) : [...SCOPE_IDS];
}

/** A stored grant's scope string back to its ids. */
export const parseScope = (scope: string): ScopeId[] => scope.split(/\s+/).filter(isScope);
