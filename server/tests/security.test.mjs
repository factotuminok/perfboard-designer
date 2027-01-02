/** Each test here is an attack, or a mistake in setting up, that the server has to hold against. */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, test } from "node:test";
import { promisify } from "node:util";
import { createApi } from "../src/api.ts";
import { Accounts } from "../src/auth/accounts.ts";
import { Passwords } from "../src/auth/passwords.ts";
import { createAuth } from "../src/auth/routes.ts";
import { authSettings } from "../src/auth/settings.ts";
import { tokenHash } from "../src/auth/tokens.ts";
import { ProjectStore } from "../src/store.ts";
import {
  browser,
  inviteToken,
  PASSWORD,
  PUBLIC_URL,
  save,
  SETTINGS,
  startAuthServer,
} from "./auth-support.mjs";
import { sampleProject, startTestServer } from "./support.mjs";

let open = [];
let sockets = [];
async function serve(options) {
  const server = await startAuthServer(options);
  open.push(server);
  return server;
}
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const server of open.splice(0)) await server.close();
});

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** What `promise` gives within `ms`, or "nothing yet". */
const within = (ms, promise) =>
  Promise.race([promise, pause(ms).then(() => "nothing yet")]);

const SERVER = join(import.meta.dirname, "../src/server.ts");
const ADMIN_LINK = join(import.meta.dirname, "../src/admin-link.ts");
const mode = (file) => statSync(file).mode & 0o777;

/** The API with accounts and no socket, and a way to make users in its store. */
function bareApi(t) {
  const store = new ProjectStore({ file: ":memory:" });
  t.after(() => store.close());
  const auth = createAuth({ store, settings: SETTINGS, log: () => {} });
  const accounts = new Accounts(store);
  return {
    store,
    accounts,
    api: createApi(store, { auth }),
    user(name) {
      const { token } = accounts.createJoinInvite(false, null);
      const { userId } = accounts.join(tokenHash(token), name, {
        passwordHash: "unset",
      });
      return {
        id: userId,
        cookie: `__Host-pbd_session=${accounts.startSession(userId)}`,
      };
    },
  };
}

/**
 * A request that sends its headers and the first byte of a body and no more, until told to.
 * `answered` is the status it gets.
 */
function slow(server, method, path, headers = {}) {
  const { promise, resolve } = Promise.withResolvers();
  const sent = request(
    `${server.url}${path}`,
    {
      method,
      agent: false,
      headers: {
        "Content-Type": "application/json",
        "Content-Length": 16000,
        Origin: PUBLIC_URL,
        ...headers,
      },
    },
    (response) => {
      response.resume();
      resolve(response.statusCode);
    }
  );
  sent.on("error", () => resolve("cut off"));
  sent.write("{");
  sockets.push(sent);
  return { answered: promise };
}

describe("a body is never the server's answer", () => {
  test("a body shaped like a response, on every route that reads one", async () => {
    const server = await serve();
    const admin = server.seed("admin", { admin: true });
    const other = server.seed("other");
    const forged = {
      status: 299,
      contentType: "text/pwned",
      headers: { "X-Pwned": "1", "Content-Length": "0" },
      body: "HTTP/1.1 200 OK\r\n\r\npwned",
    };
    for (const [method, path] of [
      ["POST", "/sign-in"],
      ["POST", "/invites/check"],
      ["POST", "/invites/use"],
      ["POST", "/oauth/github/start"],
      ["PUT", "/me/password"],
      ["POST", "/admin/invites"],
      ["PATCH", `/admin/users/${other.me.id}`],
      ["DELETE", `/admin/users/${other.me.id}`],
      ["PUT", "/projects/p"],
      // Last, as it ends the session.
      ["POST", "/sign-out"],
    ]) {
      const result = await admin.call(method, path, { body: forged });
      const where = `${method} ${path}: ${result.status} ${result.text}`;
      assert.notEqual(result.status, 299, where);
      assert.equal(result.headers.get("x-pwned"), null, where);
      assert.match(
        result.headers.get("content-type"),
        /^application\/json/,
        where
      );
      assert.equal(
        Number(result.headers.get("content-length")),
        Buffer.byteLength(result.text),
        where
      );
    }
  });
});

