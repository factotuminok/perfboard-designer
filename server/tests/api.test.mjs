import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { BodyTooLargeError, createApi, MAX_BODY_BYTES } from "../src/api.ts";
import { ProjectStore } from "../src/store.ts";
import { sampleProject, startTestServer } from "./support.mjs";

let server;
beforeEach(async () => {
  server = await startTestServer();
});
afterEach(async () => {
  await server.close();
});

describe("create, read and list", () => {
  test("a project is created at revision 1, read back exactly and listed", async () => {
    const project = sampleProject({
      parts: [{ ref: "R1", note: 'ünï\u2028cødé "quoted"', value: 1e-7 }],
    });
    const created = await server.put("blinker", {
      name: "  555 blinker  ",
      project,
      baseRevision: 0,
    });
    assert.equal(created.status, 200);
    assert.equal(created.json.id, "blinker");
    assert.equal(created.json.revision, 1);
    assert.ok(Math.abs(created.json.updatedAt - Date.now()) < 5000);

    const read = await server.call("GET", "/projects/blinker");
    assert.equal(read.status, 200);
    assert.deepEqual(read.json, {
      id: "blinker",
      name: "555 blinker",
      revision: 1,
      updatedAt: created.json.updatedAt,
      project,
    });

    const list = await server.call("GET", "/projects");
    assert.equal(list.status, 200);
    assert.deepEqual(list.json.projects, [
      {
        id: "blinker",
        name: "555 blinker",
        revision: 1,
        updatedAt: created.json.updatedAt,
        deleted: false,
        size: Buffer.byteLength(JSON.stringify(project)),
      },
    ]);
  });

  test("an empty server lists nothing and an unknown project is 404", async () => {
    assert.deepEqual((await server.call("GET", "/projects")).json, {
      projects: [],
    });
    const missing = await server.call("GET", "/projects/nope");
    assert.equal(missing.status, 404);
    assert.equal(missing.json.error, "not-found");
  });

  test("creating with baseRevision 0 over an existing id is a conflict", async () => {
    await server.put("a", {
      name: "A",
      project: sampleProject(),
      baseRevision: 0,
    });
    const again = await server.put("a", {
      name: "A2",
      project: sampleProject({ x: 1 }),
      baseRevision: 0,
    });
    assert.equal(again.status, 409);
    assert.equal(again.json.revision, 1);
  });

  test("updating a project that doesn't exist is 404, not a conflict", async () => {
    const result = await server.put("ghost", {
      name: "G",
      project: sampleProject(),
      baseRevision: 3,
    });
    assert.equal(result.status, 404);
    assert.equal(result.json.error, "not-found");
  });

  test("the list is most recently changed first", async () => {
    let clock = 1000;
    const timed = await startTestServer({ now: () => clock++ });
    try {
      for (const id of ["a", "b", "c"])
        await timed.put(id, {
          name: id,
          project: sampleProject(),
          baseRevision: 0,
        });
      await timed.put("a", {
        name: "a",
        project: sampleProject({ n: 2 }),
        baseRevision: 1,
      });
      const ids = (await timed.call("GET", "/projects")).json.projects.map(
        (entry) => entry.id
      );
      assert.deepEqual(ids, ["a", "c", "b"]);
    } finally {
      await timed.close();
    }
  });
});

