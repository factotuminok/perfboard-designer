/** Accounts: who is asking, signing in, invites and the people an admin looks after. */
import { Slots } from "../slots.ts";
import {
  admit,
  ApiResponse,
  badKey,
  blocked,
  failure,
  invalidRequest,
  isResponse,
  json,
  notFound,
  readFields,
  type ApiRequest,
  type Route,
} from "../http.ts";
import type { Limits, ProjectStore } from "../store.ts";
import {
  Accounts,
  FLOW_MS,
  MAX_KEY_NAME_LENGTH,
  MAX_KEYS,
  SESSION_MS,
  USERNAME_PATTERN,
  type Flow,
  type Identity,
  type KeyCaller,
  type Session,
} from "./accounts.ts";
import { addressKey, attempt, RateLimiter } from "./limits.ts";
import {
  authorizeUrl,
  identify,
  OAuthError,
  PROVIDER_URLS,
  type ProviderUrls,
} from "./oauth.ts";
import {
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  Passwords,
  validPassword,
} from "./passwords.ts";
import {
  inviteUrl,
  PROVIDERS,
  type AuthSettings,
  type Provider,
} from "./settings.ts";
import { newToken, tokenHash } from "./tokens.ts";

const MINUTE_MS = 60_000;

/**
 * Small bodies being read at once: each holds a little memory until it has arrived. Nobody waits
 * for a turn, as a queue everyone shares is one a few senders can fill. Anyone can send one
 * without signing in, so those are counted by address; a signed-in sender's are counted by user,
 * apart, so that an admin can still act while strangers hold every open place.
 */
const OPEN_BODIES = { total: 256, perKey: 8, maxWaiting: 0 };
const SESSION_BODIES = { total: 64, perKey: 8, maxWaiting: 0 };

export interface AuthOptions {
  store: ProjectStore;
  settings: AuthSettings;
  log: (line: string) => void;
  now?: () => number;
  /** Stands in for Discord and GitHub (tests only). */
  providerUrls?: Partial<Record<Provider, ProviderUrls>>;
}

/** What the API needs of accounts. */
export interface Auth {
  origin: string;
  limits: Limits;
  routes: Route[];
  /** The running session the request's cookie is for, blocked or not. */
  session(request: ApiRequest): Session | undefined;
  /** Whom the request's API key is for, or the response that refuses it. */
  key(request: ApiRequest): KeyCaller | ApiResponse;
  /**
   * At the start: gives projects without an owner to the oldest admin, or, while there is no
   * admin, returns the link that makes one.
   */
  start(): string | undefined;
  /** Drops what has run out. */
  purge(): void;
}

const badCredentials = (message = "Wrong username or password.") =>
  failure(401, "bad-credentials", message);
const inviteInvalid = () =>
  failure(
    404,
    "invite-invalid",
    "This link doesn't work: it was used already, or it has run out."
  );
const invalidUsername = () =>
  failure(
    400,
    "invalid-username",
    "A username is 3 to 32 letters, digits, - or _, starting with a letter or digit."
  );
const usernameTaken = () =>
  failure(409, "username-taken", "That username is taken.");
const weakPassword = () =>
  failure(
    400,
    "weak-password",
    `A password has ${MIN_PASSWORD_LENGTH} to ${MAX_PASSWORD_LENGTH} characters.`
  );
const yourself = () =>
  failure(409, "yourself", "You can't do that to your own account.");
const lastAdmin = () =>
  failure(409, "last-admin", "There has to be an admin left.");

function tooMany(wait: number): ApiResponse {
  const minutes = Math.ceil(wait / 60);
  return failure(
    429,
    "too-many",
    `Too many attempts. Try again in ${minutes} minute${
      minutes === 1 ? "" : "s"
    }.`,
    undefined,
    { "Retry-After": String(wait) }
  );
}

/**
 * Only what HTTP allows around a cookie. `trim()` would also take a non-breaking space off, which
 * a header's raw byte 0xA0 reads as: another site under the same domain could then set a cookie
 * with such a name, which the browser doesn't see as `__Host-`, and have it read as ours.
 */