describe("bodies sent before signing in", () => {
  const from = (address) => ({ "X-Forwarded-For": address });

  test("only 8 of one address are held, then 503, and others are served", async () => {
    const server = await serve({ settings: { trustProxy: 1 } });
    for (let n = 0; n < 8; n++)
      slow(server, "POST", "/sign-in", from("10.0.0.1"));
    await pause(100);
    const next = slow(server, "POST", "/sign-out", from("10.0.0.1"));
    assert.equal(await within(1000, next.answered), 503);
    const other = browser(server).signIn("ann", "guess", from("10.0.0.2"));
    assert.equal((await within(2000, other)).status, 401);
  });

  test("an admin can still act while strangers hold every open place", async () => {
    const server = await serve({ settings: { trustProxy: 1 } });
    const admin = server.seed("admin", { admin: true });
    const ann = server.seed("ann");
    // 256 places, over 32 addresses.
    for (let address = 0; address < 32; address++)
      for (let n = 0; n < 8; n++)
        slow(server, "POST", "/sign-in", from(`10.0.1.${address}`));
    await pause(500);
    const next = slow(server, "POST", "/sign-in", from("10.0.2.1"));
    assert.equal(await within(1000, next.answered), 503);
    const blocking = admin.call("PATCH", `/admin/users/${ann.me.id}`, {
      body: { blocked: true },
    });
    assert.equal((await within(1000, blocking)).status, 200);
  });

  test("a signed-in user holds 8 places of their own, not anyone else's", async () => {
    const server = await serve();
    const admin = server.seed("admin", { admin: true });
    const ann = server.seed("ann");
    const own = { Cookie: ann.cookie };
    for (let n = 0; n < 8; n++) slow(server, "PUT", "/me/password", own);
    await pause(100);
    const next = slow(server, "PUT", "/me/password", own);
    assert.equal(await within(1000, next.answered), 503);
    const invite = admin.post("/admin/invites", {});
    assert.equal((await within(1000, invite)).status, 200);
    const stranger = browser(server).signIn("nobody", "guess");
    assert.equal((await within(2000, stranger)).status, 401);
  });

  test("one that doesn't arrive within 5 seconds is 408", async () => {
    const server = await serve();
    const started = Date.now();
    const held = slow(server, "POST", "/sign-in");
    assert.equal(await within(9000, held.answered), 408);
    assert.ok(Date.now() - started >= 4500);
  });

  test("a sender over its limit is told so before its body is read", async () => {
    const server = await serve();
    const page = browser(server);
    for (let n = 0; n < 30; n++)
      await page.post("/invites/check", { token: `no${n}` });
    for (let n = 0; n < 20; n++) await page.signIn(`name${n}`, "guess");
    const admin = server.seed("admin", { admin: true });
    for (const [method, path, headers] of [
      ["POST", "/invites/check"],
      ["POST", "/invites/use"],
      ["POST", "/sign-in"],
      ["PUT", "/me/password", { Cookie: admin.cookie }],
      ["POST", "/sign-in", { Origin: "https://evil.example" }],
    ]) {
      const held = slow(server, method, path, headers);
      assert.equal(
        await within(1000, held.answered),
        headers?.Origin ? 403 : 429,
        path
      );
    }
  });

  test("connections past the server's limit are closed at once", async () => {
    const server = await serve();
    const { port } = new URL(server.url);
    let closed = 0;
    for (let n = 0; n < 600; n++) {
      const socket = connect(Number(port), "127.0.0.1");
      socket.on("error", () => {});
      socket.on("close", () => closed++);
      // Reads, so that it sees the far end close.
      socket.resume();
      sockets.push(socket);
      // In groups the listening queue has room for, or the rest are a second late.
      if (n % 100 === 99) await pause(50);
    }
    for (let n = 0; n < 20 && closed < 600 - 512; n++) await pause(100);
    await pause(100);
    assert.equal(closed, 600 - 512);
  });
});

