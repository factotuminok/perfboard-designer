import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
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
import { CLIENTS } from "./fake-provider.mjs";
import { sampleProject, startTestServer } from "./support.mjs";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

let open = [];
/** A server closed again after the test. */
async function serve(options) {
  const server = await startAuthServer(options);
  open.push(server);
  return server;
}
afterEach(async () => {
  for (const server of open.splice(0)) await server.close();
});

const clock = (start = 1_800_000_000_000) => {
  const time = { at: start };
  time.now = () => time.at;
  return time;
};

const outcome = (result) => [result.status, result.json?.error];

let passwordHash;
const hashed = async () =>
  (passwordHash ??= await new Passwords().hash(PASSWORD));

describe("settings", () => {
  const good = { AUTH: "on", PUBLIC_URL };

  test("AUTH unset, empty or off is no accounts, whatever else is set", () => {
    for (const AUTH of [undefined, "", "  ", "off", "OFF", " off "])
      assert.equal(authSettings({ AUTH, PUBLIC_URL: "nonsense" }), undefined);
  });

  test("defaults, and the values that are given", () => {
    assert.deepEqual(authSettings(good), {
      publicUrl: PUBLIC_URL,
      origin: PUBLIC_URL,
      apiPath: "/api",
      clients: {},
      trustProxy: 0,
      maxUserProjects: 200,
      maxUserBytes: 100 * 1024 * 1024,
    });
    const set = authSettings({
      AUTH: "on",
      PUBLIC_URL: "http://localhost:3000/",
      API_PATH: "v1/",
      TRUST_PROXY: "2",
      MAX_USER_PROJECTS: "3",
      MAX_USER_BYTES: "1000",
      GITHUB_CLIENT_ID: "id",
      GITHUB_CLIENT_SECRET: "secret",
    });
    assert.deepEqual(set, {
      publicUrl: "http://localhost:3000",
      origin: "http://localhost:3000",
      apiPath: "/v1",
      clients: { github: { clientId: "id", clientSecret: "secret" } },
      trustProxy: 2,
      maxUserProjects: 3,
      maxUserBytes: 1000,
    });
    assert.ok(authSettings({ ...good, PUBLIC_URL: "http://127.0.0.1:8080" }));
  });

  test("a server it can't be trusted with doesn't start, and no secret is in why", () => {
    for (const env of [
      { AUTH: "on" },
      { ...good, PUBLIC_URL: "boards.example" },
      { ...good, PUBLIC_URL: "http://boards.example" },
      { ...good, PUBLIC_URL: "http://localhost.evil.example" },
      { ...good, PUBLIC_URL: "ftp://localhost" },
      { ...good, PUBLIC_URL: "https://me:hunter2@boards.example" },
      { ...good, PUBLIC_URL: "https://boards.example/?a=1" },
      { ...good, DISCORD_CLIENT_ID: "id" },
      { ...good, DISCORD_CLIENT_SECRET: "hunter2" },
      { ...good, GITHUB_CLIENT_SECRET: "hunter2" },
      { ...good, TRUST_PROXY: "yes" },
      { ...good, MAX_USER_BYTES: "10MB" },
    ])
      assert.throws(
        () => authSettings(env),
        (error) => !error.message.includes("hunter2"),
        JSON.stringify(env)
      );
  });
});

describe("the first admin", () => {
  test("an invite is printed at each start until there is one, replacing the last", async () => {
    const server = await serve();
    const first = server.bootstrapToken();
    await server.restart();
    const second = server.bootstrapToken();
    assert.notEqual(first, second);
    const page = browser(server);
    assert.deepEqual(
      outcome(await page.post("/invites/check", { token: first })),
      [404, "invite-invalid"]
    );
    const check = await page.post("/invites/check", { token: second });
    assert.equal(check.json.kind, "join");
    assert.equal(check.json.admin, true);
    const joined = await page.join(second, "Boss");
    assert.equal(joined.status, 200);
    assert.deepEqual(joined.json.user, {
      id: joined.json.user.id,
      username: "boss",
      admin: true,
      hasPassword: true,
      logins: [],
    });
    const printed = server.lines.length;
    await server.restart();
    assert.equal(
      server.lines.slice(printed).some((line) => line.includes("#invite=")),
      false
    );
  });

  test("admin-link prints an admin invite, and a reset for a user", async () => {
    const server = await serve();
    const run = (...args) =>
      promisify(execFile)(
        process.execPath,
        [join(import.meta.dirname, "../src/admin-link.ts"), ...args],
        {
          env: {
            AUTH: "on",
            PUBLIC_URL,
            DATA_DIR: server.dir,
          },
        }
      );
    const admin = inviteToken((await run()).stdout.trim());
    const page = browser(server);
    assert.equal((await page.join(admin, "boss")).json.user.admin, true);

    const reset = inviteToken((await run("Boss")).stdout.trim());
    const check = await browser(server).post("/invites/check", {
      token: reset,
    });
    assert.equal(check.json.kind, "reset");
    assert.equal(check.json.username, "boss");

    await assert.rejects(run("nobody"), (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /there is no user "nobody"/);
      return true;
    });
  });
});

/**
 * Who may do what, over every route. `users` is what each of them gets from a route for anyone
 * signed in, and so on. A route added without a row here fails the first test, so every route
 * has to say who it is for.
 */
