import type {
  ItemRow,
  ItemStatus,
  ListDetail,
  ListSummaryRow,
  TagRow,
} from "@stack/pantry/domain/types";
import { z } from "zod";
import type { AppCaller } from "../apps.js";
import { defineTool } from "../tool.js";
import { findByName } from "./match.js";

/**
 * Pantry's tools. Everything acts on the caller's active household, which
 * Pantry's own resolveScope picks, exactly as in the app. Items are addressed
 * by name, because that is how people talk about them: "we're out of eggs".
 */

const STATUS = z.enum(["stocked", "low", "out"]);

async function loadItems(pantry: AppCaller) {
  const [items, tags] = await Promise.all([
    pantry.call<ItemRow[]>("GET", "/items"),
    pantry.call<TagRow[]>("GET", "/tags"),
  ]);
  const tagName = new Map(tags.map((t) => [t.id, t.name]));
  return { items, tagName };
}

const itemOut = (i: ItemRow, tagName?: Map<string, string>) => ({
  id: i.id,
  name: i.name,
  quantity: i.quantity,
  size: i.size,
  status: i.status,
  notes: i.notes,
  ...(tagName ? { tags: i.tag_ids.map((id) => tagName.get(id)).filter(Boolean) } : {}),
});

/**
 * The status a change implies when it doesn't say: none left means out, and
 * having some of something that was out means it's stocked again. "Low"
 * is never guessed; it has to be said.
 */
export function impliedStatus(
  current: ItemStatus | null,
  change: { quantity?: number; status?: ItemStatus },
): ItemStatus | undefined {
  if (change.status) return change.status;
  if (change.quantity === undefined) return undefined;
  if (change.quantity === 0) return "out";
  if (current === "out" || current === null) return "stocked";
  return undefined;
}

const change = z.object({
  name: z.string().min(1).max(200).describe("Item name as the user said it; matched case-insensitively, singular or plural"),
  quantity: z.number().int().min(0).optional().describe("How many there are now (not how many to add)"),
  status: STATUS.optional(),
  size: z.string().max(80).nullable().optional().describe('Package size, e.g. "1 gal"'),
  notes: z.string().max(2000).nullable().optional(),
});

