/**
 * Name matching for tools that take what a person said ("the new Beyoncé
 * album", "out of eggs") rather than an id. Pure, so it is unit-tested.
 */

/** Lowercase, accents and punctuation off, "&" as "and", spaces collapsed. */
export function normalize(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

/** An album title without its edition: "Blue (Deluxe Edition) [Remastered]" → "blue". */
export function baseTitle(title: string): string {
  return normalize(title.replace(/\s*[([][^)\]]*[)\]]/g, " ").replace(/\s+-\s+(single|ep)$/i, ""));
}

export interface AlbumCandidate {
  title: string;
  artist: string;
  year: number | null;
}

/**
 * Scores how well a search result fits a requested artist and title. 0 means
 * "not this album". The artist has to match; the title has to match at least
 * on its base; an exact title, a plain edition and the right year rank higher.
 */
export function albumScore(want: { artist: string; title: string; year?: number }, c: AlbumCandidate) {
  const wantArtist = normalize(want.artist);
  const haveArtist = normalize(c.artist);
  const artistOk =
    wantArtist === haveArtist ||
    (wantArtist.length >= 3 && haveArtist.includes(wantArtist)) ||
    (haveArtist.length >= 3 && wantArtist.includes(haveArtist));
  if (!artistOk) return 0;

  const wantTitle = normalize(want.title);
  const wantBase = baseTitle(want.title);
  const haveTitle = normalize(c.title);
  const haveBase = baseTitle(c.title);

  let score: number;
  if (haveTitle === wantTitle) score = 4;
  else if (haveBase === wantBase) score = 3;
  else if (wantBase.length >= 3 && (haveBase.startsWith(wantBase) || wantBase.startsWith(haveBase))) score = 1;
  else return 0;

  if (haveBase === haveTitle) score += 0.5; // the plain edition over a deluxe one
  if (want.year && c.year === want.year) score += 1;
  if (wantArtist === haveArtist) score += 0.5;
  return score;
}

/** Pantry item names: singular and plural, case and spacing don't matter. */
export function itemKey(name: string): string {
  const n = normalize(name);
  if (n.endsWith("ies") && n.length > 4) return `${n.slice(0, -3)}y`;
  if (/(ch|sh|ss|x|o)es$/.test(n)) return n.slice(0, -2);
  if (n.endsWith("s") && !n.endsWith("ss") && n.length > 3) return n.slice(0, -1);
  return n;
}

/**
 * Finds the item a name refers to: an exact (case-insensitive) name first,
 * then the same name singular or plural. More than one candidate is ambiguous.
 */
export function findByName<T extends { name: string }>(
  items: readonly T[],
  name: string,
): { match: T } | { ambiguous: T[] } | null {
  const exact = items.filter((i) => normalize(i.name) === normalize(name));
  if (exact.length === 1) return { match: exact[0] };
  if (exact.length > 1) return { ambiguous: exact };
  const loose = items.filter((i) => itemKey(i.name) === itemKey(name));
  if (loose.length === 1) return { match: loose[0] };
  if (loose.length > 1) return { ambiguous: loose };
  return null;
}