describe("the access matrix", () => {
  const everyone = (status) => ({
    guest: status,
    stranger: status,
    owner: status,
    blocked: status,
    admin: status,
  });
  const signedIn = (status) => ({
    guest: 401,
    stranger: status,
    owner: status,
    blocked: 401,
    admin: status,
  });
  const adminOnly = {
    guest: 401,
    stranger: 403,
    owner: 403,
    blocked: 401,
    admin: 200,
  };
  const ownersOnly = (other) => ({
    guest: 401,
    stranger: other,
    owner: 200,
    blocked: 401,
    admin: other,
  });

  const rows = {
    "GET /healthz": [everyone(200), () => ["/healthz"]],
    "GET /me": [everyone(200), () => ["/me"]],
    "POST /sign-in": [
      { ...everyone(200), guest: 401, blocked: 403 },
      (world, who) => ["/sign-in", { username: who, password: PASSWORD }],
    ],
    "POST /sign-out": [everyone(200), () => ["/sign-out", {}]],
    "POST /invites/check": [
      everyone(200),
      (world) => ["/invites/check", { token: world.invite }],
    ],
    "POST /invites/use": [
      everyone(200),
      (world) => [
        "/invites/use",
        { token: world.invite, username: "newcomer", password: PASSWORD },
      ],
    ],
    "POST /oauth/:provider/start": [
      everyone(200),
      () => ["/oauth/discord/start", { purpose: "sign-in" }],
    ],
    "GET /oauth/:provider/callback": [
      everyone(302),
      () => ["/oauth/github/callback?code=x&state=y"],
    ],
    "PUT /me/password": [
      signedIn(200),
      () => ["/me/password", { current: PASSWORD, password: `${PASSWORD} 2` }],
    ],
    "DELETE /me/logins/:provider": [
      signedIn(200),
      () => ["/me/logins/discord"],
    ],
    // Only a key says who is asking here: a cookie, anyone's, is nothing.
    "GET /key": [everyone(401), () => ["/key"]],
    "GET /me/keys": [signedIn(200), () => ["/me/keys"]],
    "POST /me/keys": [
      signedIn(200),
      () => ["/me/keys", { name: "new", scope: "write" }],
    ],
    "DELETE /me/keys/:id": [
      signedIn(200),
      (world) => [`/me/keys/${world.keyId}`],
    ],
    "GET /admin/users": [adminOnly, () => ["/admin/users"]],
    "POST /admin/invites": [adminOnly, () => ["/admin/invites", {}]],
    "DELETE /admin/invites/:id": [
      adminOnly,
      (world) => [`/admin/invites/${world.inviteId}`],
    ],
    "POST /admin/users/:id/reset": [
      adminOnly,
      (world) => [`/admin/users/${world.target}/reset`],
    ],
    "PATCH /admin/users/:id": [
      adminOnly,
      (world) => [`/admin/users/${world.target}`, { blocked: true }],
    ],
    "DELETE /admin/users/:id": [
      adminOnly,
      (world) => [`/admin/users/${world.target}`, { projects: "delete" }],
    ],
    "GET /projects": [signedIn(200), () => ["/projects"]],
    "GET /projects/:id": [ownersOnly(404), () => ["/projects/mine"]],
    "PUT /projects/:id": [
      ownersOnly(403),
      () => ["/projects/mine", save("Changed", 2)],
    ],
    "DELETE /projects/:id": [
      ownersOnly(404),
      () => ["/projects/mine?baseRevision=2"],
    ],
    "GET /projects/:id/revisions": [
      ownersOnly(404),
      () => ["/projects/mine/revisions"],
    ],
    "GET /projects/:id/revisions/:n": [
      ownersOnly(404),
      () => ["/projects/mine/revisions/1"],
    ],
  };

  /** Requests made by key: which key, and whose cookie is sent along with it. */
  const byKey = {
    "read key": ["read"],
    "write key": ["write"],
    "blocked person's key": ["blocked"],
    "deleted key": ["deleted"],
    "bad key": ["bad"],
    "write key and the admin's cookie": ["write", "admin"],
    "bad key and the owner's cookie": ["bad", "owner"],
  };
  /** What a route with no word about keys answers them. Every route that takes one is below. */
  const refused = {
    "read key": 403,
    "write key": 403,
    "blocked person's key": 403,
    "deleted key": 401,
    "bad key": 401,
    "write key and the admin's cookie": 403,
    "bad key and the owner's cookie": 401,
  };
  const anyKey = {
    ...refused,
    "read key": 200,
    "write key": 200,
    "write key and the admin's cookie": 200,
  };
  const takesKeys = {
    "GET /healthz": Object.fromEntries(
      Object.keys(refused).map((who) => [who, 200])
    ),
    "GET /key": anyKey,
    "GET /projects": anyKey,
    "GET /projects/:id": anyKey,
    "GET /projects/:id/revisions": anyKey,
    "GET /projects/:id/revisions/:n": anyKey,
    "PUT /projects/:id": { ...anyKey, "read key": 403 },
  };

  /** The routes of a server with both providers set up. */
  function allRoutes() {
    const store = new ProjectStore({ file: ":memory:" });
    const auth = createAuth({ store, settings: SETTINGS, log: () => {} });
    const { routes } = createApi(store, { auth });
    store.close();
    return routes;
  }

  test("has a row for every route", () => {
    assert.deepEqual(
      allRoutes()
        .map(({ method, path }) => `${method} ${path}`)
        .sort(),
      Object.keys(rows).sort()
    );
  });

  /** A server with a user of each kind, the owner holding one project with a history. */
  async function world() {
    const server = await serve();
    const hash = await hashed();
    const seed = (name, admin) =>
      server.seed(name, { admin, passwordHash: hash });
    const people = {
      admin: seed("admin", true),
      guest: browser(server),
      stranger: seed("stranger"),
      owner: seed("owner"),
      blocked: seed("blocked"),
    };
    const all = server.accounts();
    const make = (who, scope) => all.createKey(who.me.id, scope, scope);
    const deleted = make(people.owner, "write");
    all.deleteKey(people.owner.me.id, deleted.id);
    const write = make(people.owner, "write");
    const keys = {
      read: make(people.owner, "read").key,
      write: write.key,
      blocked: make(people.blocked, "write").key,
      deleted: deleted.key,
      bad: `pbd_${"A".repeat(43)}`,
    };
    all.update(people.blocked.me.id, { blocked: true });
    await people.owner.put("mine", save("Secret board", 0, { secret: 1 }));
    await people.owner.put("mine", save("Secret board", 1, { secret: 2 }));
    const { id: inviteId, token: invite } = server
      .accounts()
      .createJoinInvite(false, null);
    const target = seed("target").me.id;
    return {
      server,
      people,
      invite,
      inviteId,
      target,
      keys,
      keyId: write.id,
    };
  }

  for (const [route, [expected, request]] of Object.entries(rows)) {
    test(route, async () => {
      const method = route.split(" ")[0];
      for (const [who, status] of Object.entries(expected)) {
        const it = await world();
        const [path, body] = request(it, who);
        const page = it.people[who];
        const result = await page.call(method, path, { body });
        assert.equal(result.status, status, `${who}: ${result.text}`);
        if (who !== "owner")
          assert.equal(result.text.includes("Secret"), false, who);
        // A refusal changes nothing of the owner's.
        if (route.includes("/projects") && who !== "owner") {
          const head = it.server.store.get("mine");
          assert.equal(head.revision, 2, who);
          assert.equal(head.name, "Secret board", who);
        }
        await open.pop().close();
      }
    });
  }

  for (const [route, [, request]] of Object.entries(rows)) {
    test(`${route}, by key`, async () => {
      const method = route.split(" ")[0];
      // A refusal changes nothing, so one world serves until a request gets through.
      let it;
      for (const [who, status] of Object.entries(takesKeys[route] ?? refused)) {
        it ??= await world();
        const [keyName, cookie] = byKey[who];
        const [path, body] = request(it, "owner");
        // No Origin: nothing but a page in a browser sends one.
        const result = await it.server.call(method, path, {
          body,
          headers: {
            Authorization: `Bearer ${it.keys[keyName]}`,
            ...(cookie && { Cookie: it.people[cookie].cookie }),
          },
        });
        assert.equal(result.status, status, `${who}: ${result.text}`);
        if (status >= 400) {
          const because =
            status === 401
              ? "bad-key"
              : who === "blocked person's key"
              ? "blocked"
              : route === "PUT /projects/:id"
              ? "read-only-key"
              : "key-not-allowed";
          assert.equal(result.json.error, because, who);
          assert.equal(result.text.includes("Secret"), false, who);
          assert.equal(it.server.store.get("mine").revision, 2, who);
          assert.equal(it.server.accounts().users().length, 5, who);
          assert.equal(
            it.server.accounts().keys(it.people.owner.me.id).length,
            2,
            who
          );
        } else {
          await open.pop().close();
          it = undefined;
        }
      }
    });
  }

  test("every write needs the editor's Origin, signed in or not", async () => {
    const server = await serve();
    const admin = server.seed("admin", { admin: true });
    for (const { method, path } of allRoutes()) {
      if (method === "GET") continue;
      const concrete = path
        .replace(":provider", "discord")
        .replace(":id", "abc");
      for (const origin of [
        undefined,
        "https://evil.example",
        "http://boards.example",
        "https://boards.example:444",
        "null",
      ]) {
        const headers = {
          Cookie: admin.cookie,
          "X-Perfboard-User": admin.me.id,
          ...(origin && { Origin: origin }),
        };
        const result = await server.call(method, concrete, {
          body: {},
          headers,
        });
        assert.deepEqual(
          outcome(result),
          [403, "bad-origin"],
          `${method} ${path} ${origin}`
        );
      }
    }
  });

  test("a project request must name the user it is for", async () => {
    const server = await serve();
    const ann = server.seed("ann");
    const bob = server.seed("bob");
    await ann.put("a", save("Ann's"));
    for (const [method, path, body] of [
      ["GET", "/projects"],
      ["GET", "/projects/a"],
      ["PUT", "/projects/b", save()],
      ["DELETE", "/projects/a?baseRevision=1"],
      ["GET", "/projects/a/revisions"],
      ["GET", "/projects/a/revisions/1"],
    ]) {
      // Ann's tab, after Bob signed in on the same browser.
      const headers = {
        Cookie: bob.cookie,
        Origin: PUBLIC_URL,
        "X-Perfboard-User": ann.me.id,
      };
      const other = await server.call(method, path, { body, headers });
      assert.deepEqual(outcome(other), [409, "other-user"], path);
      delete headers["X-Perfboard-User"];
      const none = await server.call(method, path, { body, headers });
      assert.deepEqual(outcome(none), [400, "user-required"], path);
    }
    assert.equal(server.store.get("b"), undefined);
    assert.equal(server.store.get("a").revision, 1);
  });

  test("each person lists their own, and an id of another's is only said to be taken", async () => {
    const server = await serve();
    const ann = server.seed("ann");
    const bob = server.seed("bob");
    await ann.put("a", save("Ann's secret"));
    await bob.put("b", save("Bob's"));
    assert.deepEqual(
      (await bob.get("/projects")).json.projects.map((entry) => entry.id),
      ["b"]
    );
    for (const baseRevision of [0, 1, 7]) {
      const taken = await bob.put("a", save("Mine now", baseRevision));
      assert.equal(taken.status, 403);
      assert.deepEqual(Object.keys(taken.json), ["error", "message"]);
      assert.equal(taken.json.error, "id-taken");
      assert.equal(taken.text.includes("Ann"), false);
    }
    // Deleted, it is still hers.
    await ann.call("DELETE", "/projects/a?baseRevision=1");
    assert.equal((await bob.put("a", save("x", 2))).status, 403);
    assert.equal((await bob.get("/projects/a")).status, 404);
    assert.equal((await bob.get("/projects/a/revisions")).status, 404);
    assert.equal((await ann.get("/projects/a")).status, 410);
  });
});

