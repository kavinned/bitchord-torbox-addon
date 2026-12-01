const AUDIO_EXT = new Set([
  "flac",
]);

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

/** `"1-02 Song_Name.m4a"` → `"Song Name"`. */
export function parseTitle(shortName: string): string {
  const dot = shortName.lastIndexOf(".");
  let base = dot > 0 ? shortName.slice(0, dot) : shortName;
  base = base.replace(/_/g, " ");
  // Two passes: "1-02" needs a disc prefix and a track number stripped.
  for (let i = 0; i < 2; i++) {
    base = base
      .replace(/^\s*\d{1,3}\s*[-.]\s*/, "")
      .replace(/^\s*\d{1,3}\s+/, "");
  }
  return base.trim();
}

/** TorBox has no artist field; the album name is `"Artist - Album (year) [...]"`. */
export function parseArtist(torrentName: string): string {
  const sep = torrentName.indexOf(" - ");
  if (sep > 0) return torrentName.slice(0, sep).trim();
  return torrentName.replace(/\s*[\[(].*$/, "").trim();
}

export interface FlacInfo {
  seconds: number;
  sampleRate: number;
  bitDepth: number;
}

/**
 * Duration, sample rate, and bit depth of a FLAC stream from the first 26 bytes.
 *
 * STREAMINFO is always the first metadata block, and its sample rate (20 bits),
 * channels-1 (3 bits), bits-per-sample-1 (5 bits), and total samples (36 bits)
 * sit packed at bytes 18..25. Returns null rather than throwing: a file that
 * does not open with `fLaC` is not one this index can describe.
 */
export function parseFlacInfo(head: Uint8Array): FlacInfo | null {
  if (head.length < 26) return null;
  if (head[0] !== 0x66 || head[1] !== 0x4c || head[2] !== 0x61 || head[3] !== 0x43) return null;
  if ((head[4] & 0x7f) !== 0) return null; // first block is not STREAMINFO
  const sampleRate = (head[18] << 12) | (head[19] << 4) | (head[20] >> 4);
  // After the 20-bit rate come channels-1 (3 bits) and bits-per-sample-1
  // (5 bits, straddling byte 20 bit 0 and byte 21 high nibble), so the 36-bit
  // sample count starts at byte 21's low nibble.
  const bitDepth = (((head[20] & 0x01) << 4) | (head[21] >> 4)) + 1;
  const total =
    (head[21] & 0x0f) * 2 ** 32 +
    head[22] * 2 ** 24 +
    head[23] * 2 ** 16 +
    head[24] * 2 ** 8 +
    head[25];
  if (!sampleRate || !total) return null;
  return { seconds: Math.round(total / sampleRate), sampleRate, bitDepth };
}

/** Seconds of audio in a FLAC stream, from the first 26 bytes of the file. */
export function flacSeconds(head: Uint8Array): number | null {
  return parseFlacInfo(head)?.seconds ?? null;
}

/** True when bit depth or sample rate exceeds CD quality (16-bit / 48 kHz). */
export function isHiRes(
  sampleRate: number | null | undefined,
  bitDepth: number | null | undefined,
): boolean {
  return (bitDepth != null && bitDepth >= 24) || (sampleRate != null && sampleRate > 48000);
}

/**
 * The duration to hand the client, or nothing.
 *
 * The column holds -1 for a file the prober could not reach, so the cron stops
 * asking for it every tick. That sentinel is internal: the app compares a
 * candidate's length against the playing track's, and -1 would be compared too.
 */
export function publicDuration(seconds: number | null | undefined): number | undefined {
  return seconds !== null && seconds !== undefined && seconds > 0 ? seconds : undefined;
}

/**
 * The index is lossless only: a 320kbps MP3 is what JioSaavn already answers
 * with, so indexing one here buys nothing and costs a round trip. Extension
 * rather than mimetype, because TorBox reports `application/octet-stream` for
 * some of these.
 */
export function isFlac(shortName: string): boolean {
  return AUDIO_EXT.has(extensionOf(shortName));
}

function tokenize(s: string): string[] {
  return s
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length >= 2);
}

/**
 * An FTS5 MATCH expression, or null when the query has nothing to look for.
 *
 * Split on anything that is not a letter or digit, because that is exactly what
 * `unicode61` does to the indexed text: `"Re-Up"` is indexed as `re`, `up`. A
 * query that kept the hyphen (`reup`) would match nothing.
 */
export function buildMatchQuery(q: string): string | null {
  const tokens = tokenize(q);
  if (tokens.length === 0) return null;
  return tokens.map((t) => `"${t}"*`).join(" OR ");
}

/**
 * Ordered FTS5 MATCH expressions from tightest to broadest, deduplicated.
 *
 * 1. When BitChord passes `title` + `artist`, match core title tokens in `title`
 *    (stripping bracketed packaging like `(From "...")` when words remain outside)
 *    and any artist token in `artist` (multi-artist credits vs single-artist torrents).
 * 2. All tokens from `q` (FTS5 implicit AND), so multi-word queries don't let a
 *    single popular artist word fill `LIMIT 10`.
 * 3. Any token from `q` (OR), preserving recall on loose matches.
 */
export function buildSearchQueries(q: string, title = "", artist = ""): string[] {
  const queries: string[] = [];
  const push = (expr: string | null) => {
    if (expr && !queries.includes(expr)) queries.push(expr);
  };

  const coreTitle = tokenize(title.replace(/\([^)]*\)|\[[^\]]*\]/g, " "));
  const titleTokens = coreTitle.length > 0 ? coreTitle : tokenize(title);
  const artistTokens = tokenize(artist);
  if (titleTokens.length > 0 && artistTokens.length > 0) {
    const tExpr = titleTokens.map((t) => `"${t}"*`).join(" ");
    const aExpr = artistTokens.map((t) => `"${t}"*`).join(" OR ");
    push(`title : (${tExpr}) AND artist : (${aExpr})`);
  }

  const qTokens = tokenize(q);
  if (qTokens.length > 0) {
    push(qTokens.map((t) => `"${t}"*`).join(" "));
    push(qTokens.map((t) => `"${t}"*`).join(" OR "));
  }
  return queries;
}
