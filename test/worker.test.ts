import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import worker from "../src/index";
import type { Env } from "../src/types";

const SCHEMA_SQL = readFileSync(join(import.meta.dir, "..", "schema.sql"), "utf8");

/** Minimal D1Database shim backed by real in-memory SQLite + FTS5. */
function makeTestD1(): { db: Database; d1: D1Database } {
  const db = new Database(":memory:");
  db.exec(SCHEMA_SQL);

  const makeStmt = (sql: string, params: unknown[] = []) => ({
    bind(...args: unknown[]) {
      return makeStmt(sql, args);
    },
    async all<T = Record<string, unknown>>() {
      const results = db.query(sql).all(...(params as any[])) as T[];
      return { results, success: true, meta: {} };
    },
    async first<T = Record<string, unknown>>() {
      const row = db.query(sql).get(...(params as any[])) as T | null;
      return row ?? null;
    },
    async run() {
      db.query(sql).run(...(params as any[]));
      return { results: [], success: true, meta: {} };
    },
    _exec() {
      db.query(sql).run(...(params as any[]));
    },
  });

  const d1 = {
    prepare(sql: string) {
      return makeStmt(sql);
    },
    async batch(stmts: Array<{ _exec(): void }>) {
      db.transaction(() => {
        for (const s of stmts) s._exec();
      })();
      return stmts.map(() => ({ results: [], success: true, meta: {} }));
    },
  } as unknown as D1Database;

  return { db, d1 };
}

function flacHead(sampleRate: number, totalSamples: number, bitDepth: number): Uint8Array {
  const b = new Uint8Array(42);
  b.set([0x66, 0x4c, 0x61, 0x43], 0);
  b.set([0x80, 0x00, 0x00, 0x22], 4);
  const bpsMinus1 = (bitDepth - 1) & 0x1f;
  b[18] = (sampleRate >> 12) & 0xff;
  b[19] = (sampleRate >> 4) & 0xff;
  b[20] = ((sampleRate & 0x0f) << 4) | 0x02 | ((bpsMinus1 >> 4) & 0x01);
  b[21] = ((bpsMinus1 & 0x0f) << 4) | (((totalSamples / 2 ** 32) | 0) & 0x0f);
  b[22] = (totalSamples >> 24) & 0xff;
  b[23] = (totalSamples >> 16) & 0xff;
  b[24] = (totalSamples >> 8) & 0xff;
  b[25] = totalSamples & 0xff;
  return b;
}

function makeCtx(): { ctx: ExecutionContext; flush: () => Promise<void> } {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      pending.push(p);
    },
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext;
  return {
    ctx,
    flush: async () => {
      await Promise.all(pending);
    },
  };
}

function installMemoryCache() {
  const store = new Map<string, Response>();
  const cache = {
    async match(req: Request) {
      const hit = store.get(req.url);
      return hit ? hit.clone() : undefined;
    },
    async put(req: Request, res: Response) {
      store.set(req.url, res.clone());
    },
  };
  (globalThis as any).caches = { default: cache };
  return store;
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  delete (globalThis as any).caches;
});

