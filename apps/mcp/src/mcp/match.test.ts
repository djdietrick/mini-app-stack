import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { albumScore, baseTitle, findByName, itemKey, normalize } from "./tools/match.js";
import { impliedStatus } from "./tools/pantry.js";

describe("normalize", () => {
  it("drops case, accents, punctuation and treats & as and", () => {
    assert.equal(normalize("  Beyoncé & Jay-Z!! "), "beyonce and jay z");
  });
  it("strips editions from titles", () => {
    assert.equal(baseTitle("Blue (Deluxe Edition) [2021 Remaster]"), "blue");
    assert.equal(baseTitle("Midnights - EP"), "midnights");
  });
});

describe("albumScore", () => {
  const want = { artist: "Joni Mitchell", title: "Blue" };
  it("requires the artist", () => {
    assert.equal(albumScore(want, { artist: "Blue Oyster Cult", title: "Blue", year: 1972 }), 0);
  });
  it("prefers the exact title and the plain edition", () => {
    const plain = albumScore(want, { artist: "Joni Mitchell", title: "Blue", year: 1971 });
    const deluxe = albumScore(want, { artist: "Joni Mitchell", title: "Blue (Deluxe)", year: 1971 });
    const other = albumScore(want, { artist: "Joni Mitchell", title: "Court and Spark", year: 1974 });
    assert.ok(plain > deluxe && deluxe > 0);
    assert.equal(other, 0);
  });
  it("uses the year to break ties", () => {
    const a = albumScore({ ...want, year: 2021 }, { artist: "Joni Mitchell", title: "Blue", year: 2021 });
    const b = albumScore({ ...want, year: 2021 }, { artist: "Joni Mitchell", title: "Blue", year: 1971 });
    assert.ok(a > b);
  });
});

describe("findByName", () => {
  const items = [{ name: "Eggs" }, { name: "Paper Towels" }, { name: "Berries" }, { name: "Box" }];
  it("matches case-insensitively, then singular or plural", () => {
    assert.deepEqual(findByName(items, "eggs"), { match: items[0] });
    assert.deepEqual(findByName(items, "egg"), { match: items[0] });
    assert.deepEqual(findByName(items, "paper towel"), { match: items[1] });
    assert.deepEqual(findByName(items, "berry"), { match: items[2] });
    assert.deepEqual(findByName(items, "boxes"), { match: items[3] });
    assert.equal(findByName(items, "milk"), null);
  });
  it("reports ambiguity rather than guessing", () => {
    const dupes = [{ name: "Apple" }, { name: "Apples" }];
    assert.deepEqual(findByName(dupes, "apple"), { match: dupes[0] });
    assert.deepEqual(findByName([{ name: "Lime" }, { name: "Limes" }], "lime "), {
      match: { name: "Lime" },
    });
    assert.deepEqual(findByName([{ name: "Pears" }, { name: "PEAR" }, { name: "pear" }], "pear"), {
      ambiguous: [{ name: "PEAR" }, { name: "pear" }],
    });
    assert.deepEqual(findByName([{ name: "Pear" }, { name: "Pears" }], "pear's"), null);
  });
  it("keeps short words whole", () => {
    assert.equal(itemKey("gas"), "gas");
    assert.equal(itemKey("glass"), "glass");
  });
});

describe("impliedStatus", () => {
  it("follows an explicit status", () => {
    assert.equal(impliedStatus("stocked", { quantity: 3, status: "low" }), "low");
  });
  it("marks none left as out and some of something out as stocked", () => {
    assert.equal(impliedStatus("stocked", { quantity: 0 }), "out");
    assert.equal(impliedStatus("out", { quantity: 2 }), "stocked");
    assert.equal(impliedStatus(null, { quantity: 1 }), "stocked");
  });
  it("never guesses low", () => {
    assert.equal(impliedStatus("low", { quantity: 1 }), undefined);
    assert.equal(impliedStatus("stocked", {}), undefined);
  });
});
