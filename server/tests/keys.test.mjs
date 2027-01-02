/** API keys: what making, using and losing one does. Who may use which route is in auth.test.mjs. */
import assert from "node:assert/strict";
import { request } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, test } from "node:test";
import { createApi } from "../src/api.ts";
import { Accounts } from "../src/auth/accounts.ts";
import { createAuth } from "../src/auth/routes.ts";
import { authSettings } from "../src/auth/settings.ts";
import { tokenHash } from "../src/auth/tokens.ts";
import { ProjectStore } from "../src/store.ts";
import {
  browser,
  PASSWORD,
  PUBLIC_URL,
  save,
  SETTINGS,
  startAuthServer,
} from "./auth-support.mjs";
import { startTestServer } from "./support.mjs";

let open = [];
async function serve(options) {
  const server = await startAuthServer(options);
  open.push(server);
  return server;
}
afterEach(async () => {
  for (const server of open.splice(0)) await server.close();
});

const pause = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));
const outcome = (result) => [result.status, result.json?.error];
const bearer = (key) => ({ Authorization: `Bearer ${key}` });
const KEY = /^pbd_[A-Za-z0-9_-]{43}$/;

/** A key of the signed-in page's, made the way the editor makes it. */
async function makeKey(page, scope = "write", name = "agent") {
  const made = await page.post("/me/keys", { name, scope });
  assert.equal(made.status, 200, made.text);
  return made.json;
}

/** Calls made with a key and nothing else. */
const agent = (server, key) => ({
  call: (method, path, body, headers) =>
    server.call(method, path, {
      body,
      headers: { ...bearer(key), ...headers },
    }),
});

describe("making and deleting keys", () => {
  test("a key is shown once, and listed after by its last 4 characters", async () => {
    let at = 1_800_000_000_000;
    const server = await serve({ now: () => at });
    const ann = server.seed("ann");
    const first = await makeKey(ann, "read", "  Claude at home  ");
    assert.match(first.key, KEY);
    assert.deepEqual(first, {
      key: first.key,
      id: first.id,
      name: "Claude at home",
      scope: "read",
      last4: first.key.slice(-4),
      createdAt: at,
      lastUsedAt: null,
    });
    const second = await makeKey(ann, "write", "second");
    const listed = await ann.get("/me/keys");
    const { key: _, ...shown } = first;
    const { key: __, ...newer } = second;
    assert.deepEqual(listed.json, { keys: [newer, shown] });
    assert.equal(listed.text.includes(first.key), false);
    // Of the key only its SHA-256 is kept.
    const raw = new DatabaseSync(server.file);
    const rows = JSON.stringify(raw.prepare("SELECT * FROM api_keys").all());
    raw.close();
    assert.equal(rows.includes(first.key), false);
    assert.equal(rows.includes(tokenHash(first.key)), true);
  });

  test("a name is 1 to 60 characters without control characters, a scope read or write", async () => {
    const server = await serve();
    const ann = server.seed("ann");
    for (const name of [
      undefined,
      "",
      "   ",
      5,
      "x".repeat(61),
      "a\nb",
      "a\u0000b",
      "a\u007fb",
    ])
      assert.deepEqual(
        outcome(await ann.post("/me/keys", { name, scope: "read" })),
        [400, "invalid-name"],
        JSON.stringify(name)
      );
    for (const scope of [undefined, "", "admin", "READ", ["write"]])
      assert.deepEqual(
        outcome(await ann.post("/me/keys", { name: "n", scope })),
        [400, "invalid-scope"],
        JSON.stringify(scope)
      );
    await makeKey(ann, "read", "𝕏".repeat(60));
    assert.equal((await ann.get("/me/keys")).json.keys.length, 1);
  });

  test("a person has 20 at most", async () => {
    const server = await serve();
    const ann = server.seed("ann");
    const bob = server.seed("bob");
    const keys = [];
    for (let n = 0; n < 20; n++) keys.push(await makeKey(ann));
    assert.deepEqual(
      outcome(await ann.post("/me/keys", { name: "n", scope: "read" })),
      [409, "key-limit"]
    );
    await makeKey(bob);
    await ann.call("DELETE", `/me/keys/${keys[0].id}`);
    await makeKey(ann);
  });

  test("a key can't make, list or delete keys, not even beside its person's cookie", async () => {
    const server = await serve();
    const ann = server.seed("ann");
    const { key, id } = await makeKey(ann);
    for (const headers of [{}, { Cookie: ann.cookie, Origin: PUBLIC_URL }]) {
      const by = agent(server, key);
      for (const [method, path, body] of [
        ["POST", "/me/keys", { name: "another", scope: "write" }],
        ["GET", "/me/keys"],
        ["DELETE", `/me/keys/${id}`],
      ])
        assert.deepEqual(
          outcome(await by.call(method, path, body, headers)),
          [403, "key-not-allowed"],
          `${method} ${path}`
        );
    }
    assert.equal((await ann.get("/me/keys")).json.keys.length, 1);
  });

  test("only one's own can be deleted, and that ends it", async () => {
    const server = await serve();
    const ann = server.seed("ann");
    const bob = server.seed("bob");
    const { key, id } = await makeKey(ann);
    const other = await bob.call("DELETE", `/me/keys/${id}`);
    assert.equal(other.status, 200);
    assert.equal((await agent(server, key).call("GET", "/key")).status, 200);
    assert.equal((await ann.call("DELETE", `/me/keys/${id}`)).status, 200);
    assert.equal((await ann.call("DELETE", `/me/keys/${id}`)).status, 200);
    const gone = await agent(server, key).call("GET", "/key");
    assert.deepEqual(outcome(gone), [401, "bad-key"]);
    assert.equal(gone.headers.get("www-authenticate"), "Bearer");
  });
});

