import {useEffect, useState} from "react";
import {ApiKey, createKey, deleteKey, KeyScope, listKeys} from "../../features/server/server-account-api";
import {askConfirm} from "../../features/ask-dialog";
import {SegmentedControl} from "../components/SegmentedControl";
import {useRequest} from "../hooks/use-request";
import {CopyRow} from "./ShareDialog";

// API keys, in the Account dialog of the editor's own server: a person's own, for an AI agent to
// reach their projects through the MCP server. A new key's secret is kept here only, in what's
// dropped with the dialog: never in the editor's state or the browser's storage.

const SCOPES: {value: KeyScope; label: string}[] = [{value: "write", label: "Read and write"}, {value: "read", label: "Read only"}];

const day = (time: number) => new Date(time).toLocaleDateString();

export function ServerKeys() {
  const [open, setOpen] = useState(false);
  return (
    <details className="account-more" onToggle={event => setOpen(event.currentTarget.open || open)}>
      <summary>API keys</summary>
      {open && <Keys/>}
    </details>
  );
}

function Keys() {
  const [list, setList] = useState<{keys: ApiKey[]; mcpUrl?: string}>();
  const [unread, setUnread] = useState("");
  const [name, setName] = useState("");
  const [scope, setScope] = useState<KeyScope>("write");
  // The new key's secret, which the server shows this once.
  const [made, setMade] = useState<{name: string; key: string}>();
  const {busy, problem, run} = useRequest();

  const load = async () => setList(await listKeys());
  useEffect(() => {
    listKeys().then(setList, (err: unknown) => setUnread(err instanceof Error ? err.message : String(err)));
  }, []);

  const make = async () => {
    if (!await run(async () => setMade(await createKey(name.trim(), scope)))) return;
    setName("");
    await run(load);
  };
  const remove = async (key: ApiKey) => {
    if (!await askConfirm(`Delete the key "${key.name}"?`, "Anything using it stops working at once.", "Delete", true)) return;
    await run(async () => {
      await deleteKey(key.id);
      await load();
    });
  };

  return (
    <div className="server-keys">
      <p className="share-note">A key lets an AI agent, through the MCP server, work with your projects in your name.</p>
      {!list ? <p className={unread ? "share-note is-warning" : "share-note"} role="status">{unread || "Loading..."}</p> : (
        <>
          {list.keys.length === 0 ? <p className="share-note">No keys yet.</p> : (
            <ul className="server-logins" aria-label="Your API keys">
              {list.keys.map(key => (
                <li key={key.id}>
                  <span>
                    <strong>{key.name}</strong>
                    <span>
                      {key.scope === "write" ? "Read and write" : "Read only"} · …{key.last4} · {key.lastUsedAt === null ? "never used" : `last used ${day(key.lastUsedAt)}`}
                    </span>
                  </span>
                  <button className="btn" disabled={busy} aria-label={`Delete key ${key.name}`} onClick={() => void remove(key)}>Delete</button>
                </li>
              ))}
            </ul>
          )}
          {made && (
            <div className="people-link">
              <CopyRow label={`New key ${made.name}`} value={made.key} selected/>
              <p className="share-note" role="status">Copy "{made.name}" now: it's shown only this once.</p>
            </div>
          )}
          <form className="server-form" onSubmit={e => {
            e.preventDefault();
            if (!busy) void make();
          }}>
            <label>New key's name
              <input className="server-input" type="text" autoComplete="off" required maxLength={60}
                placeholder="e.g. Claude on my laptop" value={name} onChange={e => setName(e.target.value)}/>
            </label>
            <SegmentedControl label="What the key may do" options={SCOPES} value={scope} onChange={setScope}/>
            <button type="submit" className="btn-primary" disabled={busy}>Make key</button>
          </form>
          {list.mcpUrl && (
            <div className="people-link">
              <CopyRow label="MCP server address" value={list.mcpUrl}/>
              <p className="share-note">The MCP server's address. Your client sends the key in the header <code>Authorization: Bearer your-key</code>.</p>
            </div>
          )}
        </>
      )}
      {problem && <p className="share-note is-warning" role="alert">{problem}</p>}
    </div>
  );
}