describe("cookies", () => {
  /** GET /me with exactly these bytes as the Cookie header. */
  const who = (server, cookie) =>
    new Promise((resolve, reject) => {
      const sent = request(
        `${server.url}/me`,
        { headers: { Cookie: cookie } },
        (response) => {
          let text = "";
          response.on("data", (chunk) => (text += chunk));
          response.on("end", () =>
            resolve(JSON.parse(text).user?.username ?? null)
          );
        }
      );
      sent.on("error", reject);
      sent.end();
    });

  test("a look-alike name, or the name twice, is not the session cookie", async () => {
    const server = await serve();
    const ann = server.seed("ann");
    const token = ann.cookies.get("__Host-pbd_session");
    const ours = `__Host-pbd_session=${token}`;
    assert.equal(await who(server, `a=1; ${ours};\tb=2`), "ann");
    // The raw byte 0xA0, which `trim()` takes for a space and a browser doesn't.
    assert.equal(await who(server, `\u00a0${ours}`), null);
    assert.equal(await who(server, `__Host-pbd_session\u00a0=${token}`), null);
    assert.equal(await who(server, `${ours}\u00a0`), null);
    // Another site's cookie of the same name, before or after ours.
    assert.equal(await who(server, `${ours}; __Host-pbd_session=x`), null);
    assert.equal(await who(server, `__Host-pbd_session=x; ${ours}`), null);
  });
});

describe("an admin who loses the trust", () => {
  for (const [name, method, body] of [
    ["blocked", "PATCH", { blocked: true }],
    ["demoted", "PATCH", { admin: false }],
    ["removed", "DELETE", { projects: "delete" }],
  ])
    test(`${name}: the invites and resets they made stop working`, async () => {
      const server = await serve();
      const admin = server.seed("admin", { admin: true });
      const rogue = server.seed("rogue", { admin: true });
      const reset = inviteToken(
        (await rogue.post(`/admin/users/${admin.me.id}/reset`)).json.url
      );
      const invite = inviteToken(
        (await rogue.post("/admin/invites", { admin: true })).json.url
      );
      const theirs = inviteToken(
        (await admin.post("/admin/invites", {})).json.url
      );
      const done = await admin.call(method, `/admin/users/${rogue.me.id}`, {
        body,
      });
      assert.equal(done.status, 200);
      const page = browser(server);
      for (const token of [reset, invite])
        assert.equal(
          (await page.post("/invites/check", { token })).status,
          404
        );
      assert.equal(
        (await page.post("/invites/use", { token: reset, password: PASSWORD }))
          .status,
        404
      );
      assert.equal((await page.join(invite, "backdoor")).status, 404);
      // Another admin's stay.
      assert.equal(
        (await page.post("/invites/check", { token: theirs })).status,
        200
      );
    });
});

describe("deleted projects", () => {
  test("saving and deleting over and over stays within the owner's history cap", (t) => {
    const size = Buffer.byteLength(JSON.stringify(sampleProject({ n: 10 })));
    const store = new ProjectStore({
      file: ":memory:",
      ownerBytes: 3 * size,
      now: (() => {
        let at = 1_000_000;
        return () => (at += 1000);
      })(),
    });
    t.after(() => store.close());
    const accounts = new Accounts(store);
    const { token } = accounts.createJoinInvite(false, null);
    const { userId } = accounts.join(tokenHash(token), "ann", {
      passwordHash: "x",
    });
    const ann = store.ownedBy(userId, { projects: 10, bytes: 1_000_000 });
    const held = () =>
      ann
        .list()
        .flatMap(({ id }) => ann.revisions(id))
        .reduce((sum, revision) => sum + revision.size, 0);
    for (let n = 10; n < 30; n++) {
      ann.put(`p${n}`, "p", JSON.stringify(sampleProject({ n })), 0);
      ann.remove(`p${n}`, 1);
      assert.ok(held() <= 3 * size, `after ${n}: ${held()}`);
    }
    // Every tombstone stays, so other browsers still learn of the deletion.
    assert.equal(ann.list().length, 20);
    assert.equal(ann.get("p10").deleted, true);
    assert.deepEqual(ann.revisions("p10"), []);
    assert.equal(ann.revisions("p29").length, 1);
    // A pruned one can still be saved again from its tombstone.
    const revived = ann.put(
      "p10",
      "p",
      JSON.stringify(sampleProject({ n: 10 })),
      2
    );
    assert.equal(revived.kind, "saved");
  });
});

