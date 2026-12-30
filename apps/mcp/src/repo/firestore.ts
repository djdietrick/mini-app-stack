import { randomUUID } from "node:crypto";
import { Timestamp } from "@google-cloud/firestore";
import type { DocumentData, Firestore } from "@google-cloud/firestore";
import type { AuthCode, Grant, McpRepo, OAuthClient, StoredToken, TokenKind } from "./types.js";

/**
 * Cloud implementation.
 *
 *   mcp_oauth_clients/{uuid}         { name, redirectUris, createdAt }
 *   mcp_oauth_codes/{sha256 hex}     grant + { redirectUri, codeChallenge, expiresAt }
 *   mcp_oauth_tokens/{sha256 hex}    grant + { kind, expiresAt }
 *
 * The hash is the document id, so lookups are by id and need no index, and a
 * code or token can't exist twice. `expiresAt` is a Timestamp because the
 * collections' TTL policies (infra/terraform/modules/firestore) key on it;
 * TTL deletes lazily, so src/oauth still checks expiry on every read.
 *
 * takeCode/takeToken read and delete inside one transaction, which is what
 * makes a code single-use and a refresh token rotate. The callbacks only read
 * then delete, so Firestore's retry on contention is harmless.
 */
export function createFirestoreMcpRepo(db: Firestore, prefix = "mcp_"): McpRepo {
  const clients = db.collection(`${prefix}oauth_clients`);
  const codes = db.collection(`${prefix}oauth_codes`);
  const tokens = db.collection(`${prefix}oauth_tokens`);

  const grantOf = (d: DocumentData): Grant & { expiresAt: number } => ({
    clientId: d.clientId,
    userId: d.userId,
    email: d.email,
    displayName: d.displayName ?? null,
    scope: d.scope,
    expiresAt: (d.expiresAt as Timestamp).toMillis(),
  });

  const grantFields = (g: Grant) => ({
    clientId: g.clientId,
    userId: g.userId,
    email: g.email,
    displayName: g.displayName,
    scope: g.scope,
  });

  async function take(hash: string, kind: TokenKind): Promise<StoredToken | null> {
    const ref = tokens.doc(hash);
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const data = snap.data();
      if (!data || data.kind !== kind) return null;
      tx.delete(ref);
      return { ...grantOf(data), kind };
    });
  }

  return {
    async createClient({ name, redirectUris }) {
      const id = randomUUID();
      const createdAt = Timestamp.now();
      await clients.doc(id).create({ name, redirectUris, createdAt });
      return { id, name, redirectUris, createdAt: createdAt.toDate().toISOString() };
    },

    async getClient(id) {
      const snap = await clients.doc(id).get();
      const d = snap.data();
      if (!d) return null;
      return {
        id,
        name: d.name ?? null,
        redirectUris: d.redirectUris,
        createdAt: (d.createdAt as Timestamp).toDate().toISOString(),
      } satisfies OAuthClient;
    },

    async saveCode(hash, c: AuthCode) {
      await codes.doc(hash).create({
        ...grantFields(c),
        redirectUri: c.redirectUri,
        codeChallenge: c.codeChallenge,
        expiresAt: Timestamp.fromMillis(c.expiresAt),
      });
    },

    async takeCode(hash) {
      const ref = codes.doc(hash);
      return db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const d = snap.data();
        if (!d) return null;
        tx.delete(ref);
        return { ...grantOf(d), redirectUri: d.redirectUri, codeChallenge: d.codeChallenge };
      });
    },

    async saveTokens(g, list) {
      const batch = db.batch();
      for (const t of list) {
        batch.create(tokens.doc(t.hash), {
          ...grantFields(g),
          kind: t.kind,
          expiresAt: Timestamp.fromMillis(t.expiresAt),
          createdAt: Timestamp.now(),
        });
      }
      await batch.commit();
    },

    async getToken(hash, kind) {
      const d = (await tokens.doc(hash).get()).data();
      if (!d || d.kind !== kind) return null;
      return { ...grantOf(d), kind };
    },

    takeToken: take,

    // TTL policies do this in the cloud.
    purgeExpired: async () => 0,

    close: () => db.terminate(),
  };
}