describe("a request made by key", () => {
  test("GET /key says whose it is", async () => {
    const server = await serve();
    const ann = server.seed("ann");
    const { key } = await makeKey(ann, "read", "laptop");
    const who = await agent(server, key).call("GET", "/key");
    assert.deepEqual(who.json, {
      user: { id: ann.me.id, username: "ann" },
      name: "laptop",
      scope: "read",
    });
    // The scheme in any case, as HTTP has it.
    const lower = await server.call("GET", "/key", {
      headers: { Authorization: `bearer  ${key}` },
    });
    assert.equal(lower.status, 200);
  });

  test("anything else in a Bearer header is a bad key, whatever cookie comes with it", async () => {
    const server = await serve();
    const ann = server.seed("ann");
    const { key } = await makeKey(ann);
    for (const value of [
      "Bearer",
      "Bearer ",
      `Bearer ${key}x`,
      `Bearer ${key.slice(0, -1)}`,
      `Bearer ${key} ${key}`,
      `Bearer pbd_${"A".repeat(43)}`,
    ]) {
      const headers = { Authorization: value, Cookie: ann.cookie };
      for (const path of ["/projects", "/me", "/admin/users", "/nothing"]) {
        const result = await server.call("GET", path, {
          headers: { ...headers, "X-Perfboard-User": ann.me.id },
        });
        const expected =
          path === "/nothing" ? [404, "not-found"] : [401, "bad-key"];
        assert.deepEqual(outcome(result), expected, `${value} ${path}`);
      }
    }
    // Nor does sign-out end the cookie's session.
    await server.call("POST", "/sign-out", {
      headers: {
        Authorization: "Bearer x",
        Cookie: ann.cookie,
        Origin: PUBLIC_URL,
      },
    });
    assert.equal((await ann.get("/projects")).status, 200);
  });

  test("a proxy's basic auth leaves the cookie, and its Origin check, to decide", async () => {
    const server = await serve();
    const ann = server.seed("ann");
    const { key } = await makeKey(ann);
    await ann.put("a", save("A"));
    const basic = `Basic ${Buffer.from("ann:x").toString("base64")}`;
    const ask = (method, path, headers, body) =>
      server.call(method, path, { headers, body });
    for (const Authorization of [basic, "", key, `Token ${key}`]) {
      const signedIn = {
        Authorization,
        Cookie: ann.cookie,
        "X-Perfboard-User": ann.me.id,
      };
      const { json: me } = await ask("GET", "/me", signedIn);
      assert.equal(me.user?.username, "ann", Authorization);
      for (const path of ["/projects", "/projects/a"])
        assert.equal(
          (await ask("GET", path, signedIn)).status,
          200,
          `${Authorization} ${path}`
        );
      // Without the cookie it lets nobody in, and never counts as a key.
      assert.deepEqual(
        outcome(await ask("GET", "/projects", { Authorization })),
        [401, "signed-out"]
      );
      assert.deepEqual(outcome(await ask("GET", "/key", signedIn)), [
        401,
        "bad-key",
      ]);
      // Another site's page gets no further with it than without.
      for (const origin of [{}, { Origin: "https://evil.example" }])
        assert.deepEqual(
          outcome(
            await ask(
              "PUT",
              "/projects/a",
              { ...signedIn, ...origin },
              save("Evil", 1)
            )
          ),
          [403, "bad-origin"]
        );
    }
    const headers = {
      Authorization: basic,
      Cookie: ann.cookie,
      Origin: PUBLIC_URL,
      "X-Perfboard-User": ann.me.id,
    };
    const saved = await ask("PUT", "/projects/a", headers, save("A2", 1));
    assert.equal(saved.status, 200);
    // It's the person's own save, not one by key.
    const { json } = await ann.get("/projects/a/revisions");
    assert.ok(json.revisions.every((each) => !each.byKey));
    assert.equal((await ask("POST", "/sign-out", headers)).status, 200);
    assert.equal((await ann.get("/projects")).status, 401);
  });

  test("works on its person's own projects, without Origin or a user named", async () => {
    const server = await serve();
    const ann = server.seed("ann");
    const bob = server.seed("bob");
    await bob.put("bobs", save("Bob's"));
    const by = agent(server, (await makeKey(ann)).key);
    assert.equal((await by.call("PUT", "/projects/a", save("A"))).status, 200);
    // A foreign Origin changes nothing, and no answer lets another site read one.
    const again = await by.call("PUT", "/projects/a", save("A2", 1), {
      Origin: "https://evil.example",
    });
    assert.equal(again.status, 200);
    assert.equal(again.headers.get("access-control-allow-origin"), null);
    assert.deepEqual(
      (await by.call("GET", "/projects")).json.projects.map((each) => each.id),
      ["a"]
    );
    assert.equal((await by.call("GET", "/projects/bobs")).status, 404);
    assert.deepEqual(
      outcome(await by.call("PUT", "/projects/bobs", save("Mine", 1))),
      [403, "id-taken"]
    );
    assert.equal((await ann.get("/projects/a")).json.name, "A2");
    const named = await by.call("GET", "/projects", undefined, {
      "X-Perfboard-User": ann.me.id,
    });
    assert.equal(named.status, 200);
    const wrong = await by.call("GET", "/projects", undefined, {
      "X-Perfboard-User": bob.me.id,
    });
    assert.deepEqual(outcome(wrong), [409, "other-user"]);
  });

  test("keeps working through password changes, and stops while its person is blocked", async () => {
    const server = await serve();
    const admin = server.seed("admin", { admin: true });
    const ann = server.seed("ann");
    const by = agent(server, (await makeKey(ann)).key);
    const works = async () => (await by.call("GET", "/projects")).status;
    await ann.call("PUT", "/me/password", { body: { password: PASSWORD } });
    server.accounts().setPassword(ann.me.id, "changed", "");
    await ann.post("/sign-out", { everywhere: true });
    const reset = server.accounts().createReset(ann.me.id, null).token;
    await browser(server).post("/invites/use", {
      token: reset,
      password: PASSWORD,
    });
    assert.equal(await works(), 200);
    const block = (blocked) =>
      admin.call("PATCH", `/admin/users/${ann.me.id}`, { body: { blocked } });
    await block(true);
    assert.deepEqual(outcome(await by.call("GET", "/projects")), [
      403,
      "blocked",
    ]);
    await block(false);
    assert.equal(await works(), 200);
    await admin.call("DELETE", `/admin/users/${ann.me.id}`, {
      body: { projects: "delete" },
    });
    assert.equal(await works(), 401);
    const raw = new DatabaseSync(server.file);
    assert.equal(raw.prepare("SELECT count(*) AS n FROM api_keys").get().n, 0);
    raw.close();
  });

  test("its last use is written at most every 5 minutes", async () => {
    let at = 1_800_000_000_000;
    const server = await serve({ now: () => at });
    const ann = server.seed("ann");
    const by = agent(server, (await makeKey(ann)).key);
    const used = async () =>
      (await ann.get("/me/keys")).json.keys[0].lastUsedAt;
    assert.equal(await used(), null);
    const first = at;
    await by.call("GET", "/key");
    assert.equal(await used(), first);
    at += 5 * 60_000 - 1;
    await by.call("GET", "/key");
    assert.equal(await used(), first);
    at += 1;
    await by.call("GET", "/key");
    assert.equal(await used(), at);
  });
});

