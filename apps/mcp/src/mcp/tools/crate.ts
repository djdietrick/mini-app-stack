import type { QueueRow } from "@stack/crate/domain/types";
import type { NormalizedAlbum, SearchResponse } from "@stack/crate/domain/itunes";
import { z } from "zod";
import { defineTool } from "../tool.js";
import { albumScore } from "./match.js";

/**
 * Crate's tools. Every one goes through Crate's own routes (see apps.ts), so
 * the queue rules (no duplicates, ratings 1–5) are Crate's, not repeated here.
 */

const STATUS = z.enum(["queued", "listened", "skipped"]);

const albumOut = (a: NormalizedAlbum) => ({
  providerAlbumId: a.providerAlbumId,
  title: a.title,
  artist: a.artist,
  year: a.year,
  genre: a.genre,
  appleMusicUrl: a.appleMusicUrl,
});

const queueOut = (r: QueueRow) => ({
  queueId: r.id,
  status: r.status,
  title: r.title,
  artist: r.artist,
  year: r.release_year,
  genre: r.genre,
  rating: r.rating,
  addedAt: r.added_at,
  listenedAt: r.listened_at,
});

export const crateTools = [
  defineTool({
    name: "crate_search_albums",
    title: "Search albums for Crate",
    description:
      "Search the Apple Music catalogue (the source Crate uses) for albums and artists. Use it to find the exact album before adding it, or when crate_add_album reports no confident match.",
    scope: "crate",
    input: z.object({
      query: z.string().min(1).max(200).describe("Artist and/or album title"),
      limit: z.number().int().min(1).max(25).default(10),
    }),
    annotations: { readOnlyHint: true, openWorldHint: true },
    async run({ apps }, { query, limit }) {
      const res = await apps.crate.call<SearchResponse>("GET", "/search", { query: { q: query } });
      return {
        albums: res.albums.slice(0, limit).map(albumOut),
        artists: res.artists.slice(0, 5).map((a) => ({ name: a.name, genre: a.genre })),
      };
    },
  }),

  defineTool({
    name: "crate_add_album",
    title: "Add an album to Crate",
    description:
      "Add an album to the user's Crate listening queue, by artist and title. The album is looked up in Apple Music; pass providerAlbumId (from crate_search_albums) to pick an exact edition. Adding an album that is already in the queue changes nothing and says so. If no result clearly matches, nothing is added and the closest candidates come back.",
    scope: "crate",
    input: z.object({
      artist: z.string().min(1).max(200),
      title: z.string().min(1).max(300),
      year: z.number().int().min(1900).max(2100).optional().describe("Release year, to tell editions apart"),
      providerAlbumId: z.string().regex(/^\d+$/).optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async run({ apps }, want) {
      const search = (q: string) =>
        apps.crate.call<SearchResponse>("GET", "/search", { query: { q } }).then((r) => r.albums);

      let candidates = await search(`${want.artist} ${want.title}`);
      let pick = choose(candidates);
      if (!pick) {
        // iTunes search can miss on artist + title together; the title alone often hits.
        candidates = [...candidates, ...(await search(want.title))];
        pick = choose(candidates);
      }

      function choose(list: NormalizedAlbum[]): NormalizedAlbum | null {
        if (want.providerAlbumId) {
          return list.find((a) => a.providerAlbumId === want.providerAlbumId) ?? null;
        }
        let best: NormalizedAlbum | null = null;
        let bestScore = 0;
        for (const a of list) {
          const s = albumScore(want, a);
          if (s > bestScore) [best, bestScore] = [a, s];
        }
        return best;
      }

      if (!pick) {
        const seen = new Set<string>();
        return {
          added: false,
          reason: "no_match",
          candidates: candidates
            .filter((a) => !seen.has(a.providerAlbumId) && seen.add(a.providerAlbumId))
            .slice(0, 5)
            .map(albumOut),
        };
      }

      const { queued } = await apps.crate.call<{ queued: boolean }>("POST", "/queue", {
        body: {
          providerAlbumId: pick.providerAlbumId,
          providerArtistId: pick.providerArtistId,
          title: pick.title,
          artist: pick.artist,
          year: pick.year,
          artworkUrl: pick.artworkUrl,
          appleMusicUrl: pick.appleMusicUrl,
          genre: pick.genre,
        },
      });
      return { added: queued, alreadyInCrate: !queued, album: albumOut(pick) };
    },
  }),

  defineTool({
    name: "crate_list_queue",
    title: "List Crate albums",
    description:
      "List albums in the user's Crate, newest first. Defaults to albums still waiting to be listened to. Each item has a queueId for crate_update_album and crate_remove_album.",
    scope: "crate",
    input: z.object({
      status: STATUS.default("queued"),
      genre: z.string().max(100).optional(),
      limit: z.number().int().min(1).max(200).default(50),
    }),
    annotations: { readOnlyHint: true },
    async run({ apps }, { status, genre, limit }) {
      const rows = await apps.crate.call<QueueRow[]>("GET", "/queue", { query: { status } });
      const filtered = genre
        ? rows.filter((r) => r.genre?.toLowerCase() === genre.toLowerCase())
        : rows;
      return { total: filtered.length, albums: filtered.slice(0, limit).map(queueOut) };
    },
  }),

  defineTool({
    name: "crate_update_album",
    title: "Mark or rate a Crate album",
    description:
      "Mark an album in Crate as listened or skipped, put it back in the queue, and/or rate it 1–5 (null clears the rating). Get the queueId from crate_list_queue.",
    scope: "crate",
    input: z
      .object({
        queueId: z.string().uuid(),
        status: STATUS.optional(),
        rating: z.number().int().min(1).max(5).nullable().optional(),
      })
      .refine((v) => v.status !== undefined || v.rating !== undefined, {
        message: "give a status, a rating, or both",
      }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    async run({ apps }, { queueId, status, rating }) {
      const params = { id: queueId };
      if (status) {
        const action = { listened: "listened", skipped: "skip", queued: "requeue" }[status];
        await apps.crate.call("POST", `/queue/:id/${action}`, { params });
      }
      if (rating !== undefined) {
        await apps.crate.call("POST", "/queue/:id/rating", { params, body: { rating } });
      }
      return { ok: true, queueId, status: status ?? null, rating: rating ?? null };
    },
  }),

  defineTool({
    name: "crate_remove_album",
    title: "Remove an album from Crate",
    description:
      "Remove an album from the user's Crate entirely, including its rating. To just skip it, use crate_update_album with status skipped instead.",
    scope: "crate",
    input: z.object({ queueId: z.string().uuid() }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    async run({ apps }, { queueId }) {
      await apps.crate.call("DELETE", "/queue/:id", { params: { id: queueId } });
      return { ok: true, removed: queueId };
    },
  }),
];