describe("downloads nobody reads", () => {
  test("only 2 of one user's and 8 in all are held until they have gone", async (t) => {
    const { api, user } = bareApi(t);
    const users = ["ann", "bob", "cat", "dog", "eve"].map(user);
    const call = (who, method, url, body) =>
      api.handle({
        method,
        url,
        contentType: "application/json",
        body: async () => Buffer.from(JSON.stringify(body)),
        cookie: who.cookie,
        user: who.id,
        origin: PUBLIC_URL,
      });
    for (const who of users)
      await call(who, "PUT", `/projects/of-${who.id}`, save());
    const held = [];
    const ask = (who, path = "") =>
      call(who, "GET", `/projects/of-${who.id}${path}`).then((response) =>
        held.push({ who: who.id, response })
      );
    const ann = [ask(users[0]), ask(users[0], "/revisions/1"), ask(users[0])];
    const others = users.slice(1).flatMap((who) => [ask(who), ask(who)]);
    await pause(20);
    assert.equal(held.filter((each) => each.who === users[0].id).length, 2);
    assert.equal(held.length, 8);
    // Each one sent lets another be read.
    for (let n = 0; n < 11; n++) {
      await pause(1);
      held[n].response.sent();
    }
    await Promise.all([...ann, ...others]);
    assert.equal(held.length, 11);
  });

  test("a reader that takes nothing is cut off, and its turn comes back", async () => {
    const server = await serve({ sendTimeoutMs: 1500 });
    const ann = server.seed("ann");
    const bob = server.seed("bob");
    // More than the kernel's buffers take in for a reader that takes nothing.
    await ann.put("big", save("Big", 0, { pad: "x".repeat(6_000_000) }));
    await bob.put("small");
    const get = `GET /projects/big HTTP/1.1\r\nHost: x\r\nCookie: ${ann.cookie}\r\nX-Perfboard-User: ${ann.me.id}\r\n\r\n`;
    const { port } = new URL(server.url);
    const stall = (requests) => {
      const socket = connect(Number(port), "127.0.0.1");
      socket.on("error", () => {});
      socket.pause();
      socket.write(requests);
      sockets.push(socket);
      return socket;
    };
    stall(get);
    stall(get);
    await pause(300);
    const started = Date.now();
    const third = ann.get("/projects/big");
    assert.equal(await within(500, third), "nothing yet");
    assert.equal((await bob.get("/projects/small")).status, 200);
    assert.equal((await third).status, 200);
    assert.ok(Date.now() - started >= 500);
    // Several asked for on one connection, and then it goes: every turn comes back. The third
    // here is two places back in the queue, where Node 24 never closes its response.
    const other = "GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n";
    const piped = stall(get + other + get);
    await pause(200);
    piped.destroy();
    // With one turn taken again, the other has to be free.
    stall(get);
    await pause(100);
    assert.equal((await within(1000, ann.get("/projects/big"))).status, 200);
  });
});