/** A PUT by key whose body is held back after its first bytes. */
function slowPut(server, key, id) {
  const body = JSON.stringify(save("slow"));
  const { promise, resolve, reject } = Promise.withResolvers();
  const sent = request(
    `${server.url}/projects/${id}`,
    {
      method: "PUT",
      headers: {
        ...bearer(key),
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body),
      },
    },
    (response) => {
      let text = "";
      response.on("data", (chunk) => (text += chunk));
      response.on("end", () =>
        resolve({ status: response.statusCode, json: JSON.parse(text) })
      );
    }
  );
  sent.on("error", reject);
  sent.write(body.slice(0, 10));
  return { answered: promise, finish: () => sent.end(body.slice(10)) };
}

/** The API with accounts and no socket, with one user and a way to call it. */
function bareApi(t) {
  const store = new ProjectStore({ file: ":memory:" });
  t.after(() => store.close());
  const auth = createAuth({ store, settings: SETTINGS, log: () => {} });
  const api = createApi(store, { auth });
  const accounts = new Accounts(store);
  const { token } = accounts.createJoinInvite(false, null);
  const { userId } = accounts.join(tokenHash(token), "ann", {
    passwordHash: "unset",
  });
  const cookie = `__Host-pbd_session=${accounts.startSession(userId)}`;
  const { key } = accounts.createKey(userId, "agent", "write");
  const call = (method, url, { body, ...more }) =>
    api.handle({
      method,
      url,
      contentType: "application/json",
      body: body ?? (async () => Buffer.from(JSON.stringify(save()))),
      ...more,
    });
  return {
    store,
    accounts,
    userId,
    byKey: (method, url, body) =>
      call(method, url, { body, authorization: `Bearer ${key}` }),
    byCookie: (method, url, body) =>
      call(method, url, { body, cookie, user: userId, origin: PUBLIC_URL }),
  };
}