describe("passwords and sessions", () => {
  test("an unknown name, a wrong password and no password are refused alike", async () => {
    const server = await serve();
    server.seed("ann", { passwordHash: await hashed() });
    const all = server.accounts();
    const { token } = all.createJoinInvite(false, null);
    all.join(tokenHash(token), "oauth-only", {
      provider: "github",
      subject: "1",
      name: "o",
    });
    const page = browser(server);
    const answers = [
      await page.signIn("nobody"),
      await page.signIn("ann", "wrong password!"),
      await page.signIn("oauth-only"),
    ];
    for (const answer of answers) {
      assert.deepEqual(outcome(answer), [401, "bad-credentials"]);
      assert.equal(answer.text, answers[0].text);
    }
    assert.equal(page.cookies.size, 0);
    assert.equal((await page.signIn("ANN")).json.user.username, "ann");
  });

  test("the hash is argon2id with its parameters, of the password in NFKC", async () => {
    const passwords = new Passwords();
    const stored = await passwords.hash("ﬁfteen ① characters");
    assert.match(
      stored,
      /^\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/
    );
    assert.deepEqual(await passwords.verify("fifteen 1 characters", stored), {
      ok: true,
    });
    assert.deepEqual(await passwords.verify("fifteen 2 characters", stored), {
      ok: false,
    });
    assert.deepEqual(await passwords.verify("anything at all", null), {
      ok: false,
    });
  });

  test("only so many hashes wait, and the rest are turned away", async () => {
    const passwords = new Passwords();
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, () => passwords.hash(PASSWORD))
    );
    assert.equal(
      results.filter((result) => result.status === "fulfilled").length,
      10
    );
  });

  test("a hash made at another cost is replaced at the next sign-in", async () => {
    const server = await serve();
    // The password, hashed with 8 MiB and one pass.
    const { argon2Sync } = await import("node:crypto");
    const nonce = Buffer.alloc(16, 7);
    const tag = argon2Sync("argon2id", {
      message: PASSWORD,
      nonce,
      memory: 8192,
      passes: 1,
      parallelism: 1,
      tagLength: 32,
    });
    const b64 = (bytes) => bytes.toString("base64").replace(/=+$/, "");
    const ann = server.seed("ann", {
      passwordHash: `$argon2id$v=19$m=8192,t=1,p=1$${b64(nonce)}$${b64(tag)}`,
    });
    assert.equal((await browser(server).signIn("ann")).status, 200);
    assert.match(
      server.accounts().user(ann.me.id).passwordHash,
      /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/
    );
    assert.equal((await browser(server).signIn("ann")).status, 200);
  });

  test("the cookie is HttpOnly, Lax, for the whole host and 30 days, Secure on https", async () => {
    const server = await serve();
    server.seed("ann", { passwordHash: await hashed() });
    const signed = await browser(server).signIn("ann");
    assert.match(
      signed.headers.get("set-cookie"),
      /^__Host-pbd_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000; Secure$/
    );

    const local = await serve({
      settings: {
        publicUrl: "http://localhost:3000",
        origin: "http://localhost:3000",
      },
    });
    local.seed("ann", { passwordHash: await hashed() });
    const plain = await local.call("POST", "/sign-in", {
      body: { username: "ann", password: PASSWORD },
      headers: { Origin: "http://localhost:3000" },
    });
    assert.match(
      plain.headers.get("set-cookie"),
      /^pbd_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000$/
    );
  });

  test("a session ends at sign-out, and everywhere when asked", async () => {
    const server = await serve();
    server.seed("ann", { passwordHash: await hashed() });
    const [one, two, three] = [1, 2, 3].map(() => browser(server));
    for (const page of [one, two, three]) await page.signIn("ann");
    const stolen = one.cookie;

    const out = await one.post("/sign-out", {});
    assert.equal(out.status, 200);
    assert.match(out.headers.get("set-cookie"), /Max-Age=0/);
    assert.equal(
      (await server.call("GET", "/projects", { headers: { Cookie: stolen } }))
        .status,
      401
    );
    assert.equal((await two.get("/me")).json.user.username, "ann");

    await two.post("/sign-out", { everywhere: true });
    assert.equal((await three.get("/projects")).status, 401);
    const me = await three.get("/me");
    assert.equal(me.json.user, null);
    assert.match(me.headers.get("set-cookie"), /Max-Age=0/);
    // With no session, and no body at all, signing out is still fine.
    assert.equal((await three.call("POST", "/sign-out")).status, 200);
  });

  test("a session runs out after 30 days, and expired rows are purged", async () => {
    const time = clock();
    const server = await serve({ now: time.now });
    const ann = server.seed("ann");
    server.invite();
    time.at += 30 * DAY - 1;
    assert.equal((await ann.get("/projects")).status, 200);
    time.at += 1;
    assert.equal((await ann.get("/projects")).status, 401);
    await server.restart();
    const raw = new DatabaseSync(server.file);
    const count = (table) =>
      raw.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
    assert.equal(count("sessions"), 0);
    // Only this start's invite for an admin.
    assert.equal(count("invites"), 1);
    raw.close();
  });

  test("last seen is written at most hourly", async () => {
    const time = clock();
    const server = await serve({ now: time.now });
    const ann = server.seed("ann");
    const admin = server.seed("admin", { admin: true });
    const seen = async () =>
      (await admin.get("/admin/users")).json.users.find(
        (user) => user.username === "ann"
      ).lastSeenAt;
    const first = await seen();
    time.at += HOUR - 1;
    await ann.get("/projects");
    assert.equal(await seen(), first);
    time.at += 1;
    await ann.get("/projects");
    assert.equal(await seen(), first + HOUR);
  });

  test("changing the password needs the old one and ends the other sessions", async () => {
    const server = await serve();
    server.seed("ann", { passwordHash: await hashed() });
    const here = browser(server);
    const there = browser(server);
    await here.signIn("ann");
    await there.signIn("ann");
    const change = (body) => here.call("PUT", "/me/password", { body });
    assert.deepEqual(
      outcome(await change({ password: "a new long password" })),
      [401, "bad-credentials"]
    );
    assert.deepEqual(
      outcome(
        await change({ current: "wrong", password: "a new long password" })
      ),
      [401, "bad-credentials"]
    );
    for (const password of ["short", "x".repeat(201), 123456789012])
      assert.deepEqual(outcome(await change({ current: PASSWORD, password })), [
        400,
        "weak-password",
      ]);
    assert.equal((await there.get("/projects")).status, 200);
    assert.equal(
      (await change({ current: PASSWORD, password: "a new long password" }))
        .status,
      200
    );
    assert.equal((await here.get("/projects")).status, 200);
    assert.equal((await there.get("/projects")).status, 401);
    assert.equal((await there.signIn("ann")).status, 401);
    assert.equal(
      (await there.signIn("ann", "a new long password")).status,
      200
    );
  });

  test("blocking ends sessions at once, and only the right password says blocked", async () => {
    const server = await serve();
    const admin = server.seed("admin", { admin: true });
    const ann = server.seed("ann", { passwordHash: await hashed() });
    await ann.put("a");
    const blocked = await admin.call("PATCH", `/admin/users/${ann.me.id}`, {
      body: { blocked: true },
    });
    assert.equal(blocked.status, 200);
    assert.equal((await ann.get("/projects")).status, 401);
    const page = browser(server);
    assert.deepEqual(outcome(await page.signIn("ann", "not the password")), [
      401,
      "bad-credentials",
    ]);
    assert.deepEqual(outcome(await page.signIn("ann")), [403, "blocked"]);
    assert.equal(page.cookies.size, 0);
    await admin.call("PATCH", `/admin/users/${ann.me.id}`, {
      body: { blocked: false },
    });
    assert.equal((await page.signIn("ann")).status, 200);
    assert.equal((await page.get("/projects")).json.projects.length, 1);
  });
});

