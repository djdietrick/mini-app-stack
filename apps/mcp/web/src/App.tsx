import { useEffect, useState } from "react";
import { useAuth } from "@stack/auth-ui";

/**
 * The OAuth consent screen (/oauth/authorize). Claude opens it with the
 * authorization request in the query string; the server checks the request
 * (GET /api/oauth/request) and, on Allow, mints a code and says where to send
 * the browser (POST /api/oauth/approve). This page never builds a redirect
 * URL itself, so it can only ever send someone back to a redirect the server
 * has already checked.
 */

interface ConsentRequest {
  clientName: string | null;
  redirectHost: string;
  scopes: { id: string; label: string }[];
  user: { email: string; displayName: string | null };
}

const ERRORS: Record<string, string> = {
  invalid_client: "This connection request comes from an app this server doesn't know. Start again from Claude's connector settings.",
  invalid_redirect_uri: "This request would send you somewhere other than Claude, so it was stopped.",
  invalid_request: "This connection link is incomplete. Start again from Claude's connector settings.",
  invalid_target: "This request is for a different server.",
};

function errorText(body: unknown): string {
  const code = (body as { error?: unknown } | null)?.error;
  return (typeof code === "string" && ERRORS[code]) || "Something went wrong. Start again from Claude's connector settings.";
}

export function App() {
  const params = new URLSearchParams(window.location.search);
  const isAuthorize = window.location.pathname === "/oauth/authorize" && params.has("client_id");
  const { logout } = useAuth();

  const [request, setRequest] = useState<ConsentRequest | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!isAuthorize) return;
    fetch(`/api/oauth/request?${params.toString()}`, { credentials: "include" })
      .then(async (res) => {
        const body = await res.json().catch(() => null);
        if (res.ok) setRequest(body as ConsentRequest);
        else setError(errorText(body));
      })
      .catch(() => setError("Couldn't reach the server. Check your connection and reload."));
    // The query string is fixed for the life of the page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function decide(decision: "allow" | "deny") {
    setBusy(true);
    try {
      const res = await fetch("/api/oauth/approve", {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...Object.fromEntries(params), decision }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setError(errorText(body));
        setBusy(false);
        return;
      }
      window.location.assign((body as { redirectTo: string }).redirectTo);
    } catch {
      setError("Couldn't reach the server. Check your connection and try again.");
      setBusy(false);
    }
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center px-5 py-10">
      <div className="rounded-2xl border border-neutral-800 bg-neutral-900 p-6 shadow-xl">
        {!isAuthorize ? (
          <>
            <h1 className="text-xl font-semibold">Claude connector</h1>
            <p className="mt-3 text-neutral-400">
              This server lets Claude use your apps. Add it in Claude under Settings, Connectors, with
              this page's address followed by <code className="text-neutral-200">/mcp</code>.
            </p>
          </>
        ) : error ? (
          <>
            <h1 className="text-xl font-semibold">Can't connect</h1>
            <p className="mt-3 text-neutral-300">{error}</p>
          </>
        ) : !request ? (
          <p className="text-neutral-400">Checking the request…</p>
        ) : (
          <>
            <h1 className="text-xl font-semibold">
              Let {request.clientName ?? "Claude"} use your apps?
            </h1>
            <p className="mt-2 text-sm text-neutral-400">
              Signed in as {request.user.displayName ?? request.user.email}.{" "}
              <button className="underline hover:text-neutral-200" onClick={() => void logout()}>
                Not you?
              </button>
            </p>

            <p className="mt-5 text-sm font-medium text-neutral-300">It will be able to:</p>
            <ul className="mt-2 space-y-2">
              {request.scopes.map((s) => (
                <li key={s.id} className="flex gap-2 text-neutral-100">
                  <span aria-hidden className="text-amber-400">•</span>
                  {s.label}
                </li>
              ))}
            </ul>

            <p className="mt-5 text-sm text-neutral-400">
              After you choose, you go back to <span className="text-neutral-200">{request.redirectHost}</span>.
              You can disconnect it any time in Claude's settings.
            </p>

            <div className="mt-6 flex gap-3">
              <button
                className="flex-1 rounded-xl bg-amber-400 px-4 py-3 font-semibold text-neutral-950 disabled:opacity-60"
                disabled={busy}
                onClick={() => void decide("allow")}
              >
                Allow
              </button>
              <button
                className="flex-1 rounded-xl border border-neutral-700 px-4 py-3 font-semibold text-neutral-200 disabled:opacity-60"
                disabled={busy}
                onClick={() => void decide("deny")}
              >
                Deny
              </button>
            </div>
          </>
        )}
      </div>
    </main>
  );
}