describe("waiting for a turn", () => {
  /** A response or "nothing yet" for each of `n` requests made by `ask`, as they stand now. */
  async function flood(n, ask) {
    const answers = [];
    const all = Array.from({ length: n }, (_, each) =>
      ask(each).then((response) => answers.push(response))
    );
    await pause(50);
    return { answers, all: Promise.all(all) };
  }
  const busy = (answers) => answers.filter((each) => each.status === 503);

  function calls(api) {
    return (who, method, url, { gone, body } = {}) =>
      api.handle({
        method,
        url,
        contentType: "application/json",
        body: body ?? (async () => Buffer.from(JSON.stringify(save()))),
        cookie: who.cookie,
        user: who.id,
        origin: PUBLIC_URL,
        gone,
      });
  }

  test("8 of one user's downloads wait and 64 in all, and the rest are told to come back", async (t) => {
    const { api, user } = bareApi(t);
    const call = calls(api);
    const users = Array.from({ length: 10 }, (_, n) => user(`user${n}`));
    const one = await flood(12, () => call(users[0], "GET", "/projects"));
    // 2 are answered and hold their turns, 8 wait, 2 are turned away.
    assert.equal(one.answers.length, 4);
    assert.equal(busy(one.answers).length, 2);
    assert.equal(busy(one.answers)[0].headers["Retry-After"], "5");
    const rest = await flood(9 * 10, (n) =>
      call(users[1 + (n % 9)], "GET", "/projects")
    );
    // 8 running and 64 waiting over everyone: 72 of the 102 are held.
    assert.equal(busy(one.answers).length + busy(rest.answers).length, 30);
    const sent = new Set();
    const all = Promise.all([one.all, rest.all]);
    let done = false;
    void all.then(() => (done = true));
    while (!done) {
      for (const response of [...one.answers, ...rest.answers])
        if (!sent.has(response)) {
          sent.add(response);
          response.sent?.();
        }
      await pause(1);
    }
  });

  test("the same bounds hold for uploads", async (t) => {
    const { api, user } = bareApi(t);
    const call = calls(api);
    const users = Array.from({ length: 10 }, (_, n) => user(`user${n}`));
    const gates = [];
    const body = () => {
      const gate = Promise.withResolvers();
      gates.push(() => gate.resolve(Buffer.from(JSON.stringify(save()))));
      return gate.promise;
    };
    const one = await flood(12, (n) =>
      call(users[0], "PUT", `/projects/a${n}`, { body })
    );
    assert.equal(busy(one.answers).length, 2);
    const rest = await flood(9 * 10, (n) =>
      call(users[1 + (n % 9)], "PUT", `/projects/b${n}`, { body })
    );
    assert.equal(busy(one.answers).length + busy(rest.answers).length, 30);
    let done = false;
    void Promise.all([one.all, rest.all]).then(() => (done = true));
    for (let n = 0; !done; n++) {
      gates[n]?.();
      await pause(1);
    }
  });

  test("one whose sender has gone leaves the queue at once", async (t) => {
    const { api, user } = bareApi(t);
    const call = calls(api);
    const ann = user("ann");
    for (const [method, url, body] of [
      ["GET", "/projects"],
      // Never arrives, so the turns stay taken.
      ["PUT", "/projects/p", () => new Promise(() => {})],
    ]) {
      const held = await flood(2, () => call(ann, method, url, { body }));
      const leaving = new AbortController();
      const waiting = await flood(8, () =>
        call(ann, method, url, { body, gone: leaving.signal })
      );
      assert.equal((await call(ann, method, url, { body })).status, 503);
      leaving.abort();
      await within(1000, waiting.all);
      assert.equal(waiting.answers.length, 8, method);
      assert.equal(
        await within(50, call(ann, method, url, { body })),
        "nothing yet",
        method
      );
      for (const response of held.answers) response.sent?.();
    }
  });

  test("an unread queue of downloads is bounded, the list is in it, and gone senders leave it", async () => {
    const server = await serve();
    const ann = server.seed("ann");
    await ann.put("big", save("Big", 0, { pad: "x".repeat(6_000_000) }));
    const { port } = new URL(server.url);
    const ask = () => {
      const socket = connect(Number(port), "127.0.0.1");
      socket.on("error", () => {});
      socket.pause();
      socket.write(
        `GET /projects/big HTTP/1.1\r\nHost: x\r\nCookie: ${ann.cookie}\r\nX-Perfboard-User: ${ann.me.id}\r\n\r\n`
      );
      sockets.push(socket);
      return socket;
    };
    const held = [ask(), ask()];
    await pause(300);
    const list = ann.get("/projects");
    assert.equal(await within(300, list), "nothing yet");
    const waiting = Array.from({ length: 7 }, ask);
    await pause(100);
    const over = await within(1000, ann.get("/projects/big"));
    assert.equal(over.status, 503);
    assert.equal(over.headers.get("retry-after"), "5");

    for (const socket of waiting) socket.destroy();
    await pause(100);
    // Their places are free: this one waits behind the list rather than being turned away.
    const next = ann.get("/projects/big");
    assert.equal(await within(300, next), "nothing yet");
    for (const socket of held) socket.destroy();
    assert.equal((await within(2000, list)).status, 200);
    assert.equal((await within(2000, next)).status, 200);
  });
});

