import {SERVER_SYNC} from "../../features/server/server-config";
import {accountsSeen, accountUser, readSession} from "../../features/server/server-session";
import {ServerAccountState} from "../../state/ServerAccountState";
import {useEditor} from "../hooks/use-editor";
import {Icon} from "../components/Icon";
import {openDialog} from "../dialogs/dialog-store";

// The header's account button, where the editor's own server has accounts: Sign in, or the
// signed-in person's initial.
export function ServerAccountButton() {
  const shown = useEditor(() => SERVER_SYNC && ServerAccountState.status !== "off" && (ServerAccountState.status !== "unknown" || accountsSeen()));
  const name = useEditor(() => accountUser() === undefined ? undefined : readSession()?.user.username);
  if (!shown) return null;

  if (name === undefined) {
    return (
      <button id="serverSignInBtn" className="btn btn-quiet server-account" aria-label="Sign in" title="Sign in to keep your projects on this server"
        onClick={() => openDialog({kind: "server-sign-in"})}>
        <Icon name="user"/><span className="btn-label">Sign in</span>
      </button>
    );
  }
  const title = `Signed in as ${name}`;
  return (
    <button id="serverAccountBtn" className="account-btn server-account" title={title} aria-label={`${title}. Your account`}
      onClick={() => openDialog({kind: "server-account"})}>
      <span className="account-initial" aria-hidden="true">{name.charAt(0).toUpperCase()}</span>
    </button>
  );
}
