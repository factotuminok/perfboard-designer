import {useEffect, useState} from "react";
import {changePassword, goToProvider, removeLogin} from "../../features/server/server-account";
import {Me, Provider, PROVIDER_NAMES} from "../../features/server/server-account-api";
import {readSession} from "../../features/server/server-session";
import {signOutOfServer} from "../../features/server/server-sign-out";
import {ServerAccountState} from "../../state/ServerAccountState";
import {Modal} from "../components/Modal";
import {shallowEqual, useEditor} from "../hooks/use-editor";
import {useRequest} from "../hooks/use-request";
import {openDialog} from "./dialog-store";
import {ServerKeys} from "./ServerKeys";

// The account signed in to the editor's own server: its ways to sign in, its API keys, signing out,
// and for an admin, the people.
export function ServerAccountDialog({onClose}: {onClose: () => void}) {
  const status = useEditor(() => ServerAccountState.status);
  const user = useEditor(() => ServerAccountState.user);
  const providers = useEditor(() => ServerAccountState.providers, shallowEqual);
  const [editingPassword, setEditingPassword] = useState(false);
  const [saved, setSaved] = useState(false);
  const {busy, problem, run} = useRequest();

  // A session that ended by itself, found while this was open, is said by the sign-in dialog.
  useEffect(() => {
    if (status !== "signed-out" && status !== "off") return;
    if (status === "signed-out" && readSession()?.ended) openDialog({kind: "server-sign-in"});
    else onClose();
  }, [status, onClose]);

  const signOut = async (everywhere: boolean) => {
    // Closed by the effect above once signed out, so that a question asked on the way has the
    // dialog behind it, and the board isn't changed meanwhile.
    await run(() => signOutOfServer(everywhere));
  };

  if (!user) {
    return (
      <Modal title="Your account" className="account-card" onClose={onClose}>
        <div className="modal-body">
          <p className="share-note" role="status">
            You're signed in as {readSession()?.user.username}. The server can't be reached, so the account can't be shown or signed out of now.
          </p>
        </div>
      </Modal>
    );
  }

  const ways = (user.hasPassword ? 1 : 0) + user.logins.length;
  const shown = (["discord", "github"] as Provider[]).filter(provider => providers.includes(provider) || user.logins.some(login => login.provider === provider));

  return (
    <Modal title="Your account" className="account-card" onClose={onClose}>
      <div className="modal-body">
        <div className="account-who">
          <span className="account-initial is-large" aria-hidden="true">{user.username.charAt(0).toUpperCase()}</span>
          <div>
            <strong>{user.username}</strong>
            {user.admin && <span className="account-email">Admin</span>}
          </div>
        </div>
        <h3 className="share-label">Ways to sign in</h3>
        <ul className="server-logins">
          <li>
            <span><strong>Password</strong><span>{user.hasPassword ? "Set" : "Not set"}</span></span>
            <button className="btn" aria-expanded={editingPassword} onClick={() => {
              setSaved(false);
              setEditingPassword(!editingPassword);
            }}>{user.hasPassword ? "Change password" : "Set a password"}</button>
          </li>
          {shown.map(provider => {
            const login = user.logins.find(login => login.provider === provider);
            const name = PROVIDER_NAMES[provider];
            return (
              <li key={provider}>
                <span><strong>{name}</strong><span>{login ? login.name : "Not added"}</span></span>
                {login ? (
                  <button className="btn" disabled={busy || ways <= 1} aria-label={`Remove ${name}`}
                    title={ways <= 1 ? "It's the only way to sign in. Set a password first." : undefined}
                    onClick={() => void run(() => removeLogin(provider))}>Remove</button>
                ) : (
                  <button className="btn" disabled={busy} aria-label={`Add ${name}`}
                    onClick={() => void run(() => goToProvider(provider, {purpose: "link"}))}>Add</button>
                )}
              </li>
            );
          })}
        </ul>
        {editingPassword && <PasswordForm user={user} onSaved={() => {
          setEditingPassword(false);
          setSaved(true);
        }}/>}
        {saved && <p className="share-note" role="status">Password saved. Other browsers are signed out. API keys keep working: delete them under API keys.</p>}
        {problem && <p className="share-note is-warning" role="alert">{problem}</p>}
        {user.admin && (
          <div className="account-actions">
            <button className="btn" onClick={() => openDialog({kind: "server-people"})}>People...</button>
          </div>
        )}
        <ServerKeys/>
        <details className="account-more">
          <summary>More</summary>
          <div className="account-actions">
            <button className="btn" disabled={busy} title="Signs this account out in every browser it's signed in on"
              onClick={() => void signOut(true)}>Sign out everywhere</button>
          </div>
          <p className="share-note">Signing out everywhere leaves API keys working. Delete them under API keys.</p>
        </details>
      </div>
      <div className="modal-footer">
        <button className="btn" onClick={onClose}>Close</button>
        <button className="btn-primary" disabled={busy} onClick={() => void signOut(false)}>Sign out</button>
      </div>
    </Modal>
  );
}

function PasswordForm({user, onSaved}: {user: Me; onSaved: () => void}) {
  const [current, setCurrent] = useState("");
  const [password, setPassword] = useState("");
  const {busy, problem, run} = useRequest();

  const save = async () => {
    if (await run(() => changePassword(password, user.hasPassword ? current : undefined))) onSaved();
  };

  return (
    <form className="server-form" onSubmit={e => {
      e.preventDefault();
      if (!busy) void save();
    }}>
      <input type="text" name="username" autoComplete="username" value={user.username} readOnly hidden/>
      {user.hasPassword && (
        <label>Current password
          <input className="server-input" type="password" name="password" autoComplete="current-password"
            required value={current} onChange={e => setCurrent(e.target.value)}/>
        </label>
      )}
      <label>New password
        <input className="server-input" type="password" name="new-password" autoComplete="new-password"
          required minLength={12} maxLength={200} value={password} onChange={e => setPassword(e.target.value)}/>
        <span className="share-note">12 characters or more.</span>
      </label>
      <button type="submit" className="btn-primary" disabled={busy}>Save password</button>
      {problem && <p className="share-note is-warning" role="alert">{problem}</p>}
    </form>
  );
}