test("search scopes by title+artist, ranks 24-bit ahead of 16-bit, and marks HI_RES_LOSSLESS", async () => {
  const { db, d1 } = makeTestD1();
  // Seed 12 unrelated tracks by IVE so a naive OR query could crowd out ELEVEN.
  for (let i = 1; i <= 12; i++) {
    db.query(
      "INSERT INTO tracks(torrent_id,file_id,title,artist,album,size,format,duration,sample_rate,bit_depth) VALUES (?,?,?,?,?,?,?,?,?,?)",
    ).run(10, i, `Other Song ${i}`, "IVE", "IVE - Album", 1000, "flac", 180, 44100, 16);
  }
  // Same track in 16/44.1 and 24/96.
  db.query(
    "INSERT INTO tracks(torrent_id,file_id,title,artist,album,size,format,duration,sample_rate,bit_depth) VALUES (?,?,?,?,?,?,?,?,?,?)",
  ).run(20, 1, "ELEVEN", "IVE", "IVE - ELEVEN [16bit]", 2000, "flac", 178, 44100, 16);
  db.query(
    "INSERT INTO tracks(torrent_id,file_id,title,artist,album,size,format,duration,sample_rate,bit_depth) VALUES (?,?,?,?,?,?,?,?,?,?)",
  ).run(21, 1, "ELEVEN", "IVE", "IVE - ELEVEN [24bit]", 4000, "flac", 178, 96000, 24);

  const env: Env = { DB: d1, TORBOX_KEY: "test-key", PATH_SECRET: "sec" };
  const { ctx } = makeCtx();

  const res = await worker.fetch(
    new Request("https://example.test/sec/search?q=eleven+ive&title=ELEVEN&artist=IVE"),
    env,
    ctx,
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { tracks: Array<Record<string, unknown>> };
  expect(body.tracks.map((t) => t.id)).toEqual(["21:1", "20:1"]);
  expect(body.tracks[0].audioQuality).toBe("HI_RES_LOSSLESS");
  expect(body.tracks[1].audioQuality).toBeUndefined();
});

test("search falls back to q when title+artist scoped query returns nothing", async () => {
  const { db, d1 } = makeTestD1();
  db.query(
    "INSERT INTO tracks(torrent_id,file_id,title,artist,album,size,format,duration) VALUES (?,?,?,?,?,?,?,?)",
  ).run(30, 1, "Paniyon Sa", "Various Artists", "Compilation", 2000, "flac", 210);

  const env: Env = { DB: d1, TORBOX_KEY: "test-key", PATH_SECRET: "sec" };
  const { ctx } = makeCtx();

  const res = await worker.fetch(
    new Request(
      "https://example.test/sec/search?q=paniyon+sa&title=Paniyon+Sa+(From+Movie)&artist=Atif+Aslam",
    ),
    env,
    ctx,
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { tracks: Array<Record<string, unknown>> };
  expect(body.tracks.map((t) => t.id)).toEqual(["30:1"]);
});

test("stream includes codec, container, sampleRate, and bitDepth when known", async () => {
  const { db, d1 } = makeTestD1();
  const cacheStore = installMemoryCache();
  db.query(
    "INSERT INTO tracks(torrent_id,file_id,title,artist,album,size,format,duration,sample_rate,bit_depth) VALUES (?,?,?,?,?,?,?,?,?,?)",
  ).run(40, 2, "HiRes Track", "Artist", "Album", 5000, "flac", 200, 96000, 24);

  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ success: true, data: "https://cdn.example/audio.flac" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as unknown as typeof fetch;

  const env: Env = { DB: d1, TORBOX_KEY: "test-key", PATH_SECRET: "sec" };
  const { ctx, flush } = makeCtx();

  const res = await worker.fetch(new Request("https://example.test/sec/stream/40:2"), env, ctx);
  await flush();
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    url: "https://cdn.example/audio.flac",
    format: "flac",
    codec: "flac",
    container: "flac",
    sampleRate: 96000,
    bitDepth: 24,
  });
  expect(cacheStore.size).toBe(1);
});

test("stream passes through TorBox 429 and Retry-After without caching", async () => {
  const { d1 } = makeTestD1();
  const cacheStore = installMemoryCache();

  globalThis.fetch = (async () =>
    new Response("rate limited", {
      status: 429,
      headers: { "Retry-After": "12" },
    })) as unknown as typeof fetch;

  const env: Env = { DB: d1, TORBOX_KEY: "test-key", PATH_SECRET: "sec" };
  const { ctx, flush } = makeCtx();

  const res = await worker.fetch(new Request("https://example.test/sec/stream/40:2"), env, ctx);
  await flush();
  expect(res.status).toBe(429);
  expect(res.headers.get("Retry-After")).toBe("12");
  expect(cacheStore.size).toBe(0);
});

