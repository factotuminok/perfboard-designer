import {useEffect, useState} from "react";
import {
  AdminInvite, AdminUser, cancelInvite, changePerson, createInvite, createReset, listPeople, OneTimeLink, PROVIDER_NAMES, removePerson,
} from "../../features/server/server-account-api";
import {askConfirm} from "../../features/ask-dialog";
import {ServerAccountState} from "../../state/ServerAccountState";
import {Modal} from "../components/Modal";
import {useEditor} from "../hooks/use-editor";
import {cx} from "../lib/class-names";
import {useRequest} from "../hooks/use-request";
import {CopyRow} from "./ShareDialog";

// The people of the editor's own server, for an admin: invites, reset links, blocking, and removing
// someone. The server refuses anyone else.

type People = {users: AdminUser[]; invites: AdminInvite[]};
// A link just made, which the server won't show again. `user`: whose password it resets; undefined
// for an invite.
type Made = OneTimeLink & {user?: string};

const day = (time: number) => new Date(time).toLocaleDateString();
const size = (bytes: number) => bytes < 1000 ? `${bytes} B` : bytes < 1_000_000 ? `${Math.round(bytes / 1000)} kB` : `${(bytes / 1_000_000).toFixed(1)} MB`;
const projects = (n: number) => `${n} project${n === 1 ? "" : "s"}`;

function waysIn(user: AdminUser): string {
  const ways = [...(user.hasPassword ? ["Password"] : []), ...user.logins.map(login => `${PROVIDER_NAMES[login.provider]} (${login.name})`)];
  return ways.join(", ") || "No way to sign in";
}

