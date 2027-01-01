# Server storage

Optional. An editor built with a server address also saves each project to a server on your own network.
The browser stays the working copy, so the editor works the same without the server, and nothing is sent
unless the build says where the server is.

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
the others keep syncing.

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
- **Which project.** A save over a project the MCP server holds updates the id it was saved under
  (`HeldProject.serverId`). An explicit `serverId` saves to that project instead. If that project was deleted on
  the server, or was never saved there, an explicit `serverId` fails with an error that says to call again without
  it, which saves the board as a new project. An implicit held id that is gone becomes a new project silently.
- **New ids.** `mcp-` and 12 lowercase letters or digits.
- **Revisions.** An update is sent over the revision the server has. If another save lands in between, the tool
  retries once, then asks the caller to call again. `saved` is `new`, `updated`, or `unchanged` (the server
  already had that revision).
- **Limits.** A project may take at most 6 MiB (larger ones are refused, 413). Each request gives up after 20 seconds.
  An unreachable server is reported by its address.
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
  is bound to its `serverId`, so `save_to_server` with that `projectId` saves as the newest version of the same
  project; saving an earlier revision puts it back as newest and the versions in between stay in the history.
  **A save goes over whatever head the server has** (it does not merge): what the user saved meanwhile stays
  in File › Restore Earlier Version, and the editor's own sync keeps both if they also changed the board locally.
  A deleted project cannot be opened at its head (410), but its earlier revisions can; such a copy is not bound
  to the deleted id, so saving it makes a new project.
- **`server_project_history`** lists a project's revisions, newest first, with `current` marking the head.
  A deleted project's earlier versions are listed too (until its tombstone is purged, after 90 days), with no
  `current`. The retention rules are those in [Earlier versions](#earlier-versions).
- **Timing.** The editor picks up a server-only project on its next refresh (within a minute, or when the
  tab is next shown) and imports it as a project of its own. It is not opened.
- **A project changed in both places** follows the reconcile table above: the server's copy becomes
  `<name> (server copy)` when the browser's copy has changed too.
- **No authentication.** As in [Security](#security), anyone who can reach this server can save to it through
  the MCP server.

## Security

There is no application authentication. The server is meant for a private network, where anyone who can reach
it can read and change every project. Authentication at the proxy is planned for later and is not built.

## Backups

Either stop the server and copy `DATA_DIR/projects.sqlite`, or take a consistent copy while it runs with
SQLite's own backup, for example `sqlite3 data/projects.sqlite ".backup backup.sqlite"`. The homelab's
`k3s-backup.sh` takes its copy with the SQLite backup API this way, not by copying files.

## Tests and CI

- `cd server && npm run typecheck && npm test` runs the server's tests: its own server on an ephemeral port
  with a temporary database.
- `tests/server-sync.test.mjs` is one of the editor's `npm test` files (`tests/*.test.mjs`).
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
- `src/features/server/`: the config, the client (`server-api.ts`), the reconciliation, the sync loop, and the
  earlier-versions code.
- `src/state/ServerSyncState.ts`: the sync status the UI reads.
- `src/ui/header/ServerSyncChip.tsx`, `src/ui/dialogs/RestoreVersionDialog.tsx`, and the server mark on
  `src/ui/dialogs/ProjectCard.tsx`.
