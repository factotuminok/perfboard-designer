import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  contentHash,
  DEFAULT_RETENTION,
  ProjectStore,
  TOMBSTONE_DAYS,
} from "../src/store.ts";
import { sampleProject } from "./support.mjs";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** A project's stored text, as the API hands it to the store. */
const json = (extra = {}) => JSON.stringify(sampleProject(extra));

describe("the database", () => {
  test("is created with a version, in WAL mode, and reopens as it was", () => {
    const dir = mkdtempSync(join(tmpdir(), "perfboard-store-"));
    const file = join(dir, "projects.sqlite");
    try {
      const store = new ProjectStore({ file });
      store.put("p", "P", json(), 0);
      store.close();

      const raw = new DatabaseSync(file);
      assert.equal(
        raw.prepare("SELECT value FROM meta WHERE key = 'user_version'").get()
          .value,
        "1"
      );
      assert.equal(
        raw.prepare("PRAGMA journal_mode").get().journal_mode,
        "wal"
      );
      raw.close();

      const again = new ProjectStore({ file });
      assert.equal(again.get("p").revision, 1);
      again.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("refuses a file written by a newer server", () => {
    const dir = mkdtempSync(join(tmpdir(), "perfboard-store-"));
    const file = join(dir, "projects.sqlite");
    try {
      new ProjectStore({ file }).close();
      const raw = new DatabaseSync(file);
      raw.exec("UPDATE meta SET value = '99' WHERE key = 'user_version'");
      raw.close();
      assert.throws(() => new ProjectStore({ file }), /newer than this server/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a failed write leaves nothing behind", () => {
    const store = new ProjectStore({ file: ":memory:", now: () => undefined });
    assert.throws(() => store.put("p", "P", json(), 0));
    assert.equal(store.get("p"), undefined);
    assert.deepEqual(store.list(), []);
    store.close();
  });

  test("auto_vacuum is incremental on a new database and left alone on an older one", () => {
    const dir = mkdtempSync(join(tmpdir(), "perfboard-store-"));
    try {
      const fresh = join(dir, "fresh.sqlite");
      new ProjectStore({ file: fresh }).close();
      const made = new DatabaseSync(fresh);
      assert.equal(made.prepare("PRAGMA auto_vacuum").get().auto_vacuum, 2);
      made.close();
      // It stays so when the file is opened again.
      new ProjectStore({ file: fresh }).close();
      const again = new DatabaseSync(fresh);
      assert.equal(again.prepare("PRAGMA auto_vacuum").get().auto_vacuum, 2);
      again.close();

      // A file that already has tables (made without it) is not touched.
      const old = join(dir, "old.sqlite");
      const raw = new DatabaseSync(old);
      raw.exec("CREATE TABLE earlier (x)");
      raw.close();
      new ProjectStore({ file: old }).close();
      const kept = new DatabaseSync(old);
      assert.equal(kept.prepare("PRAGMA auto_vacuum").get().auto_vacuum, 0);
      kept.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("pruning gives the freed pages back to the file", () => {
    const dir = mkdtempSync(join(tmpdir(), "perfboard-store-"));
    const file = join(dir, "projects.sqlite");
    try {
      const store = new ProjectStore({
        file,
        now: () => 1_700_000_000_000,
        retention: { newest: 2, projectBytes: 1e9 },
      });
      const pad = "x".repeat(200_000);
      store.put("p", "P", json({ pad, n: 0 }), 0);
      for (let n = 1; n < 20; n++) store.put("p", "P", json({ pad, n }), n);
      store.close();
      const raw = new DatabaseSync(file);
      assert.equal(
        raw.prepare("PRAGMA freelist_count").get().freelist_count,
        0
      );
      assert.ok(raw.prepare("PRAGMA page_count").get().page_count < 200);
      raw.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("content hash", () => {
  test("is of the stored text: equal text is equal, and anything else differs", () => {
    assert.equal(contentHash('{"a":1}'), contentHash('{"a":1}'));
    assert.match(contentHash("x"), /^[0-9a-f]{64}$/);
    assert.notEqual(contentHash('{"a":1,"b":2}'), contentHash('{"b":2,"a":1}'));
    assert.notEqual(contentHash('{"a":1}'), contentHash('{"a":"1"}'));
  });
});

describe("saving the same text", () => {
  test("with the same name is no new revision, and a new name or text is", () => {
    const store = new ProjectStore({ file: ":memory:" });
    const first = store.put("p", "P", json({ a: 1 }), 0);
    assert.equal(first.kind, "saved");
    const same = store.put("p", "P", json({ a: 1 }), 1);
    assert.deepEqual(same, { ...first, kind: "unchanged" });
    assert.equal(store.revisions("p").length, 1);
    assert.equal(store.put("p", "Q", json({ a: 1 }), 1).kind, "saved");
    assert.equal(store.put("p", "Q", json({ a: 2 }), 2).kind, "saved");
    assert.equal(store.get("p").body, json({ a: 2 }));
    store.close();
  });
});

describe("retention", () => {
  const T0 = Date.UTC(2030, 0, 1, 0, 0, 0);
  /** Saves `count` revisions `every` ms apart from `start`; returns the next revision to base on. */
  function save(store, clock, id, start, every, count, extra = {}) {
    for (let n = 0; n < count; n++) {
      clock.now = start + n * every;
      const head = store.get(id);
      const saved = store.put(
        id,
        "P",
        json({ at: clock.now, ...extra }),
        head ? head.revision : 0
      );
      assert.equal(saved.kind, "saved");
    }
  }
  const setup = (retention) => {
    const clock = { now: T0 };
    const store = new ProjectStore({
      file: ":memory:",
      now: () => clock.now,
      retention,
    });
    return { clock, store };
  };
  const kept = (store, id) => store.revisions(id).map((row) => row.revision);

  test("the defaults are the documented policy", () => {
    assert.deepEqual(DEFAULT_RETENTION, {
      newest: 20,
      hourlyHours: 48,
      dailyDays: 30,
      projectBytes: 32 * 1024 * 1024,
      totalBytes: 512 * 1024 * 1024,
    });
  });

  test("a burst within one hour keeps the newest 20, newest first, and the head", () => {
    const { clock, store } = setup();
    save(store, clock, "p", T0 + 5 * 60_000, 2000, 100);
    const revisions = kept(store, "p");
    assert.deepEqual(
      revisions,
      Array.from({ length: 20 }, (_, index) => 100 - index)
    );
    store.close();
  });

  test("older revisions thin to the newest of each hour for 48 hours, then of each day for 30 days", () => {
    const { clock, store } = setup();
    // One revision every 20 minutes for 40 days: 2880 of them.
    const every = 20 * 60_000;
    const total = (40 * DAY) / every;
    save(store, clock, "p", T0, every, total);
    const end = clock.now;

    const rows = store.revisions("p");
    const times = rows.map((row) => row.updatedAt);
    assert.equal(rows[0].revision, total);
    assert.equal(rows[0].updatedAt, end);

    const within = (limit) => times.filter((time) => end - time < limit);
    const hourBuckets = (list) =>
      new Set(list.map((time) => Math.floor(time / HOUR)));
    const dayBuckets = (list) =>
      new Set(list.map((time) => Math.floor(time / DAY)));

    // Every hour of the last 48 has a revision, and at most one beyond the newest 20.
    const hourly = within(48 * HOUR);
    for (let hour = 1; hour < 48; hour++) {
      const bucket = Math.floor((end - hour * HOUR) / HOUR);
      assert.ok(hourBuckets(hourly).has(bucket), `hour ${hour} back kept`);
    }
    // Beyond the newest 20 (the last ~6.7 hours), one per hour.
    const beyondNewest = times
      .slice(20)
      .filter((time) => end - time < 48 * HOUR);
    const perHour = Map.groupBy(beyondNewest, (time) =>
      Math.floor(time / HOUR)
    );
    for (const [, group] of perHour) assert.equal(group.length, 1);

    // Each of the last 30 days has one, and beyond 48 hours no day has more than one.
    const older = times.filter((time) => end - time >= 48 * HOUR);
    const perDay = Map.groupBy(older, (time) => Math.floor(time / DAY));
    for (const [, group] of perDay) assert.equal(group.length, 1);
    for (let day = 3; day < 30; day++) {
      const bucket = Math.floor((end - day * DAY) / DAY);
      assert.ok(dayBuckets(times).has(bucket), `day ${day} back kept`);
    }
    // Nothing is older than 30 days, so at most 20 + 48 + 30 are kept.
    assert.ok(times.every((time) => end - time < 30 * DAY));
    assert.ok(rows.length <= 20 + 48 + 30);
    store.close();
  });

  test("a revision that is the newest of its hour stays, the ones it replaced go", () => {
    const { clock, store } = setup({ newest: 2 });
    // Three revisions in hour 10 (minutes 1, 2, 3), then the head in hour 12.
    save(store, clock, "p", T0 + 10 * HOUR + 60_000, 60_000, 3);
    clock.now = T0 + 12 * HOUR;
    store.put("p", "P", json({ head: true }), 3);
    // Only the hour's newest (revision 3) and the newest two (3, 4).
    assert.deepEqual(kept(store, "p"), [4, 3]);
    store.close();
  });

  test("the head is kept however old, and a year of quiet leaves it alone", () => {
    const { clock, store } = setup({ newest: 1, projectBytes: 0 });
    save(store, clock, "p", T0, 1000, 1);
    clock.now = T0 + 400 * DAY;
    store.put("p", "P", json({ later: true }), 1);
    assert.deepEqual(kept(store, "p"), [2]);
    assert.equal(store.get("p").body, json({ later: true }));
    store.close();
  });

  test("a project's non-head bytes are capped, its oldest going first, never the head", () => {
    const pad = "x".repeat(1000);
    const size = Buffer.byteLength(json({ pad, n: 0 }));
    const { clock, store } = setup({ projectBytes: size * 3 + 10 });
    save(store, clock, "p", T0, 1000, 1, { pad });
    for (let n = 1; n < 9; n++) {
      clock.now += 1000;
      store.put("p", "P", json({ pad, n }), n);
    }
    // The head and the three newest before it.
    assert.deepEqual(kept(store, "p"), [9, 8, 7, 6]);

    // A cap under one revision leaves just the head, even when the head is larger.
    const tiny = setup({ projectBytes: 1 });
    save(tiny.store, tiny.clock, "p", T0, 1000, 3, { pad });
    assert.deepEqual(kept(tiny.store, "p"), [3]);
    assert.equal(tiny.store.get("p").revision, 3);
    tiny.store.close();
    store.close();
  });

  test("the database's non-head bytes are capped across projects, the oldest going first", () => {
    const pad = "x".repeat(1000);
    const size = Buffer.byteLength(json({ pad, n: 0 }));
    const { clock, store } = setup({ totalBytes: size * 4 + 200 });
    // Interleaved so ages alternate between the projects: a1 b1 a2 b2 a3 b3 a4 b4 (a4, b4 heads).
    for (let n = 0; n < 4; n++) {
      for (const id of ["a", "b"]) {
        clock.now += 1000;
        const head = store.get(id);
        store.put(id, "P", json({ pad, id, n }), head ? head.revision : 0);
      }
    }
    // Six non-head revisions exist, four fit: the two oldest (a1, b1) go.
    assert.deepEqual(kept(store, "a"), [4, 3, 2]);
    assert.deepEqual(kept(store, "b"), [4, 3, 2]);

    // The next save counts again: the project's own oldest (a2) is the oldest of all.
    clock.now += 1000;
    store.put("a", "P", json({ pad, id: "a", n: 4 }), 4);
    assert.deepEqual(kept(store, "a"), [5, 4, 3]);
    assert.deepEqual(kept(store, "b"), [4, 3, 2]);
    store.close();
  });

  test("a deleted project keeps its last revision under the caps", () => {
    const { clock, store } = setup({ totalBytes: 0, projectBytes: 0 });
    save(store, clock, "gone", T0, 1000, 3);
    store.remove("gone", 3);
    save(store, clock, "other", T0 + 10_000, 1000, 3);
    assert.deepEqual(kept(store, "gone"), [3]);
    assert.deepEqual(kept(store, "other"), [3]);
    store.close();
  });
});

describe("purging tombstones", () => {
  test("drops tombstones older than 90 days with their revisions, and nothing else", () => {
    let now = 1_000_000_000_000;
    const store = new ProjectStore({ file: ":memory:", now: () => now });
    store.put("old", "Old", json(), 0);
    store.put("old", "Old", json({ v: 2 }), 1);
    store.remove("old", 2);
    store.put("recent", "Recent", json(), 0);
    store.put("live", "Live", json(), 0);

    now += (TOMBSTONE_DAYS - 1) * DAY;
    store.remove("recent", 1);
    assert.equal(store.purge(), 0);
    assert.equal(store.list().length, 3);

    now += 2 * DAY;
    assert.equal(store.purge(), 1);
    assert.deepEqual(
      store
        .list()
        .map((entry) => entry.id)
        .sort(),
      ["live", "recent"]
    );
    assert.equal(store.get("old"), undefined);
    assert.equal(store.revisions("old"), undefined);
    assert.equal(store.revision("old", 1), undefined);
    assert.equal(store.get("recent").deleted, true);

    // The purged id is free again.
    assert.equal(store.put("old", "Again", json(), 0).kind, "saved");
    store.close();
  });

  test("a live project is never purged however old", () => {
    let now = 1_000_000_000_000;
    const store = new ProjectStore({ file: ":memory:", now: () => now });
    store.put("live", "Live", json(), 0);
    now += 400 * DAY;
    assert.equal(store.purge(), 0);
    assert.equal(store.get("live").deleted, false);
    store.close();
  });
});