describe("the scope of a key", () => {
  test("a read key's save is refused before its body is read", async () => {
    const server = await serve();
    const ann = server.seed("ann");
    const { key } = await makeKey(ann, "read");
    const slow = slowPut(server, key, "a");
    const answer = await Promise.race([slow.answered, pause(1000)]);
    assert.deepEqual(outcome(answer), [403, "read-only-key"]);
    slow.finish();
  });

  test("a key deleted, or its person blocked, while the body comes in writes nothing", async () => {
    const server = await serve();
    const ann = server.seed("ann");
    const all = server.accounts();
    const { key, id } = await makeKey(ann);
    const deleted = slowPut(server, key, "a");
    await pause();
    all.deleteKey(ann.me.id, id);
    deleted.finish();
    assert.deepEqual(outcome(await deleted.answered), [401, "bad-key"]);

    const other = await makeKey(ann);
    const blocked = slowPut(server, other.key, "b");
    await pause();
    all.update(ann.me.id, { blocked: true });
    blocked.finish();
    assert.deepEqual(outcome(await blocked.answered), [403, "blocked"]);
    assert.equal(server.store.get("a"), undefined);
    assert.equal(server.store.get("b"), undefined);
  });

  test("and is looked at again once the body has come", async (t) => {
    const { store, byKey } = bareApi(t);
    const result = await byKey("PUT", "/projects/a", async () => {
      store.statement("UPDATE api_keys SET scope = 'read'").run();
      return Buffer.from(JSON.stringify(save()));
    });
    assert.equal(result.status, 403);
    assert.equal(JSON.parse(result.body).error, "read-only-key");
    assert.equal(store.get("a"), undefined);
  });
});