describe("saving and deleting to fill the list", () => {
  test("only an owner's newest 1,000 tombstones are kept", (t) => {
    let at = 1_000_000;
    const store = new ProjectStore({ file: ":memory:", now: () => ++at });
    t.after(() => store.close());
    const accounts = new Accounts(store);
    const owner = (name) => {
      const { token } = accounts.createJoinInvite(false, null);
      const { userId } = accounts.join(tokenHash(token), name, {
        passwordHash: "x",
      });
      return store.ownedBy(userId, { projects: 10, bytes: 1_000_000 });
    };
    const ann = owner("ann");
    const bob = owner("bob");
    const text = JSON.stringify(sampleProject());
    const deleted = (projects, id) => {
      projects.put(id, id, text, 0);
      projects.remove(id, 1);
    };
    ann.put("kept", "kept", text, 0);
    deleted(bob, "bobs");
    for (let n = 0; n < 1003; n++) deleted(ann, `a${n}`);
    const list = ann.list();
    assert.equal(list.filter((entry) => entry.deleted).length, 1000);
    assert.equal(ann.get("a2"), undefined);
    assert.equal(ann.get("a3").deleted, true);
    assert.equal(ann.get("a1002").deleted, true);
    assert.equal(ann.get("kept").deleted, false);
    assert.equal(bob.get("bobs").deleted, true);
  });
});

describe("guessing passwords", () => {
  test("an IPv6 sender is counted by its /48, not by its /64", async () => {
    const server = await serve({ settings: { trustProxy: 1 } });
    const page = browser(server);
    const attempt = (name, address) =>
      page.signIn(name, "guess", { "X-Forwarded-For": address });
    for (let n = 0; n < 20; n++)
      assert.equal(
        (await attempt(`name${n}`, `2001:db8:1:${n}::1`)).status,
        401
      );
    assert.equal((await attempt("other", "2001:db8:1:ffff::1")).status, 429);
    assert.equal((await attempt("other", "2001:db8:2::1")).status, 401);
  });

  test("one address can't take every place in the queue for hashing", async () => {
    const passwords = new Passwords();
    const flood = Array.from({ length: 12 }, () =>
      passwords.hash(PASSWORD, "10.0.0.1")
    );
    const other = passwords.hash(PASSWORD, "10.0.0.2");
    const results = await Promise.allSettled(flood);
    assert.equal(
      results.filter((result) => result.status === "fulfilled").length,
      4
    );
    assert.match(await other, /^\$argon2id\$/);
  });

  test("the routes hash in the sender's own turn", async (t) => {
    const { api } = bareApi(t);
    const signIn = (address, n) =>
      api.handle({
        method: "POST",
        url: "/sign-in",
        contentType: "application/json",
        origin: PUBLIC_URL,
        address,
        body: async () =>
          Buffer.from(
            JSON.stringify({ username: `name${n}`, password: "guess" })
          ),
      });
    const flood = Array.from({ length: 12 }, (_, n) => signIn("10.0.0.1", n));
    const other = signIn("10.0.0.2", 99);
    const statuses = (await Promise.all(flood)).map((each) => each.status);
    assert.equal(statuses.filter((status) => status === 503).length, 8);
    assert.equal((await other).status, 401);
  });

  test("30 failures in someone's name don't shut them out", async () => {
    const server = await serve({ settings: { trustProxy: 1 } });
    const passwordHash = await new Passwords().hash(PASSWORD);
    server.seed("ann", { passwordHash });
    const page = browser(server);
    for (let n = 0; n < 40; n++)
      await page.signIn("ann", "guess", { "X-Forwarded-For": `10.1.0.${n}` });
    const own = await page.signIn("ann", PASSWORD, {
      "X-Forwarded-For": "10.2.0.1",
    });
    assert.equal(own.status, 200);
  });
});

