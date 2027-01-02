import {failure, isAccountRefusal, Reply, request, ServerError} from "./server-api";
import {SERVER_URL} from "./server-config";
import {accountsSeen} from "./server-session";

// The accounts half of the self-hosted server's API (server/README.md): who is signed in, signing in
// and out, invites and, for an admin, the people. The session is an HttpOnly cookie the browser
// sends by itself. A refusal is a ServerError whose message is fit to show.

export type Provider = "discord" | "github";

export const PROVIDER_NAMES: Record<Provider, string> = {discord: "Discord", github: "GitHub"};

export interface Me {
  // Stable, and never reused: what this browser keeps its records by, never the username.
  id: string;
  username: string;
  admin: boolean;
  hasPassword: boolean;
  logins: {provider: Provider; name: string}[];
}

export type MeAnswer = {auth: false} | {auth: true; providers: Provider[]; user: Me | null};

export type InviteCheck = {kind: "join"; admin: boolean; expiresAt: number} | {kind: "reset"; username: string; expiresAt: number};

export interface AdminUser {
  id: string;
  username: string;
  admin: boolean;
  blocked: boolean;
  hasPassword: boolean;
  logins: Me["logins"];
  createdAt: number;
  // null: never signed in since.
  lastSeenAt: number | null;
  projects: number;
  bytes: number;
}

export interface AdminInvite {
  id: string;
  admin: boolean;
  // The username of whoever made it; null for the one the server made itself.
  createdBy: string | null;
  createdAt: number;
  expiresAt: number;
}

// An invite or a reset link: the server shows its address once.
export interface OneTimeLink {
  url: string;
  expiresAt: number;
}

export type KeyScope = "read" | "write";

// An API key as listed. Its secret is only in the answer that makes it.
export interface ApiKey {
  id: string;
  name: string;
  scope: KeyScope;
  last4: string;
  createdAt: number;
  // null: never used.
  lastUsedAt: number | null;
}

export type OAuthStart = {purpose: "sign-in"} | {purpose: "join"; invite: string; username: string} | {purpose: "link"};

const isProvider = (value: unknown): value is Provider => value === "discord" || value === "github";

function send(method: string, path: string, body?: unknown): Promise<Reply> {
  if (SERVER_URL === undefined) return Promise.reject(new ServerError("This editor has no server.", 0));
  return request(SERVER_URL, method, path, body === undefined ? undefined : JSON.stringify(body));
}

let refused: () => void = () => undefined;

// `listener` is told when a request is refused for who is asking: their session ended, they were
// blocked, or they're no longer an admin. server-account.ts then asks who is signed in now.
export function onAccountRefusal(listener: () => void) {
  refused = listener;
}

async function ask<T>(method: string, path: string, body?: unknown): Promise<T> {
  const reply = await send(method, path, body);
  if (reply.status === 200) return reply.body as T;
  const error = failure(reply);
  if (isAccountRefusal(error) || error.code === "not-admin") refused();
  throw error;
}

function isMe(value: unknown): value is Me {
  const user = value as Partial<Me> | null;
  return typeof user?.id === "string" && typeof user.username === "string" && Array.isArray(user.logins);
}

async function user(method: string, path: string, body?: unknown): Promise<Me> {
  const answer = await ask<{user?: unknown}>(method, path, body);
  if (!isMe(answer.user)) throw new ServerError("The server's answer wasn't an account.", 502);
  return answer.user;
}

// A server without accounts says so, and one from before there were any doesn't know the question:
// it answers with its own "not-found". Any other 404 (a proxy's, a missing route) says nothing, and
// neither does that one to a browser which has seen accounts: they're only off when a server says so.
export async function fetchMe(): Promise<MeAnswer> {
  const reply = await send("GET", "/me");
  if (reply.status === 200 && reply.body.auth === false) return {auth: false};
  if (reply.status === 404 && reply.body.error === "not-found" && !accountsSeen()) return {auth: false};
  const {auth, providers, user: me} = reply.body;
  if (reply.status !== 200 || auth !== true || !(me === null || isMe(me))) throw failure(reply);
  return {auth: true, providers: Array.isArray(providers) ? providers.filter(isProvider) : [], user: me};
}

export const signInRequest = (username: string, password: string) => user("POST", "/sign-in", {username, password});
export const signOutRequest = (everywhere: boolean) => ask<object>("POST", "/sign-out", everywhere ? {everywhere: true} : {});
export const checkInvite = (token: string) => ask<InviteCheck>("POST", "/invites/check", {token});
// A new account needs a username; a reset link takes only the password.
export const redeemInviteRequest = (token: string, password: string, username?: string) => user("POST", "/invites/use", {token, username, password});
export const startOAuth = (provider: Provider, body: OAuthStart) => ask<{url: string}>("POST", `/oauth/${provider}/start`, body);
export const passwordRequest = (password: string, current?: string) => user("PUT", "/me/password", {current, password});
export const removeLoginRequest = (provider: Provider) => user("DELETE", `/me/logins/${provider}`);

// `mcpUrl`: the MCP server's public address, where the server was told it.
export const listKeys = () => ask<{keys: ApiKey[]; mcpUrl?: string}>("GET", "/me/keys");
export const createKey = (name: string, scope: KeyScope) => ask<ApiKey & {key: string}>("POST", "/me/keys", {name, scope});
export const deleteKey = (id: string) => ask<object>("DELETE", `/me/keys/${encodeURIComponent(id)}`);

const userPath = (id: string) => `/admin/users/${encodeURIComponent(id)}`;

export const listPeople = () => ask<{users: AdminUser[]; invites: AdminInvite[]}>("GET", "/admin/users");
export const createInvite = (admin: boolean) => ask<OneTimeLink & {id: string}>("POST", "/admin/invites", {admin});
export const cancelInvite = (id: string) => ask<object>("DELETE", `/admin/invites/${encodeURIComponent(id)}`);
export const createReset = (id: string) => ask<OneTimeLink>("POST", `${userPath(id)}/reset`, {});
export const changePerson = (id: string, change: {blocked?: boolean; admin?: boolean}) => ask<object>("PATCH", userPath(id), change);
export const removePerson = (id: string, projects: {projects: "delete"} | {projects: "transfer"; to: string}) => ask<object>("DELETE", userPath(id), projects);
