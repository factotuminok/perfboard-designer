// Who this browser is signed in to the editor's own server as, where that server has accounts
// (docs/server-storage.md). Kept in localStorage, so every tab sees a sign-in or sign-out at once,
// and an editor started with the server out of reach still knows it mustn't sync without one.
// Nothing here is stored for a server without accounts. Nothing here asks the server:
// server-account.ts does.

import {ServerAccountState} from "../../state/ServerAccountState";

// Set once the server has said it has accounts, until it says it hasn't.
export const ACCOUNTS_KEY = "server-accounts";
export const SESSION_KEY = "server-session";

export interface ServerSession {
  // The id is what everything is kept by. The username is only for showing.
  user: {id: string; username: string};
  // Different for every sign-in, so a sync can tell one from the next, of the same user too.
  since: string;
  // The session ended by itself (it ran out, or was ended elsewhere): nothing is sent until they
  // sign in again.
  ended?: true;
}

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function accountsSeen(): boolean {
  return read(ACCOUNTS_KEY) !== null;
}

// The sign-in this tab has been told is over, for when that couldn't be written down.
let over: string | undefined;

// Who signed in here last and hasn't signed out since.
export function readSession(): ServerSession | undefined {
  try {
    const session = JSON.parse(read(SESSION_KEY) ?? "null") as Partial<ServerSession> | null;
    if (typeof session?.user?.id !== "string" || typeof session.user.username !== "string" || typeof session.since !== "string") return undefined;
    const ended = session.ended || session.since === over;
    return {user: {id: session.user.id, username: session.user.username}, since: session.since, ...(ended ? {ended: true as const} : {})};
  } catch {
    return undefined;
  }
}

// The id of the account this browser's new projects belong to and its changes are sent as;
// undefined without accounts, signed out, or once the session has ended.
export function accountUser(): string | undefined {
  const session = readSession();
  return session && !session.ended ? session.user.id : undefined;
}

// Changes whenever anybody signs in or out, in any tab.
export function sessionStamp(): string {
  return `${read(ACCOUNTS_KEY)}\n${read(SESSION_KEY)}\n${over}`;
}

// What the record of a new project says of whose it is. Until the server has answered in this tab,
// who signed in last may not be who is here now: it only says who it may be, which the answer
// settles (server-account.ts).
export function newProjectOwner(): {user: string} | {maybe: string} | undefined {
  const user = accountUser();
  if (user === undefined) return undefined;
  return ServerAccountState.status === "unknown" ? {maybe: user} : {user};
}

function write(key: string, value: string | undefined) {
  try {
    if (value === undefined) localStorage.removeItem(key);
    else if (localStorage.getItem(key) !== value) localStorage.setItem(key, value);
  } catch (e) {
    console.error("Can't keep who's signed in in local storage.", e);
  }
}

// The server has accounts.
export function noteAccounts() {
  write(ACCOUNTS_KEY, "on");
}

// `user` is signed in. The same sign-in as before is left as it is.
export function startSession({id, username}: {id: string; username: string}) {
  noteAccounts();
  const now = readSession();
  const since = now && !now.ended && now.user.id === id ? now.since : Math.random().toString(36).slice(2);
  write(SESSION_KEY, JSON.stringify({user: {id, username}, since}));
}

// The server no longer knows the session this browser had. That holds here even when the browser
// won't write it.
export function endSession() {
  const now = readSession();
  if (!now || now.ended) return;
  over = now.since;
  write(SESSION_KEY, JSON.stringify({...now, ended: true}));
}

// They signed out.
export function clearSession() {
  write(SESSION_KEY, undefined);
}

// The server has no accounts.
export function forgetAccounts() {
  write(SESSION_KEY, undefined);
  write(ACCOUNTS_KEY, undefined);
}