describe("a person's allowance is one, for their browser and their keys", () => {
  test("of 2 downloads", async (t) => {
    const { byKey, byCookie } = bareApi(t);
    await byCookie("PUT", "/projects/a");
    const first = await byCookie("GET", "/projects/a");
    const second = await byCookie("GET", "/projects/a");
    let third;
    const waiting = byKey("GET", "/projects/a").then(
      (response) => (third = response)
    );
    await pause(20);
    assert.equal(third, undefined);
    first.sent();
    assert.equal((await waiting).status, 200);
    second.sent();
    third.sent();
  });

  test("of 2 saves at once", async (t) => {
    const { byKey, byCookie } = bareApi(t);
    const gates = [];
    const body = () => {
      const gate = Promise.withResolvers();
      gates.push(() => gate.resolve(Buffer.from(JSON.stringify(save()))));
      return gate.promise;
    };
    const saves = [
      byCookie("PUT", "/projects/a", body),
      byCookie("PUT", "/projects/b", body),
      byKey("PUT", "/projects/c", body),
    ];
    await pause(20);
    assert.equal(gates.length, 2);
    gates[0]();
    await pause(20);
    assert.equal(gates.length, 3);
    gates[1]();
    gates[2]();
    for (const result of await Promise.all(saves))
      assert.equal(result.status, 200);
  });
});

/** A store with one user: saves as the person's browser makes them, and as a key does. */
function twoHands(t, options = {}) {
  let at = 1_800_000_000_000;
  const store = new ProjectStore({
    file: ":memory:",
    now: () => (at += 1000),
    ...options,
  });
  t.after(() => store.close());
  const accounts = new Accounts(store);
  const { token } = accounts.createJoinInvite(false, null);
  const { userId } = accounts.join(tokenHash(token), "ann", {
    passwordHash: "x",
  });
  const limits = { projects: 10, bytes: 1_000_000 };
  return {
    store,
    userId,
    person: store.ownedBy(userId, limits),
    key: store.ownedBy(userId, limits, true),
    later: (ms) => (at += ms),
  };
}

const text = (extra) => JSON.stringify(save("p", 0, extra).project);
const numbers = (view, id) => view.revisions(id).map((row) => row.revision);