describe("invites", () => {
  test("work once, and say nothing of why they don't", async () => {
    const server = await serve();
    const token = server.invite();
    const page = browser(server);
    assert.deepEqual(outcome(await page.join(token, "no")), [
      400,
      "invalid-username",
    ]);
    assert.deepEqual(outcome(await page.join(token, "-abc")), [
      400,
      "invalid-username",
    ]);
    assert.deepEqual(outcome(await page.join(token, "ann", "eleven char")), [
      400,
      "weak-password",
    ]);
    server.seed("taken");
    assert.deepEqual(outcome(await page.join(token, "Taken")), [
      409,
      "username-taken",
    ]);
    // None of those used it up.
    assert.equal((await page.join(token, "ann")).status, 200);
    for (const result of [
      await browser(server).join(token, "bob"),
      await browser(server).post("/invites/check", { token }),
      await browser(server).post("/invites/check", { token: "x" }),
      await browser(server).post("/invites/check", {}),
    ])
      assert.deepEqual(outcome(result), [404, "invite-invalid"]);
  });

  test("of two uses at the same time, one wins", async () => {
    const server = await serve();
    const token = server.invite();
    const results = await Promise.all([
      browser(server).join(token, "ann"),
      browser(server).join(token, "bob"),
    ]);
    assert.deepEqual(results.map((result) => result.status).sort(), [200, 404]);
    assert.equal(server.accounts().users().length, 1);
  });

  test("an admin makes, lists and withdraws them; they run out after 7 days", async () => {
    const time = clock();
    const server = await serve({ now: time.now });
    const admin = server.seed("boss", { admin: true });
    const made = await admin.post("/admin/invites", { admin: false });
    assert.equal(made.json.expiresAt, time.at + 7 * DAY);
    const withdrawn = await admin.post("/admin/invites", { admin: true });
    await admin.call("DELETE", `/admin/invites/${withdrawn.json.id}`);
    const { invites } = (await admin.get("/admin/users")).json;
    assert.deepEqual(
      invites.filter((invite) => invite.createdBy !== null),
      [
        {
          id: made.json.id,
          admin: false,
          createdBy: "boss",
          createdAt: time.at,
          expiresAt: made.json.expiresAt,
        },
      ]
    );
    const check = (token) => browser(server).post("/invites/check", { token });
    assert.equal((await check(inviteToken(withdrawn.json.url))).status, 404);
    time.at += 7 * DAY - 1;
    assert.equal((await check(inviteToken(made.json.url))).status, 200);
    time.at += 1;
    assert.equal((await check(inviteToken(made.json.url))).status, 404);
    assert.equal(
      (await browser(server).join(inviteToken(made.json.url), "ann")).status,
      404
    );
  });

  test("a reset works once, within a day, and only the newest", async () => {
    const time = clock();
    const server = await serve({ now: time.now });
    const admin = server.seed("admin", { admin: true });
    const ann = server.seed("ann", { passwordHash: await hashed() });
    const reset = async () =>
      inviteToken(
        (await admin.post(`/admin/users/${ann.me.id}/reset`)).json.url
      );
    const first = await reset();
    const second = await reset();
    const use = (page, token) =>
      page.post("/invites/use", {
        token,
        password: "a new long password",
      });
    assert.equal((await use(browser(server), first)).status, 404);
    const page = browser(server);
    const used = await use(page, second);
    assert.equal(used.status, 200);
    assert.equal(used.json.user.username, "ann");
    assert.equal((await page.get("/projects")).status, 200);
    // Every session from before is over.
    assert.equal((await ann.get("/projects")).status, 401);
    assert.equal((await use(browser(server), second)).status, 404);

    const late = await reset();
    time.at += DAY;
    assert.equal((await use(browser(server), late)).status, 404);
  });

  test("a reset doesn't unblock", async () => {
    const server = await serve();
    const ann = server.seed("ann", { passwordHash: await hashed() });
    const all = server.accounts();
    all.update(ann.me.id, { blocked: true });
    const { token } = all.createReset(ann.me.id, null);
    const page = browser(server);
    const used = await page.post("/invites/use", {
      token,
      password: "a new long password",
    });
    assert.deepEqual(outcome(used), [403, "blocked"]);
    assert.equal(page.cookies.size, 0);
    assert.equal(all.user(ann.me.id).blocked, true);
  });
});

