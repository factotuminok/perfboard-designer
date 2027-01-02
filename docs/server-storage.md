# Server storage

Optional. An editor built with a server address also saves each project to a server on your own network.
The browser stays the working copy, so the editor works the same without the server, and nothing is sent
unless the build says where the server is. The server can also have [accounts](#accounts); without them, which
is the default, everyone who reaches it shares one list of projects.

## Build setting

`PERFBOARD_SERVER_URL` is read when the editor is built or run (`vite.config.ts`, exposed as
`__PERFBOARD_SERVER_URL__`; `src/features/server/server-config.ts` works it out).

| Value | Result |
| --- | --- |
| unset, empty or `off` (the default) | No server, no sync, no server UI. |
| `/api` | The editor calls `/api` on its own host. The deploy image sets this; the ingress serves the server under `/api`. |
| `http://host:port` | The editor calls that address. The server sends no CORS headers, so this works only when something puts the editor and the server on one origin. |

A trailing slash is removed from the value.

## Running the server

The server is the zero-dependency Node service in `server/` (API and layout in `server/README.md`). It needs
Node 24.2 or later (`engines` in `server/package.json`). The images use `node:26-alpine`.

```bash
cd server && PORT=8081 node src/server.ts     # http://127.0.0.1:8081
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8081` | Port to listen on. |
| `HOST` | `127.0.0.1` | Address to bind. The Docker image sets `0.0.0.0`. |
| `DATA_DIR` | `./data` | Holds `projects.sqlite` (and its `-wal` and `-shm` files). |
| `BASE_PATH` | none | Only when a proxy keeps a path prefix on the way in. |
| `AUTH` | off | `on` for [accounts](#accounts). Its other settings (`PUBLIC_URL` and the rest) are in `server/README.md`. |

`SIGTERM` and `SIGINT` stop accepting requests, drain the ones in flight and close the database.

To run the editor against a local server in development, start the server and then:

```bash
PERFBOARD_SERVER_URL=/api npm run start
```

The dev server proxies `/api` to `PERFBOARD_SERVER_PROXY`, or `http://localhost:8081` when that is unset, and
strips `/api`. The proxy is set up only when the value is exactly `/api`.

The container image builds from the repository root:
`docker build -f server/Dockerfile -t perfboard-server .`. It runs as the non-root `node` user (uid 1000) with
its data in `/data`, so a volume there needs `fsGroup: 1000` on Kubernetes.

## Server API

Version 1, mounted at `/api` in the editor. Every error is `{"error", "message"}`. The full table, with the
request and response bodies, is in `server/README.md`. In short:

- `GET /projects` lists every project, with its revision and whether it is deleted.
- `GET /projects/:id` reads the head revision.
- `PUT /projects/:id` saves `{name, project, baseRevision}`. A `baseRevision` that is not the head answers
  `409 conflict` with the head's revision, so nothing is overwritten.
- `DELETE /projects/:id?baseRevision=n` deletes the project. It leaves a tombstone, which a later `PUT` with
  the tombstone's revision revives.
- `GET /projects/:id/revisions` and `GET /projects/:id/revisions/:n` list and read earlier versions. The server
  keeps a project's newest 20 revisions, its newest per hour for 48 hours and per day for 30 days, within byte
  caps (`server/README.md`, History), and keeps deleted projects' tombstones for 90 days.

A save whose stored text (the `JSON.stringify` of the project the editor sent) and name are the head's changes
nothing; the server compares a SHA-256 of the text. Ids match `^[A-Za-z0-9_-]{1,64}$`. Bodies are limited to
6 MiB (413 `payload-too-large`), and writes are handled one at a time.

## How a project syncs

`src/features/server/server-sync.ts` does the work; `server-reconcile.ts` decides each project's step with
`decide()`. Each project remembers the revision it was last in step with (`project-server:<id>`, with its
hash) and a deletion (`project-server-deleted:<id>`), in this browser's storage.

- A change is sent 2 seconds after it is made. The editor also refreshes every 60 seconds while the tab is
  visible, and again when the tab is shown and when the browser comes back online.
- When the server can't be reached, the editor waits 5 seconds, doubling up to 5 minutes. A Web Lock
  (`perfboard-server-sync`) lets one tab sync at a time.
- The server client gives up a request after 30 seconds.

How a project is reconciled:

| Here | Server | Result |
| --- | --- | --- |
| absent | live project | Imported. |
| absent | no project, or a deletion | Nothing. |
| present | no project | Sent, from revision 0. |
| present | live, with no record of being in step | Kept both (below). |
| present, same revision as the server | same | Sent only if changed here. |
| present | newer | Kept both if changed here, else pulled. |
| present | older | Sent over the server's revision. |
| present | deleted | Deleted here if unchanged here, else revived by sending over the deletion. |
| blank (see below) | any | Nothing. |

Kept both: the server's version is kept as a new project named `<name> (server copy)`, and this browser's
version is saved over the server's project. The chip next to the project name then reads "Kept both versions"
until it is dismissed.

A project open in this tab is not deleted here when the server deletes it: it goes once the user has moved on,
and an edit before then revives it on the server. When another tab saves the open project, this tab reloads it,
unless this tab has an edit not yet saved. If this browser's storage is full, only that project is refused here;
the others keep syncing. The note of a deletion is kept until the server has made it, no longer has the project,
or says it changed since; any other refusal leaves it to be sent again.

Blank projects are not synced. A project is blank when its name is still the default ("Untitled project",
optionally with a number after it) and it has an empty board, layouts, schematic, requirements, build,
programs and description (`isBlankProject()`). It is never sent, and its card says nothing about the server.

Status, as the chip next to the project name shows it:

| Chip | Meaning |
| --- | --- |
| Saved to server | In step with the server. |
| Saving... | Sending now. |
| Offline: saved here | The server can't be reached. The project is saved in this browser. |
| Server problem: saved here | The server answered with an error. The project is saved in this browser. |
| Kept both versions | See above. |

On the Projects dialog a project's card reads "saved to server" when the server has its latest version, and
"not on server yet" otherwise. Blank projects show neither.

## Accounts

With the server's `AUTH=on`, people sign in and each project on the server belongs to one of them
([users and sharing](users-and-sharing.md) says why; `server/README.md` has the API). The editor learns this
from `GET /me`.

> **Rule: a copy in the browser is only removed when the server has just confirmed it holds exactly that
> version for that person, or the user asked for that very project to be deleted.** What this browser recorded
> about the server is a memory, not proof.

**Whether there are accounts.** `{"auth": false}` says no, and everything above applies. So does a 404 with the
server's own `not-found` (a server from before accounts), but only to a browser that has never seen accounts.
Any other answer, another 404 included, is "couldn't be reached". **Nothing under `/projects` is asked until
`/me` has answered.** A browser remembers that the server had accounts (`server-accounts`) and who signed in
last (`server-session`), so started with the server out of reach it shows that person and sends nothing until
`/me` says they're still signed in.

**Whose a project is.** `project-server:<id>` and `project-server-deleted:<id>` carry the user's id. Projects
made while signed in (new, imported, duplicated, from a link) are that user's from the start, and so is a blank
project already there when they sign in. One made before `/me` has answered in that tab only records who it may
be (`maybe`: who signed in here last). It is theirs when `/me` names that same person, and otherwise nobody's;
typing a password or using an invite never settles it. A project removed under an open tab and saved again
keeps its owner, or stays nobody's.

A project with no record, or one from before accounts, is this browser's only. One the server lists as the
signed-in user's (the first admin is given the old projects) and that is unchanged on both sides since it was in
step is theirs without asking, and marked `unasked`, as the browser may be somebody else's. Such a project is only
theirs while they're here: once `/me`, a sign-in or an invite names anyone else or nobody (signing out and a
session running out included), it's nobody's again, to be asked about. One deleted from the account stays in the
browser, nobody's. For the rest, after
a sync the editor asks which to keep: once per user and project, so one that turns up later is asked about too.
The answer counts only for the person the question named. Each card offers **Keep in account** later. An old record keeps its revision and hash, so a project the server already has isn't
sent again as another. Keeping marks the record `adopted` until the server is seen to have the project: a
deletion made elsewhere doesn't remove it (it's revived), and it doesn't count as sent.