describe("the database's files", () => {
  const temp = () => mkdtempSync(join(tmpdir(), "perfboard-files-"));

  /** A database and the copy as an earlier server left them, readable by all. */
  function loose(dir) {
    const file = join(dir, "projects.sqlite");
    for (const each of [file, join(dir, "projects-before-v2.sqlite")]) {
      const db = new DatabaseSync(each);
      db.exec("CREATE TABLE left_over (x)");
      db.close();
      chmodSync(each, 0o644);
    }
    return file;
  }

  test("that others could read are made private, with -wal, -shm and the copy", async () => {
    const dir = temp();
    const file = loose(dir);
    const server = await startTestServer({ dir });
    try {
      for (const name of [
        file,
        `${file}-wal`,
        `${file}-shm`,
        join(dir, "projects-before-v2.sqlite"),
      ])
        assert.equal(mode(name), 0o600, name);
    } finally {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the server makes its directory and files for itself alone", async () => {
    const parent = temp();
    const dir = join(parent, "data");
    const umask = process.umask(0o022);
    const child = spawn(process.execPath, [SERVER], {
      env: { DATA_DIR: dir, PORT: "0" },
    });
    process.umask(umask);
    try {
      await new Promise((resolve, reject) => {
        child.stdout.on("data", (chunk) => {
          if (String(chunk).includes("listening")) resolve();
        });
        child.on("exit", () => reject(new Error("the server stopped")));
      });
      const file = join(dir, "projects.sqlite");
      assert.equal(mode(dir), 0o700);
      for (const name of [file, `${file}-wal`, `${file}-shm`])
        assert.equal(mode(name), 0o600, name);
    } finally {
      child.removeAllListeners("exit");
      child.kill();
      await new Promise((resolve) => child.on("close", resolve));
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test("admin-link makes them private too", async () => {
    const dir = temp();
    const file = loose(dir);
    try {
      await promisify(execFile)(process.execPath, [ADMIN_LINK], {
        env: { AUTH: "on", PUBLIC_URL, DATA_DIR: dir },
      });
      assert.equal(mode(file), 0o600);
      assert.equal(mode(join(dir, "projects-before-v2.sqlite")), 0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a mistyped setting", () => {
  test("AUTH is on, off or unset; anything else is refused", () => {
    for (const AUTH of ["on", " on ", "ON", "On\n"])
      assert.ok(authSettings({ AUTH, PUBLIC_URL }), AUTH);
    for (const AUTH of ["true", "1", "yes", "enabled", "onn", "o n", "of"])
      assert.throws(
        () => authSettings({ AUTH, PUBLIC_URL }),
        /AUTH must be "on" or "off"/,
        AUTH
      );
  });

  test("the server doesn't start with one, rather than start without accounts", async () => {
    const parent = mkdtempSync(join(tmpdir(), "perfboard-typo-"));
    try {
      const run = promisify(execFile)(process.execPath, [SERVER], {
        env: {
          AUTH: "ture",
          PUBLIC_URL,
          PORT: "0",
          DATA_DIR: join(parent, "data"),
        },
        // A server that started would run until this.
        timeout: 5000,
      });
      await assert.rejects(run, (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stderr, /AUTH must be/);
        return true;
      });
      assert.equal(existsSync(join(parent, "data")), false);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});

describe("a proxy the server wasn't told of", () => {
  const warnings = (server) =>
    server.lines.filter((line) => line.includes("TRUST_PROXY"));
  const forwarded = { "X-Forwarded-For": "203.0.113.9" };

  test("is warned of once for each start", async () => {
    const server = await serve();
    await server.call("GET", "/me");
    assert.equal(warnings(server).length, 0);
    await server.call("GET", "/me", { headers: forwarded });
    await server.call("GET", "/me", { headers: forwarded });
    assert.equal(warnings(server).length, 1);
    assert.match(warnings(server)[0], /counts as one address/);
    await server.restart();
    await server.call("GET", "/me", { headers: forwarded });
    assert.equal(warnings(server).length, 2);
  });

  test("and of nothing when it was told, or has no accounts to guard", async () => {
    const told = await serve({ settings: { trustProxy: 1 } });
    await told.call("GET", "/me", { headers: forwarded });
    assert.equal(warnings(told).length, 0);
    const off = await startTestServer();
    open.push(off);
    await off.call("GET", "/projects", { headers: forwarded });
    assert.equal(warnings(off).length, 0);
  });
});