export const pantryTools = [
  defineTool({
    name: "pantry_list_items",
    title: "List Pantry items",
    description:
      "List what is in the user's Pantry (their active household): each item's quantity, status (stocked, low or out), size, notes and tags. Filter by status or by a word in the name.",
    scope: "pantry",
    input: z.object({
      status: STATUS.optional(),
      query: z.string().max(200).optional().describe("Only items whose name contains this"),
    }),
    annotations: { readOnlyHint: true },
    async run({ apps }, { status, query }) {
      const { items, tagName } = await loadItems(apps.pantry);
      const q = query?.toLowerCase();
      const shown = items.filter(
        (i) => (!status || i.status === status) && (!q || i.name.toLowerCase().includes(q)),
      );
      return { total: shown.length, items: shown.map((i) => itemOut(i, tagName)) };
    },
  }),

  defineTool({
    name: "pantry_update_items",
    title: "Update Pantry items",
    description:
      "Record what the user has, by item name: set the current quantity, status, size or notes for one or more items at once. Quantity is the new total, not an amount to add. If status isn't given, a quantity of 0 marks the item out, and any quantity of an item that was out marks it stocked. Items that don't exist yet are created unless createMissing is false. Each change reports updated, created, not_found or ambiguous.",
    scope: "pantry",
    input: z.object({
      changes: z.array(change).min(1).max(50),
      createMissing: z.boolean().default(true),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    async run({ apps }, { changes, createMissing }) {
      const { items } = await loadItems(apps.pantry);
      const results = [];

      for (const c of changes) {
        const found = findByName(items, c.name);

        if (found && "ambiguous" in found) {
          results.push({ name: c.name, action: "ambiguous", matches: found.ambiguous.map((i) => i.name) });
          continue;
        }

        if (found) {
          const item = found.match;
          const status = impliedStatus(item.status, c);
          const patch = {
            ...(c.quantity !== undefined ? { quantity: c.quantity } : {}),
            ...(status ? { status } : {}),
            ...(c.size !== undefined ? { size: c.size } : {}),
            ...(c.notes !== undefined ? { notes: c.notes } : {}),
          };
          if (Object.keys(patch).length) {
            await apps.pantry.call("PATCH", "/items/:id", { params: { id: item.id }, body: patch });
            Object.assign(item, patch);
          }
          results.push({ name: c.name, action: "updated", item: itemOut(item) });
          continue;
        }

        if (!createMissing) {
          results.push({ name: c.name, action: "not_found" });
          continue;
        }

        const body = {
          name: c.name.trim(),
          quantity: c.quantity ?? 1,
          status: impliedStatus(null, { quantity: c.quantity ?? 1, status: c.status }),
          size: c.size ?? null,
          notes: c.notes ?? null,
        };
        const { id } = await apps.pantry.call<{ id: string }>("POST", "/items", { body });
        const created: ItemRow = {
          id,
          name: body.name,
          quantity: body.quantity,
          size: body.size,
          status: body.status ?? "stocked",
          notes: body.notes,
          updated_at: new Date().toISOString(),
          tag_ids: [],
        };
        items.push(created); // so a second mention in the same call finds it
        results.push({ name: c.name, action: "created", item: itemOut(created) });
      }

      return { results };
    },
  }),

  defineTool({
    name: "pantry_remove_items",
    title: "Remove Pantry items",
    description:
      "Delete items from the user's Pantry by name, for things they no longer keep at all. For something that has just run out, use pantry_update_items with status out instead.",
    scope: "pantry",
    input: z.object({ names: z.array(z.string().min(1).max(200)).min(1).max(50) }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    async run({ apps }, { names }) {
      const { items } = await loadItems(apps.pantry);
      const results = [];
      for (const name of names) {
        const found = findByName(items, name);
        if (!found) results.push({ name, action: "not_found" });
        else if ("ambiguous" in found) {
          results.push({ name, action: "ambiguous", matches: found.ambiguous.map((i) => i.name) });
        } else {
          await apps.pantry.call("DELETE", "/items/:id", { params: { id: found.match.id } });
          items.splice(items.indexOf(found.match), 1);
          results.push({ name, action: "removed", item: found.match.name });
        }
      }
      return { results };
    },
  }),

  defineTool({
    name: "pantry_get_grocery_list",
    title: "Show the grocery list",
    description:
      "Show the user's current (most recent active) Pantry grocery list, with what has been checked off. Returns list: null when there is no active list.",
    scope: "pantry",
    input: z.object({}),
    annotations: { readOnlyHint: true },
    async run({ apps }) {
      const active = await activeList(apps.pantry);
      if (!active) return { list: null };
      const list = await apps.pantry.call<ListDetail>("GET", "/lists/:id", { params: { id: active.id } });
      return { list: listOut(list) };
    },
  }),

  defineTool({
    name: "pantry_add_to_grocery_list",
    title: "Add to the grocery list",
    description:
      "Add items to the user's current Pantry grocery list, starting a new list if there is no active one. Names that match a Pantry item are linked to it, so finishing the shopping trip in Pantry restocks that item; other names are added as one-off entries.",
    scope: "pantry",
    input: z.object({
      items: z
        .array(z.object({ name: z.string().min(1).max(200), quantity: z.number().int().min(1).default(1) }))
        .min(1)
        .max(50),
      listName: z.string().min(1).max(120).optional().describe("Name for a new list, if one is started"),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    async run({ apps }, { items: wanted, listName }) {
      const pantry = apps.pantry;
      let active = await activeList(pantry);
      let startedNewList = false;
      if (!active) {
        const { id } = await pantry.call<{ id: string }>("POST", "/lists", {
          body: { ...(listName ? { name: listName } : {}), itemIds: [], extras: [] },
        });
        active = { id };
        startedNewList = true;
      }

      const { items } = await loadItems(pantry);
      const added = [];
      for (const w of wanted) {
        const found = findByName(items, w.name);
        const item = found && "match" in found ? found.match : null;
        await pantry.call("POST", "/lists/:id/items", {
          params: { id: active.id },
          body: item ? { itemId: item.id, quantity: w.quantity } : { name: w.name.trim(), quantity: w.quantity },
        });
        added.push({ name: item?.name ?? w.name.trim(), quantity: w.quantity, linkedToPantryItem: !!item });
      }

      const list = await pantry.call<ListDetail>("GET", "/lists/:id", { params: { id: active.id } });
      return { startedNewList, added, list: listOut(list) };
    },
  }),
];

async function activeList(pantry: AppCaller): Promise<{ id: string } | null> {
  const lists = await pantry.call<ListSummaryRow[]>("GET", "/lists");
  // Newest first, as Pantry returns them.
  return lists.find((l) => l.status === "active") ?? null;
}

const listOut = (l: ListDetail) => ({
  id: l.id,
  name: l.name,
  createdAt: l.created_at,
  items: l.items.map((i) => ({
    name: i.name_snapshot,
    quantity: i.quantity,
    checkedOff: i.checked_off,
    linkedToPantryItem: i.item_id !== null,
  })),
});