describe("what a key saves can always be undone", () => {
  test("many big saves over several projects leave each of the person's versions to restore", async () => {
    const server = await serve();
    const ann = server.seed("ann");
    const by = agent(server, (await makeKey(ann)).key);
    const ids = ["one", "two", "three"];
    for (const id of ids)
      await ann.put(id, save(id, 0, { mine: `the ${id} I drew` }));
    // 24 boards of nearly 6 MiB: past a project's 32 MiB of history and the owner's 128.
    const pad = "x".repeat(5_900_000);
    for (let n = 1; n <= 8; n++)
      for (const id of ids) {
        const saved = await by.call(
          "PUT",
          `/projects/${id}`,
          save(id, n, { pad, n })
        );
        assert.equal(saved.status, 200, saved.text);
        const own = await ann.get(`/projects/${id}/revisions/1`);
        assert.equal(own.status, 200, `${id} after ${n}`);
        assert.equal(own.json.project.mine, `the ${id} I drew`);
      }
    for (const id of ids) {
      const { revisions } = (await ann.get(`/projects/${id}/revisions`)).json;
      // The rest of the history did give way.
      assert.ok(revisions.length < 9, `${id}: ${revisions.length}`);
      assert.deepEqual(revisions.at(-1).revision, 1);
      assert.equal("byKey" in revisions.at(-1), false);
      assert.equal(revisions[0].byKey, true);
      const own = (await ann.get(`/projects/${id}/revisions/1`)).json;
      const restored = await ann.put(id, {
        name: id,
        project: own.project,
        baseRevision: 9,
      });
      assert.equal(restored.status, 200, restored.text);
      assert.equal(
        (await ann.get(`/projects/${id}`)).json.project.mine,
        `the ${id} I drew`
      );
    }
  });

  test("nor do many small ones, within an hour or over months", (t) => {
    const { person, key, later } = twoHands(t);
    for (const id of ["burst", "slow"]) {
      person.put(id, "p", text({ n: "older" }), 0);
      person.put(id, "p", text({ n: "mine" }), 1);
    }
    for (let n = 2; n < 60; n++) key.put("burst", "p", text({ n }), n);
    for (let n = 2; n < 60; n++) {
      later(2 * 24 * 60 * 60_000);
      key.put("slow", "p", text({ n }), n);
    }
    for (const id of ["burst", "slow"]) {
      assert.equal(numbers(person, id).at(-1), 2, id);
      assert.equal(person.revision(id, 2).body, text({ n: "mine" }), id);
      // Only the newest of the person's own is held to; older ones are ordinary history.
      assert.equal(person.revision(id, 1), undefined, id);
    }
    // Once the person saves again, that one is held and the old one is ordinary history too.
    later(40 * 24 * 60 * 60_000);
    person.put("burst", "p", text({ n: "mine again" }), 60);
    for (let n = 61; n < 100; n++) key.put("burst", "p", text({ n }), n);
    assert.equal(person.revision("burst", 61).body, text({ n: "mine again" }));
    assert.equal(person.revision("burst", 2), undefined);
  });

  test("the owner's cap still holds for everything else", (t) => {
    const size = Buffer.byteLength(text({ n: 100 }));
    for (const ownerBytes of [0, 3 * size]) {
      const { person, key } = twoHands(t, { ownerBytes });
      const ids = ["a", "b", "c", "d"];
      const heads = {};
      const own = {};
      for (let round = 0; round < 12; round++)
        for (const id of ids) {
          // The person saves now and then, the key the rest of the time.
          const who = round % 5 === 0 ? person : key;
          const base = heads[id] ?? 0;
          who.put(id, "p", text({ n: 100 + round }), base);
          heads[id] = base + 1;
          if (who === person) own[id] = base + 1;
          let history = 0;
          for (const each of ids) {
            if (!heads[each]) continue;
            for (const row of person.revisions(each)) {
              if (row.revision === own[each]) continue;
              if (row.revision !== heads[each]) history += row.size;
            }
            assert.ok(person.revision(each, own[each]), `${each} ${round}`);
          }
          assert.ok(history <= ownerBytes, `${history} > ${ownerBytes}`);
        }
    }
  });

  test("a deleted project's is no longer held, and no key can delete one", (t) => {
    const { person, key } = twoHands(t, { ownerBytes: 0 });
    person.put("a", "p", text({ n: "mine" }), 0);
    key.put("a", "p", text({ n: 2 }), 1);
    assert.deepEqual(numbers(person, "a"), [2, 1]);
    person.remove("a", 2);
    assert.deepEqual(numbers(person, "a"), []);
  });

  test("the kept version counts toward the person's bytes while it isn't the current one", async () => {
    const base = Buffer.byteLength(text({ pad: "" }));
    const server = await serve({
      settings: { maxUserBytes: 2 * base + 250 },
    });
    const admin = server.seed("admin", { admin: true });
    const ann = server.seed("ann");
    const by = agent(server, (await makeKey(ann)).key);
    const board = (pad, baseRevision, fill = "x") =>
      save("p", baseRevision, { pad: fill.repeat(pad) });
    // Other letters than the person's, so the same size is never the same board.
    const asKey = (pad, baseRevision, id = "a") =>
      by.call("PUT", `/projects/${id}`, board(pad, baseRevision, "y"));
    const counted = async () =>
      (await admin.get("/admin/users")).json.users.find(
        (user) => user.username === "ann"
      ).bytes;

    assert.equal((await ann.put("a", board(100, 0))).status, 200);
    assert.equal(await counted(), base + 100);
    assert.equal((await asKey(100, 1)).status, 200);
    assert.equal(await counted(), 2 * base + 200);
    // Neither a bigger one over it nor another project fits beside the kept one.
    assert.deepEqual(outcome(await asKey(151, 2)), [413, "storage-full"]);
    assert.deepEqual(outcome(await asKey(0, 0, "b")), [413, "storage-full"]);
    assert.deepEqual(outcome(await ann.put("b", board(0, 0))), [
      413,
      "storage-full",
    ]);
    // Only the current one is replaced under the key, so a smaller one makes room.
    assert.equal((await asKey(150, 2)).status, 200);
    assert.equal((await asKey(10, 3)).status, 200);
    assert.equal(await counted(), 2 * base + 110);
    // The person's own save lets the kept one go.
    assert.equal((await ann.put("a", board(200, 4))).status, 200);
    assert.equal(await counted(), base + 200);
    // And a key's over that needs room for both.
    assert.deepEqual(outcome(await asKey(0, 5)), [200, undefined]);
    assert.equal(await counted(), 2 * base + 200);
    await ann.call("DELETE", "/projects/a?baseRevision=6");
    assert.equal(await counted(), 0);
    // A key that brings a deleted project back brings the person's own back under it.
    assert.equal((await asKey(20, 7)).status, 200);
    assert.equal(await counted(), 2 * base + 220);
  });

  test("revisions say which were saved by key, only with accounts", async () => {
    const server = await serve();
    const ann = server.seed("ann");
    const by = agent(server, (await makeKey(ann)).key);
    await ann.put("a", save("p", 0));
    await by.call("PUT", "/projects/a", save("q", 1));
    const listed = (await by.call("GET", "/projects/a/revisions")).json;
    assert.deepEqual(
      listed.revisions.map((row) => [row.revision, row.byKey]),
      [
        [2, true],
        [1, undefined],
      ]
    );
    assert.equal("byKey" in listed.revisions[1], false);
    const off = await startTestServer({ dir: server.dir });
    open.push(off);
    const without = (await off.call("GET", "/projects/a/revisions")).json;
    assert.equal(
      without.revisions.some((row) => "byKey" in row),
      false
    );
  });
});