describe("updates and revision history", () => {
  test("each save is the next revision and the history keeps them, newest first", async () => {
    let clock = 5000;
    const timed = await startTestServer({ now: () => (clock += 10) });
    try {
      const first = sampleProject({ step: 1 });
      const second = sampleProject({ step: 2 });
      const created = await timed.put("p", {
        name: "One",
        project: first,
        baseRevision: 0,
      });
      const updated = await timed.put("p", {
        name: "Two",
        project: second,
        baseRevision: 1,
      });
      assert.deepEqual(updated.json, {
        id: "p",
        revision: 2,
        updatedAt: updated.json.updatedAt,
      });
      assert.ok(updated.json.updatedAt > created.json.updatedAt);

      const history = await timed.call("GET", "/projects/p/revisions");
      assert.equal(history.status, 200);
      assert.deepEqual(history.json.revisions, [
        {
          revision: 2,
          name: "Two",
          updatedAt: updated.json.updatedAt,
          size: Buffer.byteLength(JSON.stringify(second)),
        },
        {
          revision: 1,
          name: "One",
          updatedAt: created.json.updatedAt,
          size: Buffer.byteLength(JSON.stringify(first)),
        },
      ]);

      const old = await timed.call("GET", "/projects/p/revisions/1");
      assert.deepEqual(old.json, {
        id: "p",
        name: "One",
        revision: 1,
        updatedAt: created.json.updatedAt,
        project: first,
      });
      const head = await timed.call("GET", "/projects/p");
      assert.deepEqual(head.json.project, second);
      assert.equal(head.json.name, "Two");
    } finally {
      await timed.close();
    }
  });

  test("a revision that was never saved is 404, as is the history of an unknown project", async () => {
    await server.put("p", {
      name: "P",
      project: sampleProject(),
      baseRevision: 0,
    });
    for (const path of [
      "/projects/p/revisions/2",
      "/projects/p/revisions/0",
      "/projects/p/revisions/x",
      "/projects/none/revisions",
      "/projects/none/revisions/1",
    ]) {
      const result = await server.call("GET", path);
      assert.equal(result.status, 404, path);
      assert.equal(result.json.error, "not-found", path);
    }
  });

  test("the newest 20 revisions are kept within an hour, and the head always is", async () => {
    // A fixed clock: every save falls in one hour and one day, so only the newest 20 stay.
    const steady = await startTestServer({ now: () => 1_700_000_000_000 });
    try {
      const id = "busy";
      await steady.put(id, {
        name: "n",
        project: sampleProject({ n: 0 }),
        baseRevision: 0,
      });
      for (let n = 1; n < 55; n++) {
        const saved = await steady.put(id, {
          name: "n",
          project: sampleProject({ n }),
          baseRevision: n,
        });
        assert.equal(saved.json.revision, n + 1);
      }
      const history = (await steady.call("GET", `/projects/${id}/revisions`))
        .json.revisions;
      assert.equal(history.length, 20);
      assert.equal(history[0].revision, 55);
      assert.equal(history[19].revision, 36);

      assert.equal(
        (await steady.call("GET", `/projects/${id}/revisions/35`)).status,
        404
      );
      const oldest = await steady.call("GET", `/projects/${id}/revisions/36`);
      assert.equal(oldest.json.project.n, 35);
      assert.equal(
        (await steady.call("GET", `/projects/${id}`)).json.project.n,
        54
      );
    } finally {
      await steady.close();
    }
  });

  test("a save of the same stored text and name is a no-op, whatever the body's spacing", async () => {
    const project = { board: { w: 1, h: 2 }, a: 1, b: [1, { y: 1, x: 2 }] };
    const first = await server.put("p", {
      name: "P",
      project,
      baseRevision: 0,
    });
    // The same project laid out differently in the body: the text stored is the same.
    const spaced = await server.call("PUT", "/projects/p", {
      raw: JSON.stringify({ name: "P", project, baseRevision: 1 }, null, 2),
      headers: { "Content-Type": "application/json" },
    });
    assert.equal(spaced.status, 200);
    assert.deepEqual(spaced.json, first.json);
    assert.equal(
      (await server.call("GET", "/projects/p/revisions")).json.revisions.length,
      1
    );
    // What's returned is the text as stored, in the order it was sent.
    assert.equal(
      (await server.call("GET", "/projects/p")).text.includes(
        `"project":${JSON.stringify(project)}}`
      ),
      true
    );

    const renamed = await server.put("p", {
      name: "Q",
      project,
      baseRevision: 1,
    });
    assert.equal(renamed.json.revision, 2);
  });

  test("the same content with its keys in another order is a new revision", async () => {
    await server.put("p", {
      name: "P",
      project: { board: {}, a: 1, b: 2 },
      baseRevision: 0,
    });
    const reordered = await server.put("p", {
      name: "P",
      project: { b: 2, a: 1, board: {} },
      baseRevision: 1,
    });
    assert.equal(reordered.json.revision, 2);
  });

  test("a value that differs only in type or in array order is a change", async () => {
    await server.put("p", {
      name: "P",
      project: { board: {}, v: [1, 2] },
      baseRevision: 0,
    });
    assert.equal(
      (
        await server.put("p", {
          name: "P",
          project: { board: {}, v: [2, 1] },
          baseRevision: 1,
        })
      ).json.revision,
      2
    );
    assert.equal(
      (
        await server.put("p", {
          name: "P",
          project: { board: {}, v: ["2", 1] },
          baseRevision: 2,
        })
      ).json.revision,
      3
    );
  });
});

