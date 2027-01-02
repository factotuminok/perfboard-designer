import {ServerAccountState} from "../../state/ServerAccountState";
import {tellWhenFree} from "../ask-dialog";
import {notifyEditorChanged} from "../editor-events";
import {saveNow} from "../project/current-project";
import {
  fetchMe, Me, MeAnswer, OAuthStart, onAccountRefusal, passwordRequest, Provider, removeLoginRequest, signInRequest, startOAuth,
  redeemInviteRequest,
} from "./server-account-api";
import {claimBlankProjects, noteAsked, projectsToAsk, releaseUnasked, settleMaybes} from "./server-ownership";
import {ACCOUNTS_KEY, clearSession, endSession, forgetAccounts, noteAccounts, SESSION_KEY, sessionStamp, startSession} from "./server-session";

// The life of an account on the editor's own server: asking who is signed in, signing in, and what
// the address says after an invite or a trip to Discord or GitHub. The sync (server-sync.ts) hears
// of every change here; signing out, which sends what's unsent first, is server-sign-out.ts.

const listeners: (() => void)[] = [];

// Called after the server has said who is signed in, or somebody has signed in or out.
export function onAccountChange(listener: () => void) {
  listeners.push(listener);
}

function changed() {
  listeners.forEach(listener => listener());
  notifyEditorChanged();
}

function signedIn(user: Me) {
  if (ServerAccountState.user?.id !== user.id) ServerAccountState.askToKeep = false;
  startSession(user);
  ServerAccountState.status = "signed-in";
  ServerAccountState.user = user;
  claimBlankProjects(user.id);
  changed();
}

// Once a sync has seen what the account has: the projects here that are nobody's, and haven't been
// asked about, are.
export function askWhichToKeep() {
  const user = ServerAccountState.user?.id;
  if (!user || ServerAccountState.askToKeep || !projectsToAsk(user).length) return;
  ServerAccountState.askToKeep = true;
  notifyEditorChanged();
}

function signedOut() {
  ServerAccountState.status = "signed-out";
  ServerAccountState.user = undefined;
  ServerAccountState.askToKeep = false;
  changed();
}

function apply(answer: MeAnswer) {
  ServerAccountState.unreachable = false;
  if (!answer.auth) {
    forgetAccounts();
    settleMaybes(undefined);
    ServerAccountState.status = "off";
    ServerAccountState.user = undefined;
    ServerAccountState.providers = [];
    ServerAccountState.askToKeep = false;
    changed();
    return;
  }
  noteAccounts();
  ServerAccountState.providers = answer.providers;
  // Only this answer settles whose the projects made before it are.
  settleMaybes(answer.user?.id);
  releaseUnasked(answer.user?.id);
  if (answer.user) return signedIn(answer.user);
  endSession();
  signedOut();
}

let checking: Promise<boolean> | undefined;

// Asks the server who is signed in. Resolves with whether it answered; without an answer everything
// stays as it was.
export function checkAccount(): Promise<boolean> {
  checking ??= (async () => {
    // Somebody may sign in or out while the question is on its way: then the answer is about before,
    // so it's asked again.
    for (let tries = 0; tries < 3; tries++) {
      const before = sessionStamp();
      let answer: MeAnswer;
      try {
        answer = await fetchMe();
      } catch (err) {
        console.error("Couldn't ask the server who is signed in.", err);
        ServerAccountState.unreachable = true;
        notifyEditorChanged();
        return false;
      }
      if (sessionStamp() !== before) continue;
      apply(answer);
      return true;
    }
    return false;
  })().finally(() => {
    checking = undefined;
  });
  return checking;
}

// Signed in by what was just typed: projects made before anybody knew who was here aren't theirs
// for that.
function signedInHere(user: Me) {
  settleMaybes(undefined);
  releaseUnasked(user.id);
  signedIn(user);
}

export async function signInWithPassword(username: string, password: string) {
  signedInHere(await signInRequest(username, password));
}

// A new account with `username`, or, with a reset link, a new password.
export async function redeemInvite(token: string, password: string, username?: string) {
  signedInHere(await redeemInviteRequest(token, password, username));
}

// Off to Discord or GitHub; the server sends the browser back with `#auth=<result>`.
export async function goToProvider(provider: Provider, body: OAuthStart) {
  const {url} = await startOAuth(provider, body);
  // Leaving the page loses a board that isn't stored.
  if (!saveNow()) {
    throw new Error("This browser couldn't save the open project, so you're still here. Use Save Project to File to keep a copy, then try again.");
  }
  location.assign(url);
}

export async function changePassword(password: string, current?: string) {
  signedIn(await passwordRequest(password, current));
}

export async function removeLogin(provider: Provider) {
  signedIn(await removeLoginRequest(provider));
}

// After the server has ended the session (server-sign-out.ts).
export function leaveAccount() {
  releaseUnasked(undefined);
  clearSession();
  signedOut();
}

export function dismissInvite() {
  ServerAccountState.invite = undefined;
  notifyEditorChanged();
}

// The question of which projects to keep was answered, or put aside: `ids` were asked of `user`.
export function answeredKeep(user = ServerAccountState.user?.id, ids = user === undefined ? [] : projectsToAsk(user).map(project => project.id)) {
  if (user !== undefined) noteAsked(user, ids);
  ServerAccountState.askToKeep = false;
  notifyEditorChanged();
}

const RESULTS: Record<string, [title: string, message: string]> = {
  "signed-in": ["Signed in", "Your account's projects come into this browser in a moment."],
  joined: ["Welcome", "Your account is made and you're signed in."],
  linked: ["Added", "You can sign in that way from now on."],
  "no-account": ["No account", "Nobody here signs in with that login. Accounts are by invite. If you have one, sign in your usual way and add this one under Your account."],
  blocked: ["Blocked", "This account has been blocked. Ask whoever runs this server."],
  "invite-invalid": ["That invite can't be used", "It has been used, has run out or was cancelled. Ask for a new one."],
  "username-taken": ["That username is taken", "Open your invite link again and choose another."],
  "login-taken": ["Already in use", "That login belongs to another account here."],
  cancelled: ["Cancelled", "Nothing was changed."],
  failed: ["That didn't work", "The sign-in didn't go through. Try again."],
};

// Reads `#invite=` or `#auth=` from the address and takes it out, so that a reload doesn't use it
// again and the token isn't left where it can be copied.
export function takeAccountLink() {
  const match = /^#(invite|auth)=(.*)$/.exec(location.hash);
  if (!match) return;
  history.replaceState(null, "", location.pathname + location.search);
  const [, kind, value] = match;
  if (kind === "invite") {
    ServerAccountState.invite = value;
    notifyEditorChanged();
    return;
  }
  tellWhenFree(...RESULTS[value] ?? RESULTS.failed);
}

// A dialog's request refused for who is asking: what the editor shows is out of date.
onAccountRefusal(() => void checkAccount());

// From startServerSync(), before share links are read.
export function startServerAccount() {
  takeAccountLink();
  window.addEventListener("hashchange", takeAccountLink);
  // Another tab signed in or out. Who that leaves signed in here is the server's to say.
  window.addEventListener("storage", event => {
    if (event.key !== SESSION_KEY && event.key !== ACCOUNTS_KEY) return;
    changed();
    void checkAccount();
  });
}
