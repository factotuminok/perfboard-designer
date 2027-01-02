import assert from "node:assert/strict";
import { Accounts } from "../src/auth/accounts.ts";
import { tokenHash } from "../src/auth/tokens.ts";
import { CLIENTS, startFakeProvider } from "./fake-provider.mjs";
import { sampleProject, startTestServer } from "./support.mjs";

export const PUBLIC_URL = "https://boards.example";
export const PASSWORD = "correct horse battery";
export const SETTINGS = {
  publicUrl: PUBLIC_URL,
  origin: PUBLIC_URL,
  apiPath: "/api",
  clients: CLIENTS,
  trustProxy: 0,
  maxUserProjects: 200,
  maxUserBytes: 100 * 1024 * 1024,
};

/** A save's body. */
export const save = (name = "Board", baseRevision = 0, extra = {}) => ({
  name,
  project: sampleProject(extra),
  baseRevision,
});

export const inviteToken = (url) => {
  const [address, token] = url.split("#invite=");
  assert.equal(address, `${PUBLIC_URL}/app/`);
  return token;
};

/**
 * One browser on a server: it keeps cookies, sends the editor's Origin with every write and,
 * once it knows who is signed in, X-Perfboard-User with every project request.
 */
export function browser(server) {
  const cookies = new Map();
  const page = {
    cookies,
    me: undefined,
    get cookie() {
      return [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    },
    async call(method, path, { headers = {}, ...options } = {}) {
      const sent = {};
      if (method !== "GET" && method !== "HEAD") sent.Origin = PUBLIC_URL;
      if (cookies.size > 0) sent.Cookie = page.cookie;
      if (page.me && path.startsWith("/projects"))
        sent["X-Perfboard-User"] = page.me.id;
      const result = await server.call(method, path, {
        ...options,
        headers: { ...sent, ...headers },
      });
      for (const set of result.headers.getSetCookie()) {
        const [pair, ...attributes] = set.split("; ");
        const [name, value] = pair.split("=");
        if (value === "" || attributes.includes("Max-Age=0"))
          cookies.delete(name);
        else cookies.set(name, value);
      }
      if (result.json?.user !== undefined)
        page.me = result.json.user ?? undefined;
      return result;
    },
    get: (path, options) => page.call("GET", path, options),
    post: (path, body, headers) => page.call("POST", path, { body, headers }),
    put: (id, body = save(), headers) =>
      page.call("PUT", `/projects/${id}`, { body, headers }),
    signIn: (username, password = PASSWORD, headers) =>
      page.post("/sign-in", { username, password }, headers),
    join: (token, username, password = PASSWORD) =>
      page.post("/invites/use", { token, username, password }),
  };
  return page;
}

/** A server with accounts and a stand-in for the providers. */
export async function startAuthServer({ settings, ...options } = {}) {
  const provider = await startFakeProvider();
  const server = await startTestServer({
    auth: { ...SETTINGS, ...settings },
    providerUrls: provider.urls,
    ...options,
  });
  const accounts = () => new Accounts(server.store, options.now);

  const test = Object.assign(server, {
    provider,
    accounts,
    /** The token of the admin invite the latest start printed. */
    bootstrapToken() {
      const line = server.lines.findLast((each) => each.includes("#invite="));
      return inviteToken(/https:\S+/.exec(line)[0]);
    },
    /**
     * An account made straight in the database, with a browser signed in to it: quicker than
     * going through the API, which hashes a password each time.
     */
    seed(username, { admin = false, passwordHash = "unset" } = {}) {
      const all = accounts();
      const { token } = all.createJoinInvite(admin, null);
      const result = all.join(tokenHash(token), username, { passwordHash });
      assert.equal(result.kind, "joined");
      const page = browser(server);
      page.cookies.set("__Host-pbd_session", all.startSession(result.userId));
      page.me = all.me(all.user(result.userId));
      return page;
    },
    /** A join invite's token. */
    invite: (admin = false) => accounts().createJoinInvite(admin, null).token,
    /** Starts a flow in `page`, approves it at the fake provider and comes back. */
    async oauth(page, provider_, body, user) {
      const start = await page.post(`/oauth/${provider_}/start`, body);
      assert.equal(start.status, 200, start.text);
      const back = provider.approve(start.json.url, user);
      return test.callback(page, provider_, back);
    },
    /** The provider sending the browser back; the answer is the `#auth=` result. */
    async callback(page, provider_, query) {
      const result = await page.get(
        `/oauth/${provider_}/callback?${new URLSearchParams(query)}`
      );
      assert.equal(result.status, 302, result.text);
      const [address, outcome] = result.headers.get("location").split("#auth=");
      assert.equal(address, `${PUBLIC_URL}/app/`);
      return outcome;
    },
  });
  const close = server.close.bind(server);
  test.close = async (how) => {
    await close(how);
    await provider.close();
  };
  return test;
}
