import {useEffect, useRef, useState} from "react";
import {dismissInvite, redeemInvite} from "../../features/server/server-account";
import {checkInvite, InviteCheck} from "../../features/server/server-account-api";
import {ServerAccountState} from "../../state/ServerAccountState";
import {Modal} from "../components/Modal";
import {useEditor} from "../hooks/use-editor";
import {useRequest} from "../hooks/use-request";
import {ProviderButtons} from "./ServerSignInDialog";

// What an `#invite=` link opens: joining with a new account, or, for a reset link, setting a new
// password.
export function ServerInviteDialog({onClose}: {onClose: () => void}) {
  const token = useEditor(() => ServerAccountState.invite);
  const signedInAs = useEditor(() => ServerAccountState.user?.username);
  const [invite, setInvite] = useState<InviteCheck>();
  const [unusable, setUnusable] = useState("");

  useEffect(() => {
    if (token === undefined) return;
    let current = true;
    setInvite(undefined);
    setUnusable("");
    checkInvite(token).then(
      found => current && setInvite(found),
      (err: unknown) => current && setUnusable(err instanceof Error ? err.message : String(err)),
    );
    return () => {
      current = false;
    };
  }, [token]);

  const close = () => {
    dismissInvite();
    onClose();
  };
  const title = invite?.kind === "reset" ? "Set a new password" : "Join";

  return (
    <Modal title={title} className="account-card" onClose={close}>
      <div className="modal-body">
        {unusable ? <p className="share-note is-warning" role="alert">{unusable}</p>
          : !invite || token === undefined ? <p className="share-note" role="status">Checking the link...</p>
            : <InviteForm token={token} invite={invite} onDone={close}/>}
        {invite?.kind === "join" && signedInAs && (
          <p className="share-note">You're signed in as {signedInAs}. Joining makes a second account and signs you in to it.</p>
        )}
      </div>
    </Modal>
  );
}

function InviteForm({token, invite, onDone}: {token: string; invite: InviteCheck; onDone: () => void}) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const name = useRef<HTMLInputElement>(null);
  const {busy, problem, run} = useRequest();
  const join = invite.kind === "join";
  const chosen = () => username.trim().toLowerCase();

  const submit = async () => {
    if (await run(() => redeemInvite(token, password, join ? chosen() : undefined))) onDone();
  };

  return (
    <>
      <p className="share-note">
        {invite.kind === "join"
          ? `You've been invited${invite.admin ? " as an admin" : ""}. Choose a username, then a password or another way to sign in.`
          : `Choose a new password for ${invite.username}. It signs that account out everywhere else; its API keys keep working, and can be deleted under Your account.`}
      </p>
      <form className="server-form" onSubmit={e => {
        e.preventDefault();
        if (!busy) void submit();
      }}>
        {invite.kind === "join" ? (
          <label>Username
            <input ref={name} className="server-input" type="text" name="username" autoComplete="username" autoCapitalize="none"
              spellCheck={false} required minLength={3} maxLength={32} pattern="[A-Za-z0-9][A-Za-z0-9_\-]{2,31}"
              title="3 to 32 letters, digits, - or _, starting with a letter or digit"
              value={username} onChange={e => setUsername(e.target.value)}/>
          </label>
        ) : (
          // For the browser's password manager, which files the password under it.
          <input type="text" name="username" autoComplete="username" value={invite.username} readOnly hidden/>
        )}
        <label>{join ? "Password" : "New password"}
          <input className="server-input" type="password" name="new-password" autoComplete="new-password"
            required minLength={12} maxLength={200} value={password} onChange={e => setPassword(e.target.value)}/>
          <span className="share-note">12 characters or more.</span>
        </label>
        <button type="submit" className="btn-primary" disabled={busy}>{join ? "Join" : "Set password"}</button>
      </form>
      {join && <ProviderButtons run={run} busy={busy} body={() => {
        if (name.current?.reportValidity()) return {purpose: "join", invite: token, username: chosen()};
      }}/>}
      {problem && <p className="share-note is-warning" role="alert">{problem}</p>}
    </>
  );
}