export function ServerPeopleDialog({onClose}: {onClose: () => void}) {
  const [people, setPeople] = useState<People>();
  const [made, setMade] = useState<Made>();
  const [asAdmin, setAsAdmin] = useState(false);
  const [removing, setRemoving] = useState<string>();
  const [unread, setUnread] = useState("");
  const {busy, problem, run} = useRequest();
  const me = ServerAccountState.user?.id;
  // Signed out, or no longer an admin: back to the account, which says so.
  const stillAdmin = useEditor(() => ServerAccountState.status === "unknown" || !!ServerAccountState.user?.admin);
  useEffect(() => {
    if (!stillAdmin) onClose();
  }, [stillAdmin, onClose]);

  const load = async () => setPeople(await listPeople());
  useEffect(() => {
    listPeople().then(setPeople, (err: unknown) => setUnread(err instanceof Error ? err.message : String(err)));
  }, []);
  // Every change is followed by the list as the server then has it.
  const change = (work: () => Promise<unknown>) => run(async () => {
    await work();
    await load();
  });

  const block = async (user: AdminUser) => {
    if (!user.blocked && !await askConfirm(`Block ${user.username}?`,
      "They're signed out at once and can't sign in. Their projects are kept, and you can unblock them here.", "Block", true)) return;
    void change(() => changePerson(user.id, {blocked: !user.blocked}));
  };
  const admin = async (user: AdminUser) => {
    const grant = !user.admin;
    if (!await askConfirm(grant ? `Make ${user.username} an admin?` : `Stop ${user.username} being an admin?`,
      grant ? "Admins can invite, block and remove people, and make reset links." : "Their account and projects stay.",
      grant ? "Make admin" : "Remove admin")) return;
    void change(() => changePerson(user.id, {admin: grant}));
  };

  return (
    <Modal title="People" className="people-card" onClose={onClose}>
      <div className="modal-body">
        {(problem || unread) && <p className="share-note is-warning" role="alert">{problem || unread}</p>}
        <section className="people-invite">
          <div className="account-actions">
            <button className="btn-primary" disabled={busy}
              onClick={() => void change(async () => setMade(await createInvite(asAdmin)))}>Invite someone</button>
            <label className="server-check">
              <input type="checkbox" checked={asAdmin} onChange={e => setAsAdmin(e.target.checked)}/>As an admin
            </label>
          </div>
          {made && made.user === undefined && <MadeLink link={made} what="Invite link"/>}
        </section>
        {!people ? <p className="share-note" role="status">{unread ? "" : "Loading..."}</p> : (
          <>
            <ul className="people-list" aria-label="Accounts">
              {people.users.map(user => (
                <li key={user.id} className={cx(user.blocked && "is-blocked")}>
                  <div className="people-who">
                    <strong>{user.username}</strong>
                    {user.id === me && <span className="people-tag">You</span>}
                    {user.admin && <span className="people-tag">Admin</span>}
                    {user.blocked && <span className="people-tag is-warning">Blocked</span>}
                  </div>
                  <p className="share-note">
                    {waysIn(user)} · {projects(user.projects)}, {size(user.bytes)} · {user.lastSeenAt === null ? "never seen" : `last seen ${day(user.lastSeenAt)}`}
                  </p>
                  {user.id !== me && (
                    <div className="account-actions">
                      <button className="btn" disabled={busy} aria-label={`Reset link for ${user.username}`}
                        onClick={() => void change(async () => setMade({...await createReset(user.id), user: user.id}))}>Reset link</button>
                      <button className="btn" disabled={busy} aria-label={`${user.blocked ? "Unblock" : "Block"} ${user.username}`}
                        onClick={() => void block(user)}>{user.blocked ? "Unblock" : "Block"}</button>
                      <button className="btn" disabled={busy} aria-label={`${user.admin ? "Remove admin from" : "Make admin"} ${user.username}`}
                        onClick={() => void admin(user)}>{user.admin ? "Remove admin" : "Make admin"}</button>
                      <button className="btn" disabled={busy} aria-expanded={removing === user.id} aria-label={`Remove ${user.username}`}
                        onClick={() => setRemoving(removing === user.id ? undefined : user.id)}>Remove...</button>
                    </div>
                  )}
                  {made?.user === user.id && <MadeLink link={made} what={`Reset link for ${user.username}`}/>}
                  {removing === user.id && (
                    <RemovePanel user={user} others={people.users.filter(other => other.id !== user.id)} me={me} busy={busy}
                      onCancel={() => setRemoving(undefined)}
                      onRemove={what => void change(() => removePerson(user.id, what)).then(done => done && setRemoving(undefined))}/>
                  )}
                </li>
              ))}
            </ul>
            {people.invites.length > 0 && (
              <section>
                <h3 className="share-label">Invites not used yet</h3>
                <ul className="server-logins">
                  {people.invites.map(invite => (
                    <li key={invite.id}>
                      <span>
                        <strong>{invite.admin ? "Admin invite" : "Invite"}</strong>
                        <span>{invite.createdBy === null ? "made by the server" : `by ${invite.createdBy}`}, {day(invite.createdAt)}, until {day(invite.expiresAt)}</span>
                      </span>
                      <button className="btn" disabled={busy} onClick={() => void change(() => cancelInvite(invite.id))}>Cancel invite</button>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </>
        )}
      </div>
      <div className="modal-footer">
        <button className="btn-primary" onClick={onClose}>Done</button>
      </div>
    </Modal>
  );
}

function MadeLink({link, what}: {link: Made; what: string}) {
  return (
    <div className="people-link">
      <CopyRow label={what} value={link.url} selected/>
      <p className="share-note">{what}. Copy it now: it's shown only this once. It works once, until {new Date(link.expiresAt).toLocaleString()}.</p>
    </div>
  );
}

// What's to become of their projects, asked before they're removed.
function RemovePanel({user, others, me, busy, onCancel, onRemove}: {
  user: AdminUser;
  others: AdminUser[];
  me?: string;
  busy: boolean;
  onCancel: () => void;
  onRemove: (projects: Parameters<typeof removePerson>[1]) => void;
}) {
  const [keep, setKeep] = useState(true);
  const [to, setTo] = useState(me ?? others[0]?.id ?? "");
  return (
    <div className="people-remove" role="group" aria-label={`Remove ${user.username}`}>
      <p>Remove {user.username}'s account for good? They have {projects(user.projects)}.</p>
      <label className="server-check">
        <input type="radio" name={`remove-${user.id}`} checked={keep} onChange={() => setKeep(true)}/>
        Give their projects to
        <select value={to} aria-label="Give their projects to" onChange={e => {
          setTo(e.target.value);
          setKeep(true);
        }}>
          {others.map(other => <option key={other.id} value={other.id}>{other.id === me ? `${other.username} (you)` : other.username}</option>)}
        </select>
      </label>
      <label className="server-check">
        <input type="radio" name={`remove-${user.id}`} checked={!keep} onChange={() => setKeep(false)}/>
        Delete their projects
      </label>
      <div className="account-actions">
        <button className="btn" onClick={onCancel}>Cancel</button>
        <button className="btn-danger" disabled={busy || (keep && !to)}
          onClick={() => onRemove(keep ? {projects: "transfer", to} : {projects: "delete"})}>
          {keep ? "Remove, and move their projects" : "Remove, and delete their projects"}
        </button>
      </div>
    </div>
  );
}