describe("conflicts", () => {
  test("a stale baseRevision is 409 with the head, and nothing is saved", async () => {
    await server.put("p", {
      name: "Head",
      project: sampleProject({ v: 1 }),
      baseRevision: 0,
    });
    const head = await server.put("p", {
      name: "Head",
      project: sampleProject({ v: 2 }),
      baseRevision: 1,
    });
    const stale = await server.put("p", {
      name: "Mine",
      project: sampleProject({ v: 3 }),
      baseRevision: 1,
    });
    assert.equal(stale.status, 409);
    assert.deepEqual(stale.json, {
      error: "conflict",
      message: stale.json.message,
      revision: 2,
      updatedAt: head.json.updatedAt,
      name: "Head",
    });
    assert.equal((await server.call("GET", "/projects/p")).json.project.v, 2);
    const ahead = await server.put("p", {
      name: "Mine",
      project: sampleProject({ v: 3 }),
      baseRevision: 9,
    });
    assert.equal(ahead.status, 409);
    assert.equal(ahead.json.revision, 2);
  });

  test("of many saves from one revision at once, exactly one wins", async () => {
    await server.put("p", {
      name: "P",
      project: sampleProject(),
      baseRevision: 0,
    });
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, n) =>
        server.put("p", {
          name: `writer ${n}`,
          project: sampleProject({ n }),
          baseRevision: 1,
        })
      )
    );
    const statuses = results.map((result) => result.status).sort();
    assert.deepEqual(statuses, [200, ...Array(11).fill(409)]);
    const winner = results.find((result) => result.status === 200);
    assert.equal(winner.json.revision, 2);
    for (const loser of results.filter((result) => result.status === 409)) {
      assert.equal(loser.json.revision, 2);
      assert.equal(
        loser.json.name,
        (await server.call("GET", "/projects/p")).json.name
      );
    }
    assert.equal(
      (await server.call("GET", "/projects/p/revisions")).json.revisions.length,
      2
    );
  });

  test("of many creations of one id at once, exactly one wins", async () => {
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, n) =>
        server.put("fresh", {
          name: `writer ${n}`,
          project: sampleProject({ n }),
          baseRevision: 0,
        })
      )
    );
    assert.deepEqual(results.map((result) => result.status).sort(), [
      200,
      ...Array(11).fill(409),
    ]);
  });
});