describe("Discord and GitHub", () => {
  const discord = {
    id: "80351110224678912",
    username: "nelly",
    global_name: "Nelly",
  };
  const github = { id: 583231, login: "octocat" };

  test("join with an invite, then sign in: the provider is asked for no more than who", async () => {
    const server = await serve();
    const page = browser(server);
    const start = await page.post("/oauth/discord/start", {
      purpose: "join",
      invite: server.invite(),
      username: "Nell",
    });
    const url = new URL(start.json.url);
    assert.equal(url.searchParams.get("scope"), "identify");
    assert.equal(url.searchParams.get("response_type"), "code");
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert.equal(
      url.searchParams.get("redirect_uri"),
      `${PUBLIC_URL}/api/oauth/discord/callback`
    );
    assert.match(
      start.headers.get("set-cookie"),
      /^__Host-pbd_flow=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600; Secure$/
    );
    const back = server.provider.approve(start.json.url, discord);
    assert.equal(await server.callback(page, "discord", back), "joined");
    assert.equal(page.cookies.has("__Host-pbd_flow"), false);
    const me = (await page.get("/me")).json;
    assert.deepEqual(me.providers, ["discord", "github"]);
    assert.deepEqual(me.user, {
      id: me.user.id,
      username: "nell",
      admin: false,
      hasPassword: false,
      logins: [{ provider: "discord", name: "Nelly" }],
    });

    const again = browser(server);
    assert.equal(
      await server.oauth(
        again,
        "discord",
        { purpose: "sign-in" },
        {
          ...discord,
          global_name: "Nell2",
        }
      ),
      "signed-in"
    );
    assert.equal((await again.get("/me")).json.user.logins[0].name, "Nell2");
  });

  test("GitHub: no scope, no sign-up, keyed on the number and not the name", async () => {
    const server = await serve();
    const page = browser(server);
    const start = await page.post("/oauth/github/start", {
      purpose: "join",
      invite: server.invite(),
      username: "cat",
    });
    const url = new URL(start.json.url);
    assert.equal(url.searchParams.get("scope"), null);
    assert.equal(url.searchParams.get("allow_signup"), "false");
    const back = server.provider.approve(start.json.url, github);
    assert.equal(await server.callback(page, "github", back), "joined");
    const [token, user] = server.provider.requests;
    assert.equal(token.headers.accept, "application/json");
    assert.equal(user.headers["user-agent"], "perfboard-designer-server");

    // Renamed at GitHub it is still them; someone else taking the old name is not.
    const renamed = browser(server);
    assert.equal(
      await server.oauth(
        renamed,
        "github",
        { purpose: "sign-in" },
        {
          id: github.id,
          login: "octodog",
        }
      ),
      "signed-in"
    );
    assert.equal(
      await server.oauth(
        browser(server),
        "github",
        { purpose: "sign-in" },
        {
          id: 999,
          login: "octocat",
        }
      ),
      "no-account"
    );
  });

  test("a sign-in only ends in the browser that began it, once, with its own state", async () => {
    const time = clock();
    const server = await serve({ now: time.now });
    const begin = async (page, username = "cat") => {
      const start = await page.post("/oauth/github/start", {
        purpose: "join",
        invite: server.invite(),
        username,
      });
      return server.provider.approve(start.json.url, github);
    };
    const page = browser(server);
    const back = await begin(page);

    const wrongState = { ...back, state: "nope" };
    assert.equal(await server.callback(page, "github", wrongState), "failed");
    // No cookie, and another browser's.
    const other = browser(server);
    assert.equal(await server.callback(other, "github", back), "failed");
    await begin(other);
    assert.equal(await server.callback(other, "github", back), "failed");
    // Another provider's address.
    assert.equal(await server.callback(page, "discord", back), "failed");
    assert.equal(server.provider.requests.length, 0);
    assert.equal(server.accounts().users().length, 0);

    // None of that spoiled it for the browser it belongs to.
    const cookie = page.cookie;
    assert.equal(await server.callback(page, "github", back), "joined");
    // Replayed, with the cookie it had.
    const replay = await server.call(
      "GET",
      `/oauth/github/callback?${new URLSearchParams(back)}`,
      { headers: { Cookie: cookie } }
    );
    assert.match(replay.headers.get("location"), /#auth=failed$/);
    assert.equal(server.provider.requests.length, 2);

    const slow = browser(server);
    const late = await begin(slow, "dog");
    time.at += 10 * 60 * 1000;
    assert.equal(await server.callback(slow, "github", late), "failed");
  });

  test("the provider's refusals and errors end the flow with nothing made", async () => {
    const server = await serve();
    const begin = async (provider, user = github) => {
      const page = browser(server);
      const start = await page.post(`/oauth/${provider}/start`, {
        purpose: "join",
        invite: server.invite(),
        username: "cat",
      });
      return [page, server.provider.approve(start.json.url, user)];
    };
    for (const [error, result] of [
      ["access_denied", "cancelled"],
      ["server_error", "failed"],
    ]) {
      const [page, { state }] = await begin("github");
      assert.equal(
        await server.callback(page, "github", { error, state }),
        result
      );
    }
    // GitHub says 200 with an error; Discord says 400.
    for (const provider of ["github", "discord"]) {
      const [page, { state }] = await begin(provider);
      assert.equal(
        await server.callback(page, provider, { code: "wrong", state }),
        "failed"
      );
    }
    assert.match(
      server.lines.join("\n"),
      /token request: bad_verification_code/
    );
    assert.match(server.lines.join("\n"), /token request: status 400/);
    // An answer that isn't a person, and one too large to be.
    for (const user of [
      { login: "no id" },
      { id: "583231", login: "a string for an id" },
      { id: 1, login: "x".repeat(100_000) },
    ]) {
      const [page, back] = await begin("github", user);
      assert.equal(await server.callback(page, "github", back), "failed");
    }
    assert.equal(server.accounts().users().length, 0);
  });

  test("a login somebody has, or a name taken meanwhile, doesn't make a second account", async () => {
    const server = await serve();
    const join = (username) => ({
      purpose: "join",
      invite: server.invite(),
      username,
    });
    assert.equal(
      await server.oauth(browser(server), "github", join("cat"), github),
      "joined"
    );
    assert.equal(
      await server.oauth(browser(server), "github", join("dog"), github),
      "login-taken"
    );

    const page = browser(server);
    const start = await page.post("/oauth/github/start", join("late"));
    const back = server.provider.approve(start.json.url, { id: 5, login: "l" });
    server.seed("late");
    assert.equal(await server.callback(page, "github", back), "username-taken");

    // An invite used while the person was away at the provider.
    const invite = server.invite();
    const away = browser(server);
    const begun = await away.post("/oauth/github/start", {
      purpose: "join",
      invite,
      username: "away",
    });
    await browser(server).join(invite, "quicker");
    assert.equal(
      await server.callback(
        away,
        "github",
        server.provider.approve(begun.json.url, { id: 6, login: "a" })
      ),
      "invite-invalid"
    );
    assert.deepEqual(
      server
        .accounts()
        .users()
        .map((user) => user.username),
      ["cat", "late", "quicker"]
    );
  });

  test("starting to join checks the invite and the name first", async () => {
    const server = await serve();
    server.seed("taken");
    const start = (body) =>
      browser(server).post("/oauth/github/start", {
        purpose: "join",
        invite: server.invite(),
        ...body,
      });
    assert.deepEqual(outcome(await start({ invite: "x", username: "new" })), [
      404,
      "invite-invalid",
    ]);
    assert.deepEqual(outcome(await start({ username: "a b" })), [
      400,
      "invalid-username",
    ]);
    assert.deepEqual(outcome(await start({ username: "taken" })), [
      409,
      "username-taken",
    ]);
    assert.equal((await start({ purpose: "other" })).status, 400);
  });

  test("only a provider that is set up is offered", async () => {
    const server = await serve({ settings: { clients: {} } });
    assert.deepEqual((await browser(server).get("/me")).json.providers, []);
    const start = await browser(server).post("/oauth/github/start", {
      purpose: "sign-in",
    });
    assert.equal(start.status, 404);
    assert.equal(
      await server.callback(browser(server), "github", {
        code: "c",
        state: "s",
      }),
      "failed"
    );
  });

  test("adding one to an account needs the same person still signed in at the end", async () => {
    const server = await serve();
    const ann = server.seed("ann", { passwordHash: await hashed() });
    const bob = server.seed("bob", { passwordHash: await hashed() });
    const link = async (page, user) => {
      const start = await page.post("/oauth/github/start", {
        purpose: "link",
      });
      return server.provider.approve(start.json.url, user);
    };

    const guest = await browser(server).post("/oauth/github/start", {
      purpose: "link",
    });
    assert.deepEqual(outcome(guest), [401, "signed-out"]);

    // Ann begins; by the time she's back, the browser is signed in as Bob, or as nobody.
    const back = await link(ann, github);
    const annSession = ann.cookies.get("__Host-pbd_session");
    ann.cookies.set(
      "__Host-pbd_session",
      bob.cookies.get("__Host-pbd_session")
    );
    assert.equal(await server.callback(ann, "github", back), "failed");
    ann.cookies.set("__Host-pbd_session", annSession);
    const again = await link(ann, github);
    ann.cookies.delete("__Host-pbd_session");
    assert.equal(await server.callback(ann, "github", again), "failed");
    assert.equal(server.provider.requests.length, 0);
    assert.deepEqual(server.accounts().logins(ann.me.id), []);
    assert.deepEqual(server.accounts().logins(bob.me.id), []);

    ann.cookies.set("__Host-pbd_session", annSession);
    assert.equal(
      await server.callback(ann, "github", await link(ann, github)),
      "linked"
    );
    assert.deepEqual((await ann.get("/me")).json.user.logins, [
      { provider: "github", name: "octocat" },
    ]);
    // Bob can't have it too.
    assert.equal(
      await server.callback(bob, "github", await link(bob, github)),
      "login-taken"
    );
    // Another of the same provider takes its place.
    assert.equal(
      await server.callback(
        ann,
        "github",
        await link(ann, { id: 2, login: "second" })
      ),
      "linked"
    );
    assert.deepEqual(server.accounts().logins(ann.me.id), [
      { provider: "github", name: "second" },
    ]);
  });

  test("the last way to sign in can't be removed", async () => {
    const server = await serve();
    const page = browser(server);
    await server.oauth(
      page,
      "github",
      { purpose: "join", invite: server.invite(), username: "cat" },
      github
    );
    await page.get("/me");
    const remove = (provider) => page.call("DELETE", `/me/logins/${provider}`);
    assert.deepEqual(outcome(await remove("github")), [409, "last-login"]);
    assert.equal((await remove("myspace")).status, 404);
    // With no password yet, none is asked for.
    const set = await page.call("PUT", "/me/password", {
      body: { password: PASSWORD },
    });
    assert.equal(set.json.user.hasPassword, true);
    assert.deepEqual((await remove("github")).json.user.logins, []);
  });

  test("a blocked account isn't signed in by its provider", async () => {
    const server = await serve();
    await server.oauth(
      browser(server),
      "github",
      { purpose: "join", invite: server.invite(), username: "cat" },
      github
    );
    const all = server.accounts();
    all.update(all.userByName("cat").id, { blocked: true });
    const page = browser(server);
    assert.equal(
      await server.oauth(page, "github", { purpose: "sign-in" }, github),
      "blocked"
    );
    assert.equal(page.cookies.has("__Host-pbd_session"), false);
  });
});

describe("administration", () => {
  test("lists people with what they keep", async () => {
    const server = await serve();
    const admin = server.seed("admin", { admin: true });
    const ann = server.seed("ann");
    await ann.put("a", save("A"));
    await ann.put("b", save("B"));
    await ann.call("DELETE", "/projects/b?baseRevision=1");
    const { users } = (await admin.get("/admin/users")).json;
    const listed = users.find((user) => user.username === "ann");
    assert.deepEqual(listed, {
      id: ann.me.id,
      username: "ann",
      admin: false,
      hasPassword: true,
      logins: [],
      blocked: false,
      createdAt: listed.createdAt,
      lastSeenAt: listed.lastSeenAt,
      projects: 1,
      bytes: Buffer.byteLength(JSON.stringify(sampleProject())),
    });
    assert.equal(JSON.stringify(users).includes("unset"), false);
  });

  test("oneself is protected, and there is always an admin left", async () => {
    const server = await serve();
    const admin = server.seed("admin", { admin: true });
    for (const [method, body] of [
      ["PATCH", { admin: false }],
      ["PATCH", { blocked: true }],
      ["DELETE", { projects: "delete" }],
    ]) {
      const result = await admin.call(method, `/admin/users/${admin.me.id}`, {
        body,
      });
      assert.deepEqual(outcome(result), [409, "yourself"]);
    }
    // The store holds to it by itself.
    const all = server.accounts();
    assert.equal(all.update(admin.me.id, { admin: false }), "last-admin");
    assert.equal(all.update(admin.me.id, { blocked: true }), "last-admin");
    assert.equal(all.remove(admin.me.id, undefined), "last-admin");
    assert.equal((await admin.get("/admin/users")).status, 200);

    const second = server.seed("second", { admin: true });
    assert.equal(
      (
        await admin.call("PATCH", `/admin/users/${second.me.id}`, {
          body: { admin: false },
        })
      ).status,
      200
    );
    assert.equal((await second.get("/admin/users")).status, 403);
  });

  test("two admins blocking each other at once leave one", async () => {
    const server = await serve();
    const a = server.seed("a-admin", { admin: true });
    const b = server.seed("b-admin", { admin: true });
    const results = await Promise.all([
      a.call("PATCH", `/admin/users/${b.me.id}`, { body: { blocked: true } }),
      b.call("PATCH", `/admin/users/${a.me.id}`, { body: { blocked: true } }),
    ]);
    assert.deepEqual(results.map((result) => result.status).sort(), [200, 401]);
    assert.equal(
      server
        .accounts()
        .users()
        .filter((user) => !user.blocked).length,
      1
    );
  });

  test("unknown people and bad bodies are refused", async () => {
    const server = await serve();
    const admin = server.seed("admin", { admin: true });
    const ann = server.seed("ann");
    for (const [method, path, body, status] of [
      ["POST", "/admin/users/nobody/reset", undefined, 404],
      ["PATCH", "/admin/users/nobody", { blocked: true }, 404],
      ["PATCH", `/admin/users/${ann.me.id}`, { blocked: "yes" }, 400],
      ["DELETE", "/admin/users/nobody", { projects: "delete" }, 404],
      ["DELETE", `/admin/users/${ann.me.id}`, {}, 400],
      [
        "DELETE",
        `/admin/users/${ann.me.id}`,
        { projects: "transfer", to: "nobody" },
        400,
      ],
      [
        "DELETE",
        `/admin/users/${ann.me.id}`,
        { projects: "transfer", to: ann.me.id },
        400,
      ],
      ["POST", "/admin/invites", { admin: 1 }, 400],
    ])
      assert.equal(
        (await admin.call(method, path, { body })).status,
        status,
        `${method} ${path} ${JSON.stringify(body)}`
      );
    assert.equal((await ann.get("/projects")).status, 200);
  });

  test("removing a person moves their projects or deletes them", async () => {
    const server = await serve();
    const admin = server.seed("admin", { admin: true });
    const ann = server.seed("ann");
    const bob = server.seed("bob");
    await ann.put("kept", save("Kept"));
    await bob.put("gone", save("Gone"));
    const remove = (page, body) =>
      admin.call("DELETE", `/admin/users/${page.me.id}`, { body });
    assert.equal(
      (await remove(ann, { projects: "transfer", to: admin.me.id })).status,
      200
    );
    assert.equal((await remove(bob, { projects: "delete" })).status, 200);
    assert.deepEqual(
      (await admin.get("/projects")).json.projects.map((entry) => entry.id),
      ["kept"]
    );
    assert.equal((await admin.get("/projects/kept")).status, 200);
    assert.equal(server.store.get("gone"), undefined);
    assert.equal((await ann.get("/projects")).status, 401);
    assert.equal((await bob.get("/projects")).status, 401);
    assert.equal(server.accounts().users().length, 1);
  });
});

describe("limits", () => {
  test("on a person's projects: new and revived ones, not saves of those they have", async () => {
    const server = await serve({ settings: { maxUserProjects: 2 } });
    const ann = server.seed("ann");
    const bob = server.seed("bob");
    await ann.put("a");
    await ann.put("b");
    const third = await ann.put("c");
    assert.deepEqual(outcome(third), [413, "project-limit"]);
    assert.match(third.json.message, /limit of 2 projects/);
    assert.equal((await ann.put("a", save("A", 1))).status, 200);
    assert.equal((await bob.put("c")).status, 200);
    await ann.call("DELETE", "/projects/b?baseRevision=1");
    assert.equal((await ann.put("d")).status, 200);
    assert.deepEqual(outcome(await ann.put("b", save("B", 2))), [
      413,
      "project-limit",
    ]);
  });

  test("on the bytes of their current versions, which a smaller save always gets under", async () => {
    const size = Buffer.byteLength(JSON.stringify(sampleProject({ pad: "" })));
    const project = (pad, baseRevision) =>
      save("p", baseRevision, { pad: "x".repeat(pad) });
    const dir = mkdtempSync(join(tmpdir(), "perfboard-auth-"));
    const server = await serve({
      dir,
      settings: { maxUserBytes: 2 * size + 100 },
    });
    try {
      const ann = server.seed("ann");
      assert.equal((await ann.put("a", project(60, 0))).status, 200);
      assert.equal((await ann.put("b", project(40, 0))).status, 200);
      const over = await ann.put("b", project(41, 1));
      assert.deepEqual(outcome(over), [413, "storage-full"]);
      assert.match(over.json.message, new RegExp(`${2 * size + 100} bytes`));
      assert.deepEqual(outcome(await ann.put("c", project(0, 0))), [
        413,
        "storage-full",
      ]);
      assert.equal((await ann.put("a", project(59, 1))).status, 200);
      assert.equal((await ann.put("b", project(41, 1))).status, 200);
    } finally {
      await open.pop().close();
    }
    // The limit lowered under what is kept: shrinking still works.
    const lower = await serve({ dir, settings: { maxUserBytes: 10 } });
    const all = lower.accounts();
    const page = browser(lower);
    page.me = all.me(all.userByName("ann"));
    page.cookies.set("__Host-pbd_session", all.startSession(page.me.id));
    assert.equal((await page.put("a", project(1, 2))).status, 200);
    assert.equal((await page.put("a", project(2, 3))).status, 413);
    await open.pop().close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("history is capped for each owner by itself", () => {
    const store = new ProjectStore({
      file: ":memory:",
      ownerBytes: 100,
      retention: { totalBytes: 0 },
    });
    const limits = { projects: 10, bytes: 1_000_000 };
    const text = (n) => JSON.stringify(sampleProject({ n }));
    const all = new Accounts(store);
    const owner = (name) => {
      const { token } = all.createJoinInvite(false, null);
      return all.join(tokenHash(token), name, { passwordHash: "x" }).userId;
    };
    const ann = store.ownedBy(owner("ann"), limits);
    const bob = store.ownedBy(owner("bob"), limits);
    ann.put("a", "a", text(0), 0);
    ann.put("a", "a", text(1), 1);
    for (let n = 0; n < 5; n++) bob.put("b", "b", text(n), n);
    // Bob's old revisions go, oldest first; Ann's one is hers to keep.
    assert.deepEqual(
      ann.revisions("a").map((row) => row.revision),
      [2, 1]
    );
    assert.deepEqual(
      bob.revisions("b").map((row) => row.revision),
      [5, 4]
    );
    store.close();
  });

  test("failed sign-ins: by name and address first, without shutting the owner out", async () => {
    const time = clock();
    const server = await serve({
      now: time.now,
      settings: { trustProxy: 1 },
    });
    server.seed("ann", { passwordHash: await hashed() });
    const from = (address) => ({ "X-Forwarded-For": `6.6.6.6, ${address}` });
    const page = browser(server);
    for (let n = 0; n < 5; n++)
      assert.equal(
        (await page.signIn("ann", "guess", from("10.0.0.1"))).status,
        401
      );
    const limited = await page.signIn("ann", PASSWORD, from("10.0.0.1"));
    assert.deepEqual(outcome(limited), [429, "too-many"]);
    assert.equal(limited.headers.get("retry-after"), "900");
    assert.equal(
      (await page.signIn("ann", PASSWORD, from("10.0.0.2"))).status,
      200
    );
    time.at += 15 * 60 * 1000;
    assert.equal(
      (await page.signIn("ann", PASSWORD, from("10.0.0.1"))).status,
      200
    );
  });

  test("failed sign-ins: by address over many names, and by name over many addresses", async () => {
    const time = clock();
    const server = await serve({
      now: time.now,
      settings: { trustProxy: 1 },
    });
    server.seed("ann", { passwordHash: await hashed() });
    const page = browser(server);
    const attempt = (name, address, password = "guess") =>
      page.signIn(name, password, { "X-Forwarded-For": address });
    for (let n = 0; n < 20; n++)
      assert.equal((await attempt(`name${n}`, "10.0.0.1")).status, 401);
    assert.equal((await attempt("other", "10.0.0.1")).status, 429);
    // An IPv4 address is the same one written as IPv6.
    assert.equal((await attempt("other", "::ffff:10.0.0.1")).status, 429);
    assert.equal((await attempt("other", "10.0.0.2")).status, 401);

    // Eight at once, each from its own address: as many as there are places to hash in.
    for (let n = 0; n < 300; n += 8) {
      const batch = Array.from({ length: Math.min(8, 300 - n) }, (_, each) =>
        attempt("ann", `10.1.${(n + each) >> 8}.${(n + each) % 256}`)
      );
      for (const result of await Promise.all(batch))
        assert.equal(result.status, 401);
    }
    const limited = await attempt("ann", "10.2.0.1", PASSWORD);
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("retry-after"), "300");
    time.at += 5 * 60 * 1000;
    assert.equal((await attempt("ann", "10.2.0.1", PASSWORD)).status, 200);
  });

  test("without a proxy, X-Forwarded-For is not believed", async () => {
    const server = await serve();
    const page = browser(server);
    const statuses = [];
    for (let n = 0; n < 7; n++)
      statuses.push(
        (
          await page.signIn("ann", "guess", {
            "X-Forwarded-For": `10.0.0.${n}`,
          })
        ).status
      );
    assert.deepEqual(statuses, [401, 401, 401, 401, 401, 429, 429]);
  });

  test("invite checks and sign-ins at a provider are limited by address", async () => {
    const server = await serve();
    const page = browser(server);
    const token = server.invite();
    for (let n = 0; n < 30; n++)
      assert.equal(
        (await page.post("/invites/check", { token: `no${n}` })).status,
        404
      );
    assert.equal((await page.post("/invites/check", { token })).status, 429);
    assert.equal((await page.join(token, "ann")).status, 429);

    for (let n = 0; n < 30; n++)
      assert.equal(
        (await page.post("/oauth/github/start", { purpose: "sign-in" })).status,
        200
      );
    const limited = await page.post("/oauth/github/start", {
      purpose: "sign-in",
    });
    assert.deepEqual(outcome(limited), [429, "too-many"]);
    assert.ok(Number(limited.headers.get("retry-after")) > 0);
  });

  test("bodies that aren't saves are JSON of 16 KiB at most", async () => {
    const server = await serve();
    const page = browser(server);
    const long = await page.post("/sign-in", {
      username: "a",
      password: "x".repeat(16 * 1024),
    });
    assert.deepEqual(outcome(long), [413, "payload-too-large"]);
    for (const path of ["/sign-in", "/sign-out", "/invites/use"]) {
      const result = await server.call("POST", path, {
        raw: '{"a":1}',
        headers: { Origin: PUBLIC_URL, "Content-Type": "text/plain" },
      });
      assert.equal(result.status, 415, path);
    }
    const untyped = await server.call("POST", "/sign-out", {
      raw: new Uint8Array(Buffer.from('{"everywhere":true}')),
      headers: { Origin: PUBLIC_URL },
    });
    assert.equal(untyped.status, 415);
  });
});

/** A PUT whose body is held back after its first bytes. */
function slowPut(server, page, id) {
  const body = JSON.stringify(save("slow"));
  const { promise, resolve, reject } = Promise.withResolvers();
  const sent = request(
    `${server.url}/projects/${id}`,
    {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body),
        Origin: PUBLIC_URL,
        Cookie: page.cookie,
        "X-Perfboard-User": page.me.id,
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
  return {
    answered: promise,
    finish: () => sent.end(body.slice(10)),
    abort: () => {
      promise.catch(() => {});
      sent.destroy();
    },
  };
}

const pause = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));

describe("slow uploads", () => {
  test("hold up nobody else, and only two of one person's are read at once", async () => {
    const server = await serve();
    const ann = server.seed("ann");
    const bob = server.seed("bob");
    const first = slowPut(server, ann, "one");
    const second = slowPut(server, ann, "two");
    await pause();
    assert.equal((await bob.put("bobs")).status, 200);
    // Ann's third waits for one of her two.
    let third = false;
    const waiting = ann.put("three").then((result) => {
      third = true;
      return result;
    });
    await pause(150);
    assert.equal(third, false);
    first.finish();
    assert.equal((await first.answered).status, 200);
    assert.equal((await waiting).status, 200);
    second.finish();
    assert.equal((await second.answered).status, 200);
  });

  test("one given up frees its place", async () => {
    const server = await serve();
    const ann = server.seed("ann");
    const first = slowPut(server, ann, "one");
    const second = slowPut(server, ann, "two");
    await pause();
    const waiting = ann.put("three");
    await pause();
    first.abort();
    second.abort();
    assert.equal((await waiting).status, 200);
  });

  test("a body that takes too long is 408", async () => {
    const server = await serve({ bodyTimeoutMs: 100 });
    const ann = server.seed("ann");
    const slow = slowPut(server, ann, "one");
    const answer = await slow.answered;
    assert.equal(answer.status, 408);
    assert.equal(answer.json.error, "timeout");
    slow.abort();
    assert.equal(server.store.get("one"), undefined);
    assert.equal((await ann.put("two")).status, 200);
  });

  test("a save under way when its account is blocked writes nothing", async () => {
    const server = await serve();
    const ann = server.seed("ann");
    const slow = slowPut(server, ann, "one");
    await pause();
    server.accounts().update(ann.me.id, { blocked: true });
    slow.finish();
    assert.equal((await slow.answered).status, 401);
    assert.equal(server.store.get("one"), undefined);
  });
});

/** The tables of a version 1 database, as the server made them before accounts. */
const VERSION_1 = `
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
  INSERT INTO meta VALUES ('user_version', '1');
  CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL,
    name TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER
  ) WITHOUT ROWID;
  CREATE TABLE revisions (
    id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL,
    name TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    size INTEGER NOT NULL,
    hash TEXT NOT NULL,
    body TEXT NOT NULL,
    PRIMARY KEY (id, revision)
  ) WITHOUT ROWID;
  CREATE INDEX projects_deleted_at ON projects (deleted_at) WHERE deleted_at IS NOT NULL;
  INSERT INTO projects VALUES ('old', 1, 'Old board', 1000, NULL);
  INSERT INTO revisions VALUES ('old', 1, 'Old board', 1000, 12, 'h', '{"board":{}}');
`;

describe("a database from before accounts", () => {
  test("is copied, claimed by the first admin, and keeps working with AUTH off and on", async () => {
    const dir = mkdtempSync(join(tmpdir(), "perfboard-auth-"));
    const file = join(dir, "projects.sqlite");
    const copy = join(dir, "projects-before-v2.sqlite");
    const raw = new DatabaseSync(file);
    raw.exec("PRAGMA journal_mode = WAL");
    raw.exec(VERSION_1);
    raw.close();
    const sessions = {};
    const resume = (server, name) => {
      const all = server.accounts();
      const page = browser(server);
      page.me = all.me(all.userByName(name));
      page.cookies.set("__Host-pbd_session", sessions[name]);
      return page;
    };
    const ids = async (page) =>
      (await page.get("/projects")).json.projects.map((entry) => entry.id);
    try {
      const first = await serve({ dir });
      assert.ok(existsSync(copy));
      assert.match(first.lines.join("\n"), /copied the database to/);
      const before = new DatabaseSync(copy);
      assert.equal(before.prepare("SELECT value FROM meta").get().value, "1");
      assert.equal(before.prepare("SELECT id FROM projects").get().id, "old");
      before.close();

      const boss = browser(first);
      await boss.join(first.bootstrapToken(), "boss");
      sessions.boss = boss.cookies.get("__Host-pbd_session");
      assert.deepEqual(await ids(boss), ["old"]);
      assert.equal((await boss.get("/projects/old")).status, 200);
      const ann = first.seed("ann", { admin: true });
      sessions.ann = ann.cookies.get("__Host-pbd_session");
      await ann.put("anns");
      await open.pop().close();

      // AUTH off: one list for everyone, and what is saved has no owner.
      const off = await startTestServer({ dir });
      assert.deepEqual((await off.call("GET", "/me")).json, { auth: false });
      assert.deepEqual(
        (await off.call("GET", "/projects")).json.projects
          .map((entry) => entry.id)
          .sort(),
        ["anns", "old"]
      );
      await off.put("loose", save("Loose"));
      await off.put("anns", save("Edited with AUTH off", 1));
      assert.equal((await off.call("POST", "/sign-in")).status, 404);
      await off.close({ keepFiles: true });

      // On again: the ownerless goes to the oldest admin; Ann's stays Ann's.
      const again = await serve({ dir });
      assert.deepEqual((await ids(resume(again, "boss"))).sort(), [
        "loose",
        "old",
      ]);
      assert.deepEqual(await ids(resume(again, "ann")), ["anns"]);
      await open.pop().close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("with no projects has nothing to copy, and a copy already there is left", () => {
    const dir = mkdtempSync(join(tmpdir(), "perfboard-auth-"));
    try {
      const empty = join(dir, "projects.sqlite");
      let raw = new DatabaseSync(empty);
      raw.exec(VERSION_1.split("INSERT INTO projects")[0]);
      raw.close();
      new ProjectStore({ file: empty }).close();
      assert.equal(existsSync(join(dir, "projects-before-v2.sqlite")), false);

      rmSync(empty);
      raw = new DatabaseSync(empty);
      raw.exec(VERSION_1);
      raw.close();
      const kept = new DatabaseSync(join(dir, "projects-before-v2.sqlite"));
      kept.exec("CREATE TABLE mine (x)");
      kept.close();
      const store = new ProjectStore({ file: empty });
      assert.equal(store.backup, undefined);
      store.close();
      const after = new DatabaseSync(join(dir, "projects-before-v2.sqlite"));
      assert.ok(after.prepare("SELECT * FROM sqlite_master").get());
      after.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the log", () => {
  test("holds no password, token, cookie, code, state or client secret", async () => {
    const server = await serve();
    const secrets = [
      PASSWORD,
      "wrong password, logged?",
      CLIENTS.discord.clientSecret,
      CLIENTS.github.clientSecret,
    ];
    const adminToken = server.bootstrapToken();
    const admin = browser(server);
    await admin.join(adminToken, "admin");
    const invite = inviteToken(
      (await admin.post("/admin/invites", {})).json.url
    );
    const ann = browser(server);
    await ann.post("/invites/check", { token: invite });
    await ann.join(invite, "ann");
    await ann.signIn("ann", "wrong password, logged?");
    await ann.signIn("ann");
    const reset = inviteToken(
      (await admin.post(`/admin/users/${ann.me.id}/reset`)).json.url
    );
    secrets.push(adminToken, invite, reset);
    for (const page of [admin, ann]) secrets.push(...page.cookies.values());

    const cat = browser(server);
    const join = await cat.post("/oauth/github/start", {
      purpose: "join",
      invite: server.invite(),
      username: "cat",
    });
    const flow = cat.cookies.get("__Host-pbd_flow");
    const back = server.provider.approve(join.json.url, { id: 1, login: "c" });
    await server.callback(cat, "github", back);
    secrets.push(back.code, back.state, flow);
    const failed = await cat.post("/oauth/discord/start", {
      purpose: "sign-in",
    });
    const wrong = {
      code: "a-code-in-a-query",
      state: new URL(failed.json.url).searchParams.get("state"),
    };
    await server.callback(cat, "discord", wrong);
    secrets.push(wrong.code, wrong.state);
    for (const { body } of server.provider.requests)
      if (body.get("code_verifier")) secrets.push(body.get("code_verifier"));
    await pause();

    // The one line that is meant to hold a token: this start's invite for an admin.
    const lines = server.lines
      .filter((line) => !line.includes("no admin yet"))
      .join("\n");
    assert.match(lines, /sign-in failed/);
    for (const secret of secrets) {
      assert.ok(secret, "a secret to look for");
      assert.equal(lines.includes(secret), false, secret);
    }
    assert.equal(/access-[0-9a-f-]{36}/.test(lines), false);
  });
});