const unpadded = (text: string) => text.replace(/^[ \t]+|[ \t]+$/g, "");

/** A cookie's value; none when the name is there twice, as one of the two isn't ours. */
function cookieValue(
  header: string | undefined,
  name: string
): string | undefined {
  const values: string[] = [];
  for (const part of header?.split(";") ?? []) {
    const equals = part.indexOf("=");
    if (unpadded(part.slice(0, equals)) === name)
      values.push(unpadded(part.slice(equals + 1)));
  }
  return (values.length === 1 && values[0]) || undefined;
}

const asProvider = (value: string) =>
  PROVIDERS.find((provider) => provider === value);

export function createAuth(options: AuthOptions): Auth {
  const { store, settings, log } = options;
  const now = options.now ?? Date.now;
  const accounts = new Accounts(store, now);
  const passwords = new Passwords();
  const providers = PROVIDERS.filter((provider) => settings.clients[provider]);
  const urls = { ...PROVIDER_URLS, ...options.providerUrls };

  const limiter = (limit: number, minutes: number) =>
    new RateLimiter(limit, minutes * MINUTE_MS, now);
  // By username alone it's far looser and shorter: anyone can fail in another's name.
  const signInByAddress = limiter(20, 15);
  const signInByBoth = limiter(5, 15);
  const signInByName = limiter(300, 5);
  const invitesByAddress = limiter(30, 15);
  const startsByAddress = limiter(30, 15);

  const addressOf = (request: ApiRequest) => addressKey(request.address ?? "");

  const signInAttempt = (request: ApiRequest, username: string) => {
    const address = addressOf(request);
    return attempt(
      [signInByAddress, address],
      [signInByBoth, `${address} ${username}`],
      [signInByName, username]
    );
  };

  const openBodies = new Slots(OPEN_BODIES);
  const sessionBodies = new Slots(SESSION_BODIES);
  /** `readFields`, in the sender's turn. */
  async function read(request: ApiRequest, optional = false) {
    const user = session(request)?.user.id;
    const release = await (user === undefined
      ? openBodies.acquire(addressOf(request))
      : sessionBodies.acquire(user));
    try {
      return await readFields(request, optional);
    } finally {
      release();
    }
  }

  const secure = settings.publicUrl.startsWith("https:");
  // `__Host-` has the browser refuse the cookie from any other host, path or plain http.
  const prefix = secure ? "__Host-" : "";
  const sessionName = `${prefix}pbd_session`;
  const flowName = `${prefix}pbd_flow`;
  const cookie = (name: string, value: string, maxAgeMs: number) =>
    `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${
      maxAgeMs / 1000
    }${secure ? "; Secure" : ""}`;
  const noSession = cookie(sessionName, "", 0);

  const sessionToken = (request: ApiRequest) =>
    cookieValue(request.cookie, sessionName);
  const session = (request: ApiRequest) => {
    const token = sessionToken(request);
    return token === undefined ? undefined : accounts.session(token);
  };

  function key(request: ApiRequest): KeyCaller | ApiResponse {
    const given = /^Bearer +([^ ]+)$/i.exec(request.authorization ?? "")?.[1];
    const caller = given === undefined ? undefined : accounts.key(given);
    if (!caller) return badKey();
    return caller.user.blocked ? blocked() : caller;
  }

  /** A new session in place of any the browser had: the cookie that carries it. */
  function newSession(request: ApiRequest, userId: string): string {
    const old = sessionToken(request);
    if (old !== undefined) accounts.endSession(old);
    return cookie(sessionName, accounts.startSession(userId), SESSION_MS);
  }

  const me = (userId: string) => accounts.me(accounts.user(userId)!);
  const signedIn = (request: ApiRequest, userId: string) => {
    const set = newSession(request, userId);
    return json(200, { user: me(userId) }, { "Set-Cookie": set });
  };

  const redirectUri = (provider: Provider) =>
    `${settings.publicUrl}${settings.apiPath}/oauth/${provider}/callback`;

  /** Back to the editor with the result in the fragment. */
  const back = (result: string, ...cookies: string[]) =>
    new ApiResponse(302, "text/plain; charset=utf-8", "", {
      Location: `${settings.publicUrl}/app/#auth=${result}`,
      "Set-Cookie": cookies,
    });

  /** What a sign-in at a provider does once it is known who came back. */
  function finish(
    request: ApiRequest,
    flow: Flow,
    identity: Identity,
    over: string
  ): ApiResponse {
    if (flow.purpose === "sign-in") {
      const user = accounts.signInWith(identity);
      if (!user) return back("no-account", over);
      if (user.blocked) return back("blocked", over);
      return back("signed-in", over, newSession(request, user.id));
    }
    if (flow.purpose === "join") {
      const result = accounts.join(flow.inviteHash, flow.username, identity);
      if (result.kind !== "joined") return back(result.kind, over);
      return back("joined", over, newSession(request, result.userId));
    }
    // Asked again: the session may have ended while the provider answered.
    const current = session(request);
    if (current?.user.id !== flow.userId) return back("failed", over);
    if (current.user.blocked) return back("blocked", over);
    return back(accounts.link(flow.userId, identity), over);
  }

  const routes: Route[] = [
    {
      method: "GET",
      path: "/me",
      access: "open",
      handle({ request }) {
        const current = session(request);
        const user =
          current && !current.user.blocked ? accounts.me(current.user) : null;
        return json(
          200,
          { auth: true, providers, user },
          !user && sessionToken(request) !== undefined
            ? { "Set-Cookie": noSession }
            : undefined
        );
      },
    },
    {
      method: "POST",
      path: "/sign-in",
      access: "open",
      async handle({ request }) {
        const address = addressOf(request);
        // An address already over its limit is told so before its body is read.
        const wait = signInByAddress.wait(address);
        if (wait > 0) return tooMany(wait);
        const body = await read(request);
        if (isResponse(body)) return body;
        const { username, password } = body.fields;
        if (typeof username !== "string" || typeof password !== "string")
          return invalidRequest("username and password must be strings.");
        // Cut short, it is still longer than any username.
        const name = username.toLowerCase().slice(0, 64);
        const tried = signInAttempt(request, name);
        if (tried.wait > 0) return tooMany(tried.wait);
        const user = accounts.userByName(name);
        const check = await passwords
          .verify(password, user?.passwordHash, address)
          .catch((error: unknown) => {
            tried.refund();
            throw error;
          });
        if (!user || !check.ok) return badCredentials();
        tried.refund();
        // It may have been changed, or the account blocked or removed, while the hash ran.
        const current = accounts.user(user.id);
        if (current?.passwordHash !== user.passwordHash)
          return badCredentials();
        if (current.blocked) return blocked();
        if (check.rehash)
          accounts.rehash(user.id, user.passwordHash!, check.rehash);
        return signedIn(request, user.id);
      },
    },
    {
      method: "POST",
      path: "/sign-out",
      access: "open",
      async handle({ request }) {
        const body = await read(request, true);
        if (isResponse(body)) return body;
        const token = sessionToken(request);
        if (token !== undefined) {
          if (body.fields.everywhere === true) {
            const current = accounts.session(token);
            if (current) accounts.endSessions(current.user.id);
          }
          accounts.endSession(token);
        }
        return json(200, {}, { "Set-Cookie": noSession });
      },
    },
    {
      method: "POST",
      path: "/invites/check",
      access: "open",
      async handle({ request }) {
        const address = addressOf(request);
        const wait = invitesByAddress.wait(address);
        if (wait > 0) return tooMany(wait);
        const body = await read(request);
        if (isResponse(body)) return body;
        const tried = attempt([invitesByAddress, address]);
        if (tried.wait > 0) return tooMany(tried.wait);
        const { token } = body.fields;
        const invite =
          typeof token === "string"
            ? accounts.invite(tokenHash(token))
            : undefined;
        if (!invite) return inviteInvalid();
        tried.refund();
        const { kind, expiresAt } = invite;
        return invite.kind === "join"
          ? json(200, { kind, admin: invite.admin, expiresAt })
          : json(200, { kind, username: invite.username, expiresAt });
      },
    },
    {
      method: "POST",
      path: "/invites/use",
      access: "open",
      async handle({ request }) {
        const address = addressOf(request);
        const wait = invitesByAddress.wait(address);
        if (wait > 0) return tooMany(wait);
        const body = await read(request);
        if (isResponse(body)) return body;
        const tried = attempt([invitesByAddress, address]);
        if (tried.wait > 0) return tooMany(tried.wait);
        const { token, username, password } = body.fields;
        const hash = typeof token === "string" ? tokenHash(token) : "";
        const invite = accounts.invite(hash);
        if (!invite) return inviteInvalid();
        tried.refund();
        if (invite.kind === "join") {
          const name =
            typeof username === "string" ? username.toLowerCase() : "";
          if (!USERNAME_PATTERN.test(name)) return invalidUsername();
          if (!validPassword(password)) return weakPassword();
          if (accounts.userByName(name)) return usernameTaken();
          // The invite and the name are checked again with the account's making.
          const result = accounts.join(hash, name, {
            passwordHash: await passwords.hash(password, address),
          });
          if (result.kind === "joined") return signedIn(request, result.userId);
          return result.kind === "username-taken"
            ? usernameTaken()
            : inviteInvalid();
        }
        if (!validPassword(password)) return weakPassword();
        const user = accounts.resetPassword(
          hash,
          await passwords.hash(password, address)
        );
        if (!user) return inviteInvalid();
        return user.blocked ? blocked() : signedIn(request, user.id);
      },
    },
    {
      method: "POST",
      path: "/oauth/:provider/start",
      access: "open",
      async handle({ request, params }) {
        const provider = asProvider(params.provider);
        const client = provider && settings.clients[provider];
        if (!provider || !client) return notFound();
        const tried = attempt([startsByAddress, addressOf(request)]);
        if (tried.wait > 0) return tooMany(tried.wait);
        const body = await read(request);
        if (isResponse(body)) return body;
        const { purpose, invite, username } = body.fields;
        const verifier = newToken();
        let flow: Flow;
        if (purpose === "sign-in") {
          flow = { provider, verifier, purpose };
        } else if (purpose === "link") {
          const current = admit(session(request), false);
          if (isResponse(current)) return current;
          flow = { provider, verifier, purpose, userId: current.user.id };
        } else if (purpose === "join") {
          const inviteHash =
            typeof invite === "string" ? tokenHash(invite) : "";
          if (accounts.invite(inviteHash)?.kind !== "join")
            return inviteInvalid();
          const name =
            typeof username === "string" ? username.toLowerCase() : "";
          if (!USERNAME_PATTERN.test(name)) return invalidUsername();
          if (accounts.userByName(name)) return usernameTaken();
          flow = { provider, verifier, purpose, inviteHash, username: name };
        } else {
          return invalidRequest('purpose must be "sign-in", "join" or "link".');
        }
        const state = newToken();
        const browser = newToken();
        accounts.saveFlow(state, browser, flow);
        const url = authorizeUrl(provider, urls[provider], client, {
          redirectUri: redirectUri(provider),
          state,
          verifier,
        });
        return json(
          200,
          { url },
          { "Set-Cookie": cookie(flowName, browser, FLOW_MS) }
        );
      },
    },
    {
      method: "GET",
      path: "/oauth/:provider/callback",
      access: "open",
      async handle({ request, params, query }) {
        const provider = asProvider(params.provider);
        const client = provider && settings.clients[provider];
        const answer = new URLSearchParams(query);
        const state = answer.get("state");
        const browser = cookieValue(request.cookie, flowName);
        if (!provider || !client || !state || !browser) return back("failed");
        const flow = accounts.takeFlow(state, browser, provider);
        if (!flow) return back("failed");
        const over = cookie(flowName, "", 0);
        const refused = answer.get("error");
        if (refused !== null)
          return back(
            refused === "access_denied" ? "cancelled" : "failed",
            over
          );
        const code = answer.get("code");
        if (!code) return back("failed", over);
        if (flow.purpose === "link") {
          // Before the code is spent: only the person who began this may end it.
          const current = session(request);
          if (current?.user.id !== flow.userId) return back("failed", over);
        }
        let identity: Identity;
        try {
          identity = await identify(provider, urls[provider], client, {
            code,
            verifier: flow.verifier,
            redirectUri: redirectUri(provider),
          });
        } catch (error) {
          if (!(error instanceof OAuthError)) throw error;
          log(
            `${new Date().toISOString()} ${provider} sign-in failed, ${
              error.message
            }`
          );
          return back("failed", over);
        }
        return finish(request, flow, identity, over);
      },
    },
    {
      method: "PUT",
      path: "/me/password",
      access: "session",
      async handle({ request }, { user }) {
        const address = addressOf(request);
        const wait = signInByAddress.wait(address);
        if (wait > 0) return tooMany(wait);
        const body = await read(request);
        if (isResponse(body)) return body;
        const { current, password } = body.fields;
        if (!validPassword(password)) return weakPassword();
        const wrong = () => badCredentials("The current password is wrong.");
        if (user.passwordHash !== null) {
          if (typeof current !== "string") return wrong();
          const tried = signInAttempt(request, user.username);
          if (tried.wait > 0) return tooMany(tried.wait);
          const check = await passwords
            .verify(current, user.passwordHash, address)
            .catch((error: unknown) => {
              tried.refund();
              throw error;
            });
          if (!check.ok) return wrong();
          tried.refund();
        }
        const hash = await passwords.hash(password, address);
        const still = admit(session(request), false);
        if (isResponse(still)) return still;
        // Changed by another request meanwhile: what was checked isn't the password any more.
        if (still.user.passwordHash !== user.passwordHash) return wrong();
        accounts.setPassword(user.id, hash, still.tokenHash);
        return json(200, { user: me(user.id) });
      },
    },
    {
      method: "DELETE",
      path: "/me/logins/:provider",
      access: "session",
      handle({ params }, { user }) {
        const provider = asProvider(params.provider);
        if (!provider) return notFound();
        const logins = accounts.logins(user.id);
        if (logins.some((login) => login.provider === provider)) {
          // A provider no longer set up is no way to sign in.
          const other = logins.some(
            (login) =>
              login.provider !== provider && settings.clients[login.provider]
          );
          if (user.passwordHash === null && !other)
            return failure(
              409,
              "last-login",
              "That is your only way to sign in. Set a password first."
            );
          accounts.unlink(user.id, provider);
        }
        return json(200, { user: me(user.id) });
      },
    },
    {
      method: "GET",
      path: "/key",
      access: "key",
      key: "read",
      handle: (_, { user, name, scope }) =>
        json(200, {
          user: { id: user.id, username: user.username },
          name,
          scope,
        }),
    },
    {
      method: "GET",
      path: "/me/keys",
      access: "session",
      handle: (_, { user }) =>
        json(200, {
          keys: accounts.keys(user.id),
          mcpUrl: settings.mcpUrl,
        }),
    },
    {
      method: "POST",
      path: "/me/keys",
      access: "session",
      async handle({ request }) {
        const body = await read(request);
        if (isResponse(body)) return body;
        const still = admit(session(request), false);
        if (isResponse(still)) return still;
        const { name, scope } = body.fields;
        const trimmed = typeof name === "string" ? name.trim() : "";
        if (
          trimmed === "" ||
          [...trimmed].length > MAX_KEY_NAME_LENGTH ||
          /\p{Cc}/u.test(trimmed)
        )
          return failure(
            400,
            "invalid-name",
            `A key's name is 1 to ${MAX_KEY_NAME_LENGTH} characters.`
          );
        if (scope !== "read" && scope !== "write")
          return failure(
            400,
            "invalid-scope",
            'scope must be "read" or "write".'
          );
        const made = accounts.createKey(still.user.id, trimmed, scope);
        if (made === "key-limit")
          return failure(
            409,
            "key-limit",
            `You have ${MAX_KEYS} keys already. Delete one to make another.`
          );
        return json(200, made);
      },
    },
    {
      method: "DELETE",
      path: "/me/keys/:id",
      access: "session",
      handle({ params }, { user }) {
        accounts.deleteKey(user.id, params.id);
        return json(200, {});
      },
    },
    {
      method: "GET",
      path: "/admin/users",
      access: "admin",
      handle: () =>
        json(200, {
          users: accounts.users(),
          invites: accounts.openInvites(),
        }),
    },
    {
      method: "POST",
      path: "/admin/invites",
      access: "admin",
      async handle({ request }) {
        const body = await read(request, true);
        if (isResponse(body)) return body;
        const still = admit(session(request), true);
        if (isResponse(still)) return still;
        const { admin = false } = body.fields;
        if (typeof admin !== "boolean")
          return invalidRequest("admin must be true or false.");
        const { id, token, expiresAt } = accounts.createJoinInvite(
          admin,
          still.user.id
        );
        return json(200, { id, url: inviteUrl(settings, token), expiresAt });
      },
    },
    {
      method: "DELETE",
      path: "/admin/invites/:id",
      access: "admin",
      handle({ params }) {
        accounts.deleteJoinInvite(params.id);
        return json(200, {});
      },
    },
    {
      method: "POST",
      path: "/admin/users/:id/reset",
      access: "admin",
      handle({ params }, { user }) {
        if (!accounts.user(params.id)) return notFound();
        const { token, expiresAt } = accounts.createReset(params.id, user.id);
        return json(200, { url: inviteUrl(settings, token), expiresAt });
      },
    },
    {
      method: "PATCH",
      path: "/admin/users/:id",
      access: "admin",
      async handle({ request, params }) {
        const body = await read(request);
        if (isResponse(body)) return body;
        const still = admit(session(request), true);
        if (isResponse(still)) return still;
        const { blocked: block, admin } = body.fields;
        if (
          (block !== undefined && typeof block !== "boolean") ||
          (admin !== undefined && typeof admin !== "boolean")
        )
          return invalidRequest("blocked and admin must be true or false.");
        if (params.id === still.user.id) return yourself();
        const result = accounts.update(params.id, { blocked: block, admin });
        if (result === "not-found") return notFound();
        return result === "last-admin" ? lastAdmin() : json(200, {});
      },
    },
    {
      method: "DELETE",
      path: "/admin/users/:id",
      access: "admin",
      async handle({ request, params }) {
        const body = await read(request);
        if (isResponse(body)) return body;
        const still = admit(session(request), true);
        if (isResponse(still)) return still;
        if (params.id === still.user.id) return yourself();
        const { projects, to } = body.fields;
        const transfer = projects === "transfer" && typeof to === "string";
        const noHeir = () =>
          invalidRequest(
            'Say {projects: "delete"}, or {projects: "transfer", to: <another user\'s id>}.'
          );
        if (!transfer && projects !== "delete") return noHeir();
        const result = accounts.remove(params.id, transfer ? to : undefined);
        if (result === "not-found") return notFound();
        if (result === "no-heir") return noHeir();
        return result === "last-admin" ? lastAdmin() : json(200, {});
      },
    },
  ];

  return {
    origin: settings.origin,
    limits: {
      projects: settings.maxUserProjects,
      bytes: settings.maxUserBytes,
    },
    routes,
    session,
    key,
    start() {
      accounts.claimOwnerless();
      const token = accounts.bootstrapInvite();
      return token === undefined ? undefined : inviteUrl(settings, token);
    },
    purge: () => accounts.purgeExpired(),
  };
}