test("cron probe saves sample_rate/bit_depth, marks 404 as -1, and aborts without -1 on 5xx/429", async () => {
  const { db, d1 } = makeTestD1();
  // Defer library walk so scheduled() runs fillDurations() only.
  db.query("UPDATE sync_state SET cursor = 0, next_walk_at = ? WHERE id = 1").run(
    Date.now() + 60_000,
  );
  // Row 1: valid 24/96 FLAC. Row 2: permanent 404. Row 3: transient 503. Row 4: untouched after bailout.
  for (const [id, tid, fid] of [
    [1, 100, 1],
    [2, 100, 2],
    [3, 100, 3],
    [4, 100, 4],
  ]) {
    db.query(
      "INSERT INTO tracks(id,torrent_id,file_id,title,artist,album,size,format) VALUES (?,?,?,?,?,?,?,?)",
    ).run(id, tid, fid, `Track ${id}`, "Artist", "Album", 1000, "flac");
  }

  let requestedFile4 = false;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const u = String(input);
    if (u.includes("file_id=1")) {
      return new Response(JSON.stringify({ success: true, data: "https://cdn.example/f1" }), {
        status: 200,
      });
    }
    if (u === "https://cdn.example/f1") {
      return new Response(flacHead(96000, 14400000, 24), { status: 206 });
    }
    if (u.includes("file_id=2")) {
      return new Response("not found", { status: 404 });
    }
    if (u.includes("file_id=3")) {
      return new Response("unavailable", { status: 503 });
    }
    if (u.includes("file_id=4")) {
      requestedFile4 = true;
      return new Response("should not be reached", { status: 500 });
    }
    return new Response("unexpected", { status: 500 });
  }) as unknown as typeof fetch;

  const env: Env = { DB: d1, TORBOX_KEY: "test-key", PATH_SECRET: "sec" };
  const { ctx, flush } = makeCtx();
  await worker.scheduled({} as ScheduledController, env, ctx);
  await flush();

  const rows = db
    .query("SELECT id, duration, sample_rate, bit_depth FROM tracks ORDER BY id")
    .all() as Array<{
    id: number;
    duration: number | null;
    sample_rate: number | null;
    bit_depth: number | null;
  }>;

  expect(rows).toEqual([
    { id: 1, duration: 150, sample_rate: 96000, bit_depth: 24 },
    { id: 2, duration: -1, sample_rate: null, bit_depth: null },
    { id: 3, duration: null, sample_rate: null, bit_depth: null },
    { id: 4, duration: null, sample_rate: null, bit_depth: null },
  ]);
  expect(requestedFile4).toBe(false);
});

test("search never 500s on hostile FTS syntax in q, title, or artist", async () => {
  const { d1 } = makeTestD1();
  const env: Env = { DB: d1, TORBOX_KEY: "test-key", PATH_SECRET: "sec" };
  const { ctx } = makeCtx();

  const res = await worker.fetch(
    new Request(
      'https://example.test/sec/search?q=NEAR(%22*%22)+NOT+foo-bar&title=(500)+%22a%22&artist=AC%2FDC',
    ),
    env,
    ctx,
  );
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ tracks: [] });
});

test("stream omits sampleRate and bitDepth on pre-backfill rows where columns are null", async () => {
  const { db, d1 } = makeTestD1();
  installMemoryCache();
  db.query(
    "INSERT INTO tracks(torrent_id,file_id,title,artist,album,size,format,duration) VALUES (?,?,?,?,?,?,?,?)",
  ).run(50, 1, "Old Row", "Artist", "Album", 3000, "flac", 180);

  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ success: true, data: "https://cdn.example/old.flac" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as unknown as typeof fetch;

  const env: Env = { DB: d1, TORBOX_KEY: "test-key", PATH_SECRET: "sec" };
  const { ctx, flush } = makeCtx();
  const res = await worker.fetch(new Request("https://example.test/sec/stream/50:1"), env, ctx);
  await flush();
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    url: "https://cdn.example/old.flac",
    format: "flac",
    codec: "flac",
    container: "flac",
  });
});

test("migration 0001_audio_format.sql cleanly upgrades v1.1.0 schema", () => {
  const migrationSql = readFileSync(
    join(import.meta.dir, "..", "migrations", "0001_audio_format.sql"),
    "utf8",
  );
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE tracks (
      id INTEGER PRIMARY KEY,
      torrent_id INTEGER NOT NULL,
      file_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      artist TEXT NOT NULL,
      album TEXT,
      size INTEGER NOT NULL,
      format TEXT NOT NULL,
      duration INTEGER,
      UNIQUE (torrent_id, file_id)
    );
  `);
  db.query(
    "INSERT INTO tracks(torrent_id,file_id,title,artist,album,size,format,duration) VALUES (1,2,'Song','Artist','Album',100,'flac',200)",
  ).run();

  db.exec(migrationSql);

  const row = db
    .query("SELECT duration, sample_rate, bit_depth FROM tracks WHERE torrent_id = 1 AND file_id = 2")
    .get() as { duration: number; sample_rate: number | null; bit_depth: number | null };
  expect(row).toEqual({ duration: 200, sample_rate: null, bit_depth: null });
});