| Signed in here as U, a project that is | Synced | Its card says |
| --- | --- | --- |
| U's | As in [How a project syncs](#how-a-project-syncs), and only U's deletions are sent. | saved to server / not on server yet |
| nobody's | Never, and a server project of the same id is left alone. | in this browser only |
| another user's | Never. Deleting it removes this browser's copy only. | another account's |
| blank | Nothing, as above. | nothing |

Only an owner's deletion is noted for the server. Removing another's copy, or nobody's, is never a deletion
there, also if accounts are switched off later. Records keep their owner while accounts are off.

| Who is here | Requests under `/projects` | The chip | Projects in the browser |
| --- | --- | --- | --- |
| A guest | None | None. **Signed out: saved here** when a project here has been on the server | Stay; new ones are nobody's. |
| Signed in | With `X-Perfboard-User: <id>` | As above; **This browser only** on a project that isn't theirs | As in the table above. |
| `/me` not reachable | None | Offline: saved here (none for a guest) | Stay; new ones may be the last user's (above). |
| The session ended by itself | None | **Signed out: saved here**, which opens the sign-in dialog | Nothing is removed; new ones are nobody's, and `unasked` ones too. |
| Signed out | None | As for a guest | See below. |

- A pass notes who it is for when it starts, and gives up, writing and sending nothing more, once anybody signs
  in or out (in any tab). `401 signed-out`, `403 blocked`, `409 other-user` and `400 user-required` stop it at
  once and make the editor ask `/me` again.
