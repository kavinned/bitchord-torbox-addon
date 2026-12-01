/**
 * FLAC metadata backfill (duration, sample_rate, bit_depth), run from a laptop
 * rather than the Worker.
 *
 * Batches of 100: mint the links, fetch the FLAC headers 8 at a time, write the
 * UPDATEs, apply them, then read the count back before starting the next batch.
 * A bad batch can only be 100 rows.
 *
 * Two hosts, two rules. TorBox's API allows 300/min per key (only ~240 is safe
 * in practice), so mints are paced start-to-start at 250 ms and pause globally
 * on any 429. Each minted link chains immediately into its 8 KB CDN range read.
 * Both carry timeouts so one dead socket cannot block the batch forever.
 *
 * Usage: bun scripts/backfill.ts <rows.json> [from] [take]
 */
import { existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseFlacInfo, type FlacInfo } from "../src/tracks";

const KEY = process.env.TORBOX_KEY;
if (!KEY) throw new Error("TORBOX_KEY is not set");

const BATCH = 100;
const MINT_GAP_MS = 250;
const FETCH_WIDTH = 8;
const ROOT = join(import.meta.dir, "..");
const TMP_DIR = join(tmpdir(), "bitchord-backfill");
mkdirSync(TMP_DIR, { recursive: true });
const CONFIG_ARGS = existsSync(join(ROOT, "wrangler.local.toml"))
  ? ["--config", "wrangler.local.toml"]
  : [];

let pauseUntil = 0;

type Row = { torrent_id: number; file_id: number };
type Result = { row: Row; info: FlacInfo | null; why: string };

const all = (await Bun.file(process.argv[2]).json()) as Row[];
const from = Number(process.argv[3] ?? 0);
const take = Number(process.argv[4] ?? all.length - from);
const rows = all.slice(from, from + take);
console.log(`${rows.length} rows to fill, ${Math.ceil(rows.length / BATCH)} batches`);

async function mint(row: Row): Promise<{ row: Row; link: string | null; why: string }> {
  const url = new URL("https://api.torbox.app/v1/api/torrents/requestdl");
  url.searchParams.set("token", KEY!);
  url.searchParams.set("torrent_id", String(row.torrent_id));
  url.searchParams.set("file_id", String(row.file_id));
  url.searchParams.set("redirect", "false");

  for (let attempt = 0; attempt < 6; attempt++) {
    const wait = pauseUntil - Date.now();
    if (wait > 0) await Bun.sleep(wait);
    let res: Response;
    try {
      res = await fetch(url, {
        headers: { Authorization: `Bearer ${KEY}` },
        signal: AbortSignal.timeout(20_000),
      });
    } catch (e) {
      return { row, link: null, why: `mint threw: ${(e as Error).message}` };
    }
    if (res.status === 429) {
      const waitMs = (Number(res.headers.get("retry-after") ?? 60) + 2) * 1000;
      pauseUntil = Math.max(pauseUntil, Date.now() + waitMs);
      await Bun.sleep(waitMs);
      continue;
    }
    if (!res.ok) return { row, link: null, why: `mint ${res.status}` };
    const body = (await res.json()) as { success?: boolean; data?: string };
    if (body.success !== true || typeof body.data !== "string") {
      return { row, link: null, why: "mint no-data" };
    }
    return { row, link: body.data, why: "" };
  }
  return { row, link: null, why: "mint 429-exhausted" };
}

async function probeOf(m: { row: Row; link: string | null; why: string }): Promise<Result> {
  if (!m.link) return { row: m.row, info: null, why: m.why };
  try {
    const res = await fetch(m.link, {
      headers: { Authorization: `Bearer ${KEY}`, Range: "bytes=0-8191" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return { row: m.row, info: null, why: `range ${res.status}` };
    const info = parseFlacInfo(new Uint8Array(await res.arrayBuffer()));
    return { row: m.row, info, why: info === null ? "not-flac" : "" };
  } catch (e) {
    return { row: m.row, info: null, why: `fetch threw: ${(e as Error).message}` };
  }
}

/** Runs one wrangler call and returns its parsed payload (`meta` carries the counts). */
async function d1(args: string[]): Promise<any> {
  const cmd =
    process.platform === "win32"
      ? ["cmd", "/c", "bunx", "wrangler", "d1", "execute", "bitchord-addon", "--remote", "--json", ...CONFIG_ARGS, ...args]
      : ["bunx", "wrangler", "d1", "execute", "bitchord-addon", "--remote", "--json", ...CONFIG_ARGS, ...args];
  const proc = Bun.spawn(cmd, {
    stdout: "pipe",
    stderr: "ignore",
    cwd: ROOT,
  });
  const text = await new Response(proc.stdout).text();
  await proc.exited;
  const start = text.indexOf("[");
  if (start < 0) throw new Error(`unparseable: ${text.slice(0, 160)}`);
  return JSON.parse(text.slice(start))[0];
}

const reasons = new Map<string, number>();

for (let start = 0; start < rows.length; start += BATCH) {
  const slice = rows.slice(start, start + BATCH);
  const batch = start / BATCH;

  const mintJobs: Promise<{ row: Row; link: string | null; why: string }>[] = [];
  for (const row of slice) {
    const wait = pauseUntil - Date.now();
    if (wait > 0) await Bun.sleep(wait);
    mintJobs.push(mint(row));
    await Bun.sleep(MINT_GAP_MS);
  }
  const minted = await Promise.all(mintJobs);

  const results: Result[] = [];
  for (let i = 0; i < minted.length; i += FETCH_WIDTH) {
    results.push(...(await Promise.all(minted.slice(i, i + FETCH_WIDTH).map(probeOf))));
  }

  for (const r of results) {
    const key = r.why || "ok";
    reasons.set(key, (reasons.get(key) ?? 0) + 1);
  }

  const updates = results
    .filter((r): r is Result & { info: FlacInfo } => r.info !== null)
    .map(
      (r) =>
        `UPDATE tracks SET duration = ${r.info.seconds}, sample_rate = ${r.info.sampleRate}, bit_depth = ${r.info.bitDepth} ` +
        `WHERE torrent_id = ${r.row.torrent_id} AND file_id = ${r.row.file_id};`,
    );

  let applied = 0;
  if (updates.length > 0) {
    const path = join(TMP_DIR, `${String(batch).padStart(3, "0")}.sql`);
    await Bun.write(path, updates.join("\n") + "\n");
    applied = (await d1(["--file", path]))?.meta?.rows_written ?? 0;
  }

  const check = (
    await d1([
      "--command",
      "SELECT SUM(duration IS NOT NULL) AS filled, SUM(sample_rate IS NOT NULL) AS formatted, SUM(duration > 7200) AS bogus FROM tracks",
    ])
  ).results[0];
  console.log(
    `batch ${batch}: ${results.length} probed, ${updates.length} found, ${applied} applied, ` +
      `filled=${check.filled}, formatted=${check.formatted}, bogus=${check.bogus}`,
  );
}

console.log("reasons:", [...reasons.entries()].map(([k, v]) => `${k}=${v}`).join(" "));
