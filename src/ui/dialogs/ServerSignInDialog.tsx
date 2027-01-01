import {useEffect, useState} from "react";
import {checkAccount, goToProvider, signInWithPassword} from "../../features/server/server-account";
import {OAuthStart, Provider, PROVIDER_NAMES} from "../../features/server/server-account-api";
import {readSession} from "../../features/server/server-session";
import {ServerAccountState} from "../../state/ServerAccountState";
import {ServerSyncState} from "../../state/ServerSyncState";
import {Modal} from "../components/Modal";
import {shallowEqual, useEditor} from "../hooks/use-editor";
import {useRequest} from "../hooks/use-request";

// Signing in to the editor's own server (src/features/server/). Accounts are by invite, and the
// editor works without one.
export function ServerSignInDialog({onClose}: {onClose: () => void}) {
  const status = useEditor(() => ServerAccountState.status);
  const unreachable = useEditor(() => ServerAccountState.unreachable);
  const ended = useEditor(() => !!readSession()?.ended);
  const unsaved = useEditor(() => ServerSyncState.status === "signed-out");
  const [username, setUsername] = useState(() => readSession()?.user.username ?? "");
  const [password, setPassword] = useState("");
  const {busy, problem, run} = useRequest();

  // Here, in another tab, or a server that turns out to have no accounts.
  useEffect(() => {
    if (status === "signed-in" || status === "off") onClose();
  }, [status, onClose]);

  return (
    <Modal title="Sign in" className="account-card" onClose={onClose}>
      <div className="modal-body">
        {(ended || unsaved) && (
          <p className="share-note is-warning">
            {ended ? "You've been signed out." : "This server now has accounts."} Your projects are saved in this browser; sign in to send their changes.
          </p>
        )}
        {unreachable && (
          <p className="share-note is-warning" role="status">
            The server can't be reached.{" "}
            <button type="button" className="share-text-btn" onClick={() => void checkAccount()}>Try again</button>
          </p>
        )}
        <form className="server-form" onSubmit={e => {
          e.preventDefault();
          if (!busy) void run(() => signInWithPassword(username.trim(), password));
        }}>
          <label>Username
            <input className="server-input" type="text" name="username" autoComplete="username" autoCapitalize="none" spellCheck={false}
              required value={username} onChange={e => setUsername(e.target.value)}/>
          </label>
          <label>Password
            <input className="server-input" type="password" name="password" autoComplete="current-password"
              required value={password} onChange={e => setPassword(e.target.value)}/>
          </label>
          <button type="submit" className="btn-primary" disabled={busy}>{busy ? "Signing in..." : "Sign in"}</button>
        </form>
        <ProviderButtons body={() => ({purpose: "sign-in"})} run={run} busy={busy}/>
        {problem && <p className="share-note is-warning" role="alert">{problem}</p>}
        <p className="share-note">Accounts are by invite. The editor works without one: close this to carry on.</p>
      </div>
    </Modal>
  );
}

// "Continue with Discord" and "Continue with GitHub", for those the server offers. `body` is what's
// asked of it; it returns undefined when the form isn't ready.
export function ProviderButtons({body, run, busy}: {
  body: () => OAuthStart | undefined;
  run: (work: () => Promise<unknown>) => Promise<boolean>;
  busy: boolean;
}) {
  const providers = useEditor(() => ServerAccountState.providers, shallowEqual);
  if (!providers.length) return null;
  const go = (provider: Provider) => {
    const wanted = body();
    if (wanted) void run(() => goToProvider(provider, wanted));
  };
  return (
    <div className="server-providers">
      {providers.map(provider => (
        <button key={provider} type="button" className="btn" disabled={busy} onClick={() => go(provider)}>
          Continue with {PROVIDER_NAMES[provider]}
        </button>
      ))}
    </div>
  );
}