describe("deleting", () => {
  test("a tombstone is listed as deleted, answers 410 and is revived by saving from its revision", async () => {
    await server.put("p", {
      name: "P",
      project: sampleProject({ v: 1 }),
      baseRevision: 0,
    });
    const deleted = await server.call("DELETE", "/projects/p?baseRevision=1");
    assert.equal(deleted.status, 200);
    assert.equal(deleted.json.revision, 2);
    assert.ok(Math.abs(deleted.json.updatedAt - Date.now()) < 5000);

    const listed = (await server.call("GET", "/projects")).json.projects;
    assert.equal(listed.length, 1);
    assert.equal(listed[0].deleted, true);
    assert.equal(listed[0].revision, 2);
    assert.equal(listed[0].updatedAt, deleted.json.updatedAt);

    const gone = await server.call("GET", "/projects/p");
    assert.equal(gone.status, 410);
    assert.deepEqual(gone.json, {
      error: "deleted",
      message: gone.json.message,
      revision: 2,
      updatedAt: deleted.json.updatedAt,
    });

    // Its revisions are still there to read.
    assert.equal(
      (await server.call("GET", "/projects/p/revisions")).json.revisions.length,
      1
    );
    assert.equal(
      (await server.call("GET", "/projects/p/revisions/1")).json.project.v,
      1
    );

    // A browser that hasn't heard of the deletion can't save over it…
    const stale = await server.put("p", {
      name: "P",
      project: sampleProject({ v: 2 }),
      baseRevision: 1,
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.json.revision, 2);

    // …but one that has revives it, even with the content it had.
    const revived = await server.put("p", {
      name: "P",
      project: sampleProject({ v: 1 }),
      baseRevision: 2,
    });
    assert.equal(revived.status, 200);
    assert.equal(revived.json.revision, 3);
    const back = await server.call("GET", "/projects/p");
    assert.equal(back.status, 200);
    assert.equal(back.json.revision, 3);
    assert.equal(
      (await server.call("GET", "/projects")).json.projects[0].deleted,
      false
    );
  });

  test("deleting twice at the tombstone's revision is fine; a wrong revision or an unknown project is not", async () => {
    await server.put("p", {
      name: "P",
      project: sampleProject(),
      baseRevision: 0,
    });
    const first = await server.call("DELETE", "/projects/p?baseRevision=1");
    const again = await server.call("DELETE", "/projects/p?baseRevision=2");
    assert.equal(again.status, 200);
    assert.deepEqual(again.json, first.json);

    const stale = await server.call("DELETE", "/projects/p?baseRevision=1");
    assert.equal(stale.status, 409);
    assert.equal(stale.json.revision, 2);

    await server.put("q", {
      name: "Q",
      project: sampleProject(),
      baseRevision: 0,
    });
    const wrong = await server.call("DELETE", "/projects/q?baseRevision=5");
    assert.equal(wrong.status, 409);
    assert.equal(wrong.json.name, "Q");
    assert.equal((await server.call("GET", "/projects/q")).status, 200);

    assert.equal(
      (await server.call("DELETE", "/projects/none?baseRevision=1")).status,
      404
    );
  });

  test("a delete needs a whole-number baseRevision", async () => {
    await server.put("p", {
      name: "P",
      project: sampleProject(),
      baseRevision: 0,
    });
    for (const query of [
      "",
      "?baseRevision=",
      "?baseRevision=x",
      "?baseRevision=-1",
      "?baseRevision=1.5",
      "?baseRevision=01",
    ]) {
      const result = await server.call("DELETE", `/projects/p${query}`);
      assert.equal(result.status, 400, query);
      assert.equal(result.json.error, "invalid-base-revision", query);
    }
    assert.equal((await server.call("GET", "/projects/p")).status, 200);
  });
});

describe("bad requests", () => {
  const good = () => ({ name: "P", project: sampleProject(), baseRevision: 0 });

  test("an id must be 1 to 64 of letters, digits, - and _", async () => {
    for (const id of [
      "bad.id",
      "a%20b",
      "a%2Fb",
      "%E2%82%AC",
      "x".repeat(65),
      "a;b",
      "a+b",
    ]) {
      const written = await server.put(id, good());
      assert.equal(written.status, 400, id);
      assert.equal(written.json.error, "invalid-id", id);
      assert.equal(
        (await server.call("GET", `/projects/${id}`)).status,
        400,
        id
      );
      assert.equal(
        (await server.call("DELETE", `/projects/${id}?baseRevision=1`)).status,
        400,
        id
      );
      assert.equal(
        (await server.call("GET", `/projects/${id}/revisions`)).status,
        400,
        id
      );
    }
    const longest = "x".repeat(64);
    assert.equal((await server.put(longest, good())).status, 200);
    assert.equal((await server.put("A-b_9", good())).status, 200);
    assert.equal(
      (await server.call("GET", "/projects")).json.projects.length,
      2
    );
  });

  test("a name is a non-empty string of up to 200 characters once trimmed", async () => {
    for (const name of [
      "",
      "   ",
      "\n\t",
      "x".repeat(201),
      5,
      null,
      ["a"],
      undefined,
    ]) {
      const result = await server.put("p", { ...good(), name });
      assert.equal(result.status, 400, JSON.stringify(name));
      assert.equal(result.json.error, "invalid-name");
    }
    assert.equal(
      (await server.put("p", { ...good(), name: `  ${"x".repeat(200)}  ` }))
        .status,
      200
    );
    assert.equal(
      (await server.call("GET", "/projects/p")).json.name,
      "x".repeat(200)
    );
  });

  test("a project is an object with an object board", async () => {
    for (const project of [
      undefined,
      null,
      [],
      "text",
      7,
      {},
      { board: null },
      { board: [] },
      { board: "x" },
      [{ board: {} }],
    ]) {
      const result = await server.put("p", { ...good(), project });
      assert.equal(result.status, 400, JSON.stringify(project));
      assert.equal(result.json.error, "invalid-project");
    }
  });

  test("baseRevision is a whole number, 0 or more", async () => {
    for (const baseRevision of [
      undefined,
      null,
      -1,
      1.5,
      "1",
      true,
      [0],
      2 ** 60,
    ]) {
      const result = await server.put("p", { ...good(), baseRevision });
      assert.equal(result.status, 400, JSON.stringify(baseRevision));
      assert.equal(result.json.error, "invalid-base-revision");
    }
  });

  test("the body must be UTF-8 JSON holding an object", async () => {
    const headers = { "Content-Type": "application/json" };
    const cases = [
      ["", "invalid-json"],
      ["{", "invalid-json"],
      ["not json", "invalid-json"],
      [Buffer.from([0x7b, 0x22, 0xff, 0xfe, 0x22, 0x7d]), "invalid-json"],
      ["[]", "invalid-request"],
      ["null", "invalid-request"],
      ["42", "invalid-request"],
    ];
    for (const [raw, error] of cases) {
      const result = await server.call("PUT", "/projects/p", { raw, headers });
      assert.equal(result.status, 400, String(raw));
      assert.equal(result.json.error, error, String(raw));
    }
    assert.equal((await server.call("GET", "/projects/p")).status, 404);
  });

  test("a write needs Content-Type: application/json (a charset is fine)", async () => {
    const raw = JSON.stringify(good());
    for (const contentType of [
      "text/plain",
      "application/x-www-form-urlencoded",
      "multipart/form-data; boundary=x",
      "application/jsonx",
    ]) {
      const result = await server.call("PUT", "/projects/p", {
        raw,
        headers: { "Content-Type": contentType },
      });
      assert.equal(result.status, 415, contentType);
      assert.equal(result.json.error, "unsupported-media-type");
    }
    const missing = await new Promise((resolve, reject) => {
      const sent = request(
        `${server.url}/projects/p`,
        { method: "PUT" },
        (response) => {
          response.resume();
          response.on("end", () => resolve(response.statusCode));
        }
      );
      sent.on("error", reject);
      sent.end(raw);
    });
    assert.equal(missing, 415);
    assert.equal((await server.call("GET", "/projects/p")).status, 404);

    const typed = await server.call("PUT", "/projects/p", {
      raw,
      headers: { "Content-Type": "Application/JSON; charset=utf-8" },
    });
    assert.equal(typed.status, 200);
  });

  test("a delete needs no content type", async () => {
    await server.put("p", good());
    assert.equal(
      (await server.call("DELETE", "/projects/p?baseRevision=1")).status,
      200
    );
  });

  test("a body over the limit (6 MiB) is 413, known by its length or counted as it streams, and nothing is saved", async () => {
    const head = '{"name":"big","baseRevision":0,"project":{"board":{},"pad":"';
    const padding = "x".repeat(MAX_BODY_BYTES);
    const raw = `${head}${padding}"}}`;

    const sized = await server.call("PUT", "/projects/big", {
      raw,
      headers: { "Content-Type": "application/json" },
    });
    assert.equal(sized.status, 413);
    assert.equal(sized.json.error, "payload-too-large");

    // No Content-Length: sent in chunks, counted as they arrive.
    const status = await new Promise((resolve, reject) => {
      const sent = request(
        `${server.url}/projects/big`,
        { method: "PUT", headers: { "Content-Type": "application/json" } },
        (response) => {
          response.resume();
          response.on("end", () => resolve(response.statusCode));
        }
      );
      sent.on("error", reject);
      const chunk = Buffer.from("y".repeat(1024 * 1024));
      sent.write(head);
      let sentChunks = 0;
      const more = () => {
        while (sentChunks++ < 8)
          if (!sent.write(chunk)) return sent.once("drain", more);
        sent.end();
      };
      more();
    });
    assert.equal(status, 413);

    assert.equal((await server.call("GET", "/projects/big")).status, 404);
    // The server still answers after that.
    assert.equal((await server.call("GET", "/healthz")).status, 200);
  });

  test("a body just under the limit is taken", async () => {
    const pad = "x".repeat(MAX_BODY_BYTES - 1024);
    const saved = await server.put("large", {
      name: "L",
      project: sampleProject({ pad }),
      baseRevision: 0,
    });
    assert.equal(saved.status, 200);
    const read = await server.call("GET", "/projects/large");
    assert.equal(read.json.project.pad.length, pad.length);
  });
});

describe("routes", () => {
  test("health, and the headers on every answer", async () => {
    const health = await server.call("GET", "/healthz");
    assert.equal(health.status, 200);
    assert.equal(health.text, "ok");
    for (const result of [
      health,
      await server.call("GET", "/projects"),
      await server.call("GET", "/projects/missing"),
      await server.call("GET", "/nowhere"),
      await server.call("PATCH", "/projects"),
    ]) {
      assert.equal(result.headers.get("x-content-type-options"), "nosniff");
      assert.equal(result.headers.get("cache-control"), "no-store");
      assert.equal(
        [...result.headers.keys()].filter((name) =>
          name.startsWith("access-control-")
        ).length,
        0
      );
    }
  });

  test("a browser preflight gets no permission", async () => {
    const preflight = await server.call("OPTIONS", "/projects/p", {
      headers: {
        Origin: "https://evil.example",
        "Access-Control-Request-Method": "PUT",
      },
    });
    assert.equal(preflight.status, 405);
    assert.equal(preflight.headers.get("access-control-allow-origin"), null);
  });

  test("unknown paths are 404", async () => {
    for (const path of [
      "/",
      "/nowhere",
      "/project",
      "/projects/",
      "/projects//revisions",
      "/projects/p/other",
      "/projects/p/revisions/",
      "/projects/p/revisions/1/extra",
      "/healthz/x",
      "//projects",
      "/api/projects",
    ]) {
      const result = await server.call("GET", path);
      assert.equal(result.status, 404, path);
      assert.equal(result.json.error, "not-found", path);
    }
  });

  test("a known path with another method is 405 and says which are allowed", async () => {
    const cases = [
      ["POST", "/projects", "GET"],
      ["PUT", "/projects", "GET"],
      ["DELETE", "/projects", "GET"],
      ["POST", "/projects/p", "GET, PUT, DELETE"],
      ["PATCH", "/projects/p", "GET, PUT, DELETE"],
      ["POST", "/healthz", "GET"],
      ["PUT", "/projects/p/revisions", "GET"],
      ["DELETE", "/projects/p/revisions/1", "GET"],
    ];
    for (const [method, path, allow] of cases) {
      const result = await server.call(method, path);
      assert.equal(result.status, 405, `${method} ${path}`);
      assert.equal(result.json.error, "method-not-allowed");
      assert.equal(result.headers.get("allow"), allow);
    }
    const head = await server.call("HEAD", "/projects");
    assert.equal(head.status, 405);
  });

  test("a query string on a read changes nothing", async () => {
    await server.put("p", {
      name: "P",
      project: sampleProject(),
      baseRevision: 0,
    });
    assert.equal((await server.call("GET", "/projects/p?x=1")).status, 200);
    assert.equal(
      (await server.call("GET", "/projects?x=1")).json.projects.length,
      1
    );
  });

  test("each request is logged as one line, without its body", async () => {
    await server.put("p", {
      name: "secret-name",
      project: sampleProject({ secret: "hunter2" }),
      baseRevision: 0,
    });
    await server.call("GET", "/projects/p?token=abc");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(server.lines.length, 2);
    assert.match(server.lines[0], /^\S+ PUT \/projects\/p 200 \d+ms$/);
    assert.match(server.lines[1], /^\S+ GET \/projects\/p 200 \d+ms$/);
  });
});

describe("a server served under a base path", () => {
  test("the API answers under it only", async () => {
    const based = await startTestServer({ basePath: "/api" });
    try {
      assert.equal((await based.call("GET", "/healthz")).status, 200);
      assert.equal(
        (
          await based.put("p", {
            name: "P",
            project: sampleProject(),
            baseRevision: 0,
          })
        ).status,
        200
      );
      const outside = await fetch(
        `${based.url.replace(/\/api$/, "")}/projects`
      );
      assert.equal(outside.status, 404);
    } finally {
      await based.close();
    }
  });
});

describe("the API without a socket", () => {
  test("handle() answers a request object", async () => {
    const store = new ProjectStore({ file: ":memory:" });
    const api = createApi(store);
    const body = Buffer.from(
      JSON.stringify({
        name: "Direct",
        project: sampleProject(),
        baseRevision: 0,
      })
    );
    const saved = await api.handle({
      method: "PUT",
      url: "/projects/d",
      contentType: "application/json",
      body: async () => body,
    });
    assert.equal(saved.status, 200);
    const read = await api.handle({
      method: "GET",
      url: "/projects/d",
      contentType: undefined,
      body: async () => assert.fail("a GET has no body to read"),
    });
    assert.equal(JSON.parse(read.body).name, "Direct");
    store.close();
  });
});

describe("saves whose bodies are still arriving", () => {
  const put = (id, body) => ({
    method: "PUT",
    url: `/projects/${id}`,
    contentType: "application/json",
    body,
  });
  const bytes = (id) =>
    Buffer.from(
      JSON.stringify({ name: id, project: sampleProject(), baseRevision: 0 })
    );
  const turns = async () => {
    for (let n = 0; n < 5; n++) await new Promise((r) => setImmediate(r));
  };

  test("a slow body doesn't hold up another save, and each is written against what is there by then", async () => {
    const store = new ProjectStore({ file: ":memory:" });
    const api = createApi(store);
    const gate = Promise.withResolvers();
    const slow = api.handle(
      put("a", async () => {
        await gate.promise;
        return bytes("a");
      })
    );
    const other = await api.handle(put("b", async () => bytes("b")));
    assert.equal(other.status, 200);
    // The same project, arriving whole while the slow one is still on its way.
    const quick = await api.handle(put("a", async () => bytes("a")));
    assert.equal(quick.status, 200);
    gate.resolve();
    assert.equal((await slow).status, 409);
    assert.equal(store.get("a").revision, 1);
    store.close();
  });

  test("no more than eight bodies are read at once", async () => {
    const store = new ProjectStore({ file: ":memory:" });
    const api = createApi(store);
    const gates = [];
    const saves = Array.from({ length: 10 }, (_, n) =>
      api.handle(
        put(`p${n}`, async () => {
          const gate = Promise.withResolvers();
          gates.push(() => gate.resolve(bytes(`p${n}`)));
          return gate.promise;
        })
      )
    );
    await turns();
    assert.equal(gates.length, 8);
    gates[0]();
    await turns();
    assert.equal(gates.length, 9);
    for (let n = 1; n < 10; n++) {
      gates[n]();
      await turns();
    }
    for (const saved of await Promise.all(saves))
      assert.equal(saved.status, 200);
    store.close();
  });

  test("a write that fails doesn't hold up the next", async () => {
    const store = new ProjectStore({ file: ":memory:" });
    const api = createApi(store);
    const first = api.handle(
      put("a", async () => {
        throw new Error("the request ended early");
      })
    );
    const second = api.handle(put("b", async () => bytes("b")));
    await assert.rejects(first, /ended early/);
    assert.equal((await second).status, 200);
    assert.equal(store.get("b").revision, 1);
    store.close();
  });

  test("a write that is too large is answered 413 and the next goes on", async () => {
    const store = new ProjectStore({ file: ":memory:" });
    const api = createApi(store);
    const first = api.handle(
      put("a", async () => {
        throw new BodyTooLargeError();
      })
    );
    const second = api.handle(put("b", async () => bytes("b")));
    assert.equal((await first).status, 413);
    assert.equal((await second).status, 200);
    store.close();
  });
});

describe("a restart", () => {
  test("keeps projects, tombstones and history", async () => {
    const dir = mkdtempSync(join(tmpdir(), "perfboard-server-restart-"));
    const first = await startTestServer({ dir });
    try {
      await first.put("kept", {
        name: "Kept",
        project: sampleProject({ v: 1 }),
        baseRevision: 0,
      });
      await first.put("kept", {
        name: "Kept",
        project: sampleProject({ v: 2 }),
        baseRevision: 1,
      });
      await first.put("gone", {
        name: "Gone",
        project: sampleProject(),
        baseRevision: 0,
      });
      await first.call("DELETE", "/projects/gone?baseRevision=1");
      const before = (await first.call("GET", "/projects")).json;

      await first.restart();

      assert.deepEqual((await first.call("GET", "/projects")).json, before);
      const kept = await first.call("GET", "/projects/kept");
      assert.equal(kept.json.revision, 2);
      assert.equal(kept.json.project.v, 2);
      assert.equal(
        (await first.call("GET", "/projects/kept/revisions/1")).json.project.v,
        1
      );
      assert.equal((await first.call("GET", "/projects/gone")).status, 410);
      const next = await first.put("kept", {
        name: "Kept",
        project: sampleProject({ v: 3 }),
        baseRevision: 2,
      });
      assert.equal(next.json.revision, 3);
    } finally {
      await first.close({ keepFiles: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