- `403 id-taken` (the id is another account's): the browser's copy gets a new id, with everything kept beside
  it (`moveStoredProject()` in `project-store.ts`) but a Google account's record, and is sent under that. No
  deletion is noted.
- `413 project-limit` and `storage-full` refuse that project only; the chip's tooltip says why.
- Tabs hear of each other's sign-ins through `storage` events and ask `/me` again when shown. `project-notice`
  tells them of a project given a new id or taken out, which they may have open. A board with a change that
  isn't stored is not dropped: it stays, as its owner's.
- **Signing out** first stores the open board (if the browser can't, nothing happens and it says so) and sends
  what's unsent, then asks whether to take the account's projects out of this browser (the default). With the
  others' syncs held, it lists the account's projects on the server, fetches each one listed live at the
  recorded revision, and removes only those the server sends back with the very name and content stored here,
  and empty projects nothing was ever set in (the default board, no name). The rest stay and are named; if the
  list can't be had, all stay. An `unasked` project also stays unless ticked in the question (unticked to start
  with), and goes back to being nobody's. It stops if somebody else has signed in meanwhile. Taking projects out never deletes them on the server. It
  needs the server: the session cookie can't be removed without it.
- Leaving for Discord or GitHub needs the open board stored too.
- An `#invite=<token>` or `#auth=<result>` address is read and taken out before share links are.

## Earlier versions

File › Restore Earlier Version... appears only for a project the server has earlier revisions of. It syncs
first, then lists the revisions, newest first. Choosing one opens it as a new project named `<name> (<time>)`.
Nothing is overwritten. If the server no longer has the revision, the editor says "That version is gone". If the server can't be
reached, the dialog says that and the project stays safe in this browser.

## Saving from the MCP server

The MCP server's `save_to_server` tool (`mcp/src/tools/server-storage-tool.ts`) saves a board to this server,
where the editor's own sync (above) brings it into the user's project list. The tool is offered only when the
MCP server has `PERFBOARD_SERVER_URL` set: the stdio and HTTP entries, never the hosted Worker. Without it the
tool is not registered.

- **Name.** The `name` given (1 to 200 characters), else the held project's name, else, on an update, the
  server's current name, else `Untitled (from MCP)`.
- **Which project.** A save over a project the MCP server holds updates the id it was loaded from or saved under
  (`HeldProject.serverId`). An explicit `serverId` saves to that project instead, and `asNew: true` saves a new one.
  If the project was deleted on the server, or was never saved there, an explicit `serverId` fails with an error
  that says to call again without it, which saves the board as a new project. An implicit held id that is gone
  becomes a new project silently.
- **New ids.** `mcp-` and 12 lowercase letters or digits. One the server says is taken is tried once more.
- **The save rule.** A held project remembers the server revision it was loaded from or last saved as
  (`HeldProject.serverRevision`), and a save replaces that revision only. This holds with and without accounts.
  - Changed on the server since: nothing is saved, and the reply gives both revisions and the ways on: load the
    newer one and make the change again, save with `asNew: true`, or, when the user wants theirs replaced,
    `overwrite: true` (the replaced version stays in the history).
  - A `serverId` the project has no revision for (a whole file, another conversation, another project) needs
    `overwrite: true`.
  - If the server already has exactly this name and content, `saved` is `unchanged`, whatever the revision: so a
    save whose answer was lost can simply be made again.
  - A save that lands between the tool's read and its write is judged the same way.
  - Loading an earlier revision remembers the head of that moment, so saving it puts it back as the newest.
- **Limits.** A project may take at most 6 MiB (larger ones are refused, 413). Each request gives up after 20 seconds.
  An unreachable server is reported by its address. With accounts, the reply says which of the person's limits
  (number of projects, bytes) stopped a save.
- **Board errors** do not stop a save. The reply's `check` says how many the board has.
- **Earlier versions** are listed in File › Restore Earlier Version, subject to the retention rules in
  [Earlier versions](#earlier-versions).

### Reading back: list, load, history

Three more tools, offered under the same condition, only ever send `GET`s, so they cannot change the server:

- **`list_server_projects`** lists every project the server holds, most recently changed first: the user's own
  boards (`source: "editor"`) and agents' (`"agent"`, ids starting `mcp-`). `query` filters names (any case),
  deleted ones are left out unless `includeDeleted`, `limit` (default 50, at most 200) cuts the list and the
  reply says so (`total`, `shown`).
- **`load_from_server`** opens a project (or, with `revision`, an earlier version) as a held project under a new
  `projectId`, read as `read_share_link` reads a link, with `skipped` counting entries the reader dropped. The copy
  is bound to its `serverId` and head revision, so `save_to_server` with that `projectId` saves as the newest
  version of the same project, unless it changed on the server meanwhile (the save rule above; nothing is ever
  merged). Saving an earlier revision puts it back as newest and the versions in between stay in the history.
  A deleted project cannot be opened at its head (410), but its earlier revisions can; such a copy is not bound
  to the deleted id, so saving it makes a new project.
- **`server_project_history`** lists a project's revisions, newest first, with `current` marking the head.
  A deleted project's earlier versions are listed too (until its tombstone is purged, after 90 days), with no
  `current`. The retention rules are those in [Earlier versions](#earlier-versions).
- **Timing.** The editor picks up a server-only project on its next refresh (within a minute, or when the
  tab is next shown) and imports it as a project of its own. It is not opened.
- **A project changed in both places** follows the reconcile table above: the server's copy becomes
  `<name> (server copy)` when the browser's copy has changed too.
- **Without accounts there is no authentication.** As in [Security](#security), anyone who can reach the server,
  or an MCP server pointed at it, can save to it.

### With accounts: API keys

With `AUTH=on` the MCP server works as one person at a time, by an API key they make in the editor's account
dialog. A key is *read* or *read and write*; with a read key `save_to_server` isn't offered. The tools see and save
only that person's projects, and the account's limits apply.

| MCP server | Settings | The key |
| --- | --- | --- |
| stdio | `PERFBOARD_SERVER_URL` (the editor's address with `/api`) and `PERFBOARD_API_KEY` | from the setting |
| HTTP, each person's own key | `PERFBOARD_SERVER_URL`, no `MCP_API_KEY` | from each caller's request |

The key is sent to the storage server with each request and nowhere else, and redirects aren't followed. A deleted
key or a blocked account stops working at once. [`mcp/README.md`](../mcp/README.md) says how to set up both. The HTTP
server with `MCP_API_KEY` set (one shared key, no person) sends the storage server no key, so it only works with a
storage server without accounts. With each person's own key the HTTP server also limits what one person can make it
do (`mcp/README.md`, People's own keys).

## Security

Without `AUTH=on` there is no authentication: the server is meant for a private network, where anyone who can
reach it can read and change every project. With it, see [Accounts](#accounts) and `server/README.md`.

## Backups

Either stop the server and copy `DATA_DIR/projects.sqlite`, or take a consistent copy while it runs with
SQLite's own backup, for example `sqlite3 data/projects.sqlite ".backup backup.sqlite"`. The homelab's
`k3s-backup.sh` takes its copy with the SQLite backup API this way, not by copying files.

## Tests and CI

- `cd server && npm run typecheck && npm test` runs the server's tests: its own server on an ephemeral port
  with a temporary database.
- `tests/server-sync.test.mjs` and `tests/server-accounts.test.mjs` are among the editor's `npm test` files
  (`tests/*.test.mjs`).
- `.github/workflows/ci.yaml`, check job: the server's typecheck and tests run with the editor's checks.
- Image job: three images are built. `perfboard-designer-fork` (`deploy/Dockerfile`), `perfboard-designer-server`
  (`server/Dockerfile`) and `perfboard-designer-mcp` (`mcp/Dockerfile`, the MCP server's Node HTTP entry, `mcp/src/http.ts`),
  tagged `ghcr.io/factotuminok/<image>:sha-<commit>`. They are pushed on branch pushes only.
- Nothing in CI deploys: this is a public repository and holds no credential for the homelab. The homelab repo
  pins the tag of each image it runs (`newTag` in `apps/perfboard-designer/kustomization.yaml` and
  `apps/perfboard-mcp/kustomization.yaml`), through a pull request there, and Argo CD rolls it out when synced.

`deploy/Dockerfile` builds the editor with `PERFBOARD_SERVER_URL=/api`, with the project storage, Google sign-in
and builds off (`PERFBOARD_PROJECTS_URL=off PERFBOARD_GOOGLE_CLIENT_ID=off PERFBOARD_BUILDS_URL=off`).

## Files

- `server/src/server.ts`: listening, request bodies, logging (to stdout, never with bodies) and shutdown.
- `server/src/api.ts`: routing and the handlers.
- `server/src/store.ts`: the SQLite store (`node:sqlite`, migrations through `meta.user_version`, transactional writes).
- `src/features/server/`: the config, the client (`server-api.ts`), the reconciliation, the sync loop, the
  earlier-versions code, and for accounts their API (`server-account-api.ts`), who's signed in
  (`server-session.ts`, `server-account.ts`), whose each project is (`server-ownership.ts`) and signing out
  (`server-sign-out.ts`).
- `src/state/ServerSyncState.ts` and `ServerAccountState.ts`: what the UI reads.
- `src/ui/header/ServerSyncChip.tsx`, `ServerAccountButton.tsx`, `src/ui/dialogs/RestoreVersionDialog.tsx`,
  the account dialogs (`src/ui/dialogs/Server*.tsx`, `KeepProjectsDialog.tsx`), and the server mark on
  `src/ui/dialogs/ProjectCard.tsx`.