describe("a key stays secret", () => {
  test("none is in the log or in any answer but the one that made it", async () => {
    const server = await serve();
    const ann = server.seed("ann");
    const { key } = await makeKey(ann);
    const read = (await makeKey(ann, "read")).key;
    const texts = [];
    const by = async (given, method, path, body, headers) =>
      texts.push(
        (await agent(server, given).call(method, path, body, headers)).text
      );
    await by(key, "GET", "/key");
    await by(key, "PUT", "/projects/a", save());
    await by(read, "PUT", "/projects/a", save("x", 1));
    await by(key, "DELETE", "/projects/a?baseRevision=1");
    await by(key, "GET", "/me/keys");
    await by(`${key}x`, "GET", "/projects");
    await by(key, "PUT", "/projects/a", "not a save");
    // Put by mistake where an address is logged.
    await by(key, "GET", `/projects/${key}?key=${read}`);
    await by(key, "GET", `/x/${key}/${read}`);
    texts.push((await ann.get("/me/keys")).text);
    await pause();
    const seen = [...texts, ...server.lines].join("\n");
    assert.equal(seen.includes(key), false);
    assert.equal(seen.includes(read), false);
    assert.match(
      server.lines.join("\n"),
      /GET \/x\/pbd_\.\.\.\/pbd_\.\.\. 404/
    );
  });
});

describe("without accounts", () => {
  test("there are no keys, and an Authorization header changes nothing", async () => {
    const server = await startTestServer();
    open.push(server);
    const headers = bearer("anything");
    assert.equal((await server.call("GET", "/key", { headers })).status, 404);
    assert.equal(
      (await server.call("GET", "/me/keys", { headers })).status,
      404
    );
    const saved = await server.put("a", save(), headers);
    assert.equal(saved.status, 200);
    assert.equal(
      (await server.call("DELETE", "/projects/a?baseRevision=1", { headers }))
        .status,
      200
    );
  });
});

describe("MCP_URL", () => {
  const good = { AUTH: "on", PUBLIC_URL };

  test("is optional, and shown with the keys when set", async () => {
    assert.equal(authSettings(good).mcpUrl, undefined);
    for (const [MCP_URL, shown] of [
      ["https://boards.example/mcp", "https://boards.example/mcp"],
      ["https://mcp.example/", "https://mcp.example"],
      ["http://localhost:8090/mcp", "http://localhost:8090/mcp"],
    ])
      assert.equal(authSettings({ ...good, MCP_URL }).mcpUrl, shown);
    const server = await serve({
      settings: { mcpUrl: "https://boards.example/mcp" },
    });
    const listed = await server.seed("ann").get("/me/keys");
    assert.equal(listed.json.mcpUrl, "https://boards.example/mcp");
  });

  test("is refused as PUBLIC_URL is, without saying what was in it", () => {
    for (const MCP_URL of [
      "boards.example/mcp",
      "http://boards.example/mcp",
      "https://me:hunter2@boards.example/mcp",
      "https://boards.example/mcp?token=hunter2",
    ])
      assert.throws(
        () => authSettings({ ...good, MCP_URL }),
        (error) =>
          error.message.startsWith("MCP_URL must be") &&
          !error.message.includes("hunter2"),
        MCP_URL
      );
  });
});
