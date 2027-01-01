# Perfboard Designer server

Self-hosted project storage for the editor: a small HTTP API over one SQLite
file. The editor saves every project to it automatically, each save keeps the
earlier revisions, and any browser lists the server's projects. It is optional:
with the server unreachable the editor carries on from the browser's own
storage.

No dependencies to run (Node 24.2 or later: it runs the TypeScript directly and
has SQLite built in). `typescript` and `@types/node` are only there for
`npm run typecheck`.

## Run it

```bash
cd server
node src/server.ts        # http://127.0.0.1:8081, data in ./data/projects.sqlite
```

| Variable    | Default   | Meaning                                                                                    |
| ----------- | --------- | ------------------------------------------------------------------------------------------ |
| `PORT`      | `8081`    | Port to listen on.                                                                         |
| `HOST`      | 127.0.0.1 | Address to listen on (the Docker image sets `0.0.0.0`).                                    |
| `DATA_DIR`  | `./data`  | Directory for `projects.sqlite` (and its `-wal`/`-shm` files); created if missing.         |
| `BASE_PATH` | none      | Only if a proxy passes the path on with a prefix (such as `/api`) instead of stripping it. |

Docker, built from the repository root (the image holds `server/src` only):

```bash
docker build -f server/Dockerfile -t perfboard-server .
docker run -p 8081:8081 -v perfboard-data:/data perfboard-server
```

It runs as the non-root `node` user, so the volume (a PVC in Kubernetes) must be
writable by it (uid 1000; `fsGroup: 1000` on a pod).

`SIGTERM` (and `SIGINT`) stops taking connections, lets the requests being
answered finish, and closes the database. One line per request goes to stdout
(time, method, path without its query, status, duration); bodies are never
logged.

## Security

**There is no authentication.** Anyone who can reach the server can list, read,
write and delete every project. Keep it on the LAN, and put authentication (for
example Traefik basic auth) in front of it before exposing it any further.

It sends no CORS headers, so it is meant to be used from the editor's own origin
(the editor and the API under one host, the API at a path such as `/api`).
Writes need `Content-Type: application/json`, so a cross-site form can't write.
Every answer carries `X-Content-Type-Options: nosniff` and
`Cache-Control: no-store`.

## Backup

Everything is in `projects.sqlite`. Copy it with the server stopped, or take a
consistent copy while it runs with SQLite's own backup:

```bash
sqlite3 data/projects.sqlite ".backup 'projects-backup.sqlite'"
```

Copying the file alone while the server runs can miss what is still in the
`-wal` file.

## API, version 1

All bodies are JSON (UTF-8). The paths are relative to wherever the server is
mounted (the editor's `SERVER_URL`, for example `/api`). Errors are
`{"error": <code>, "message": <text>}`, with more fields where stated.

| Request                               | Answer                                                                                                                                                                    |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /healthz`                        | 200, text `ok`.                                                                                                                                                           |
| `GET /projects`                       | 200 `{projects: [{id, name, revision, updatedAt, deleted, size}]}`, most recently changed first. Tombstones (`deleted: true`, `size` 0) are listed for 90 days.           |
| `GET /projects/:id`                   | 200 `{id, name, revision, updatedAt, project}`; 404 `not-found`; 410 `deleted` with `revision`, `updatedAt`.                                                              |
| `PUT /projects/:id`                   | Body `{name, project, baseRevision}`. 200 `{id, revision, updatedAt}`; 409 `conflict`; 404 `not-found` for a `baseRevision` above 0 on an id the server has never stored. |
| `DELETE /projects/:id?baseRevision=n` | 200 `{revision, updatedAt}`; 409 `conflict`; 404 `not-found`.                                                                                                             |
| `GET /projects/:id/revisions`         | 200 `{revisions: [{revision, name, updatedAt, size}]}`, newest first, at most what the retention policy keeps (History below).                                            |
| `GET /projects/:id/revisions/:n`      | 200 `{id, name, revision, updatedAt, project}`; 404 `not-found`.                                                                                                          |

- **Ids** match `^[A-Za-z0-9_-]{1,64}$` (400 `invalid-id`). `name` is a string of
  1 to 200 characters once trimmed (400 `invalid-name`). `project` is a JSON object
  with an object `board` (400 `invalid-project`); nothing else about it is checked,
  and it is stored and returned as given (key order may differ). `baseRevision`
  is a whole number, 0 or more (400 `invalid-base-revision`). A body that isn't
  UTF-8 JSON is 400 `invalid-json`, one that isn't an object 400 `invalid-request`.
- **Revisions** start at 1. `updatedAt` is the server's clock, in ms since the
  epoch, and `size` the project's JSON in bytes.
- **Saving** needs `baseRevision` to be the head's revision (0 to create). The new
  revision is the head's plus one. Two saves from one revision: one wins, the other
  gets 409 `{error: "conflict", message, revision, updatedAt, name}`, the head as
  it now stands, which the client then `GET`s. The project is stored as
  `JSON.stringify` of what was sent (so a body's spacing doesn't matter, its key
  order does), and a save with the same stored text (compared by SHA-256) and the
  same name as the head changes nothing and answers with the head's revision.
  Writes are handled one at a time, each body read only once the one before is
  saved, to keep the server's memory small.
- **Deleting** leaves a tombstone one revision on (so a browser still holding the
  old revision can't save over it): listed as `deleted` for 90 days (purged at
  startup and daily), `GET` answers 410, its revisions can still be read, and a
  `PUT` with the tombstone's revision as `baseRevision` revives it. Deleting again
  at the tombstone's revision answers 200 as it is. The tombstone's revision has
  no revision entry of its own, so revision numbers skip it.
- **History** is thinned on every save, in the save's own transaction. A project
  keeps its head (its newest revision, and a deleted project's last one) always,
  plus the newest 20 revisions, plus the newest revision of each clock hour (UTC)
  for the last 48 hours, plus the newest of each day (UTC) for the last 30 days,
  so `GET /projects/:id/revisions` may list more than 50 (at most 20 + 48 + 30).
  Byte caps come on top, and drop the oldest non-head revisions first, never a
  head: 32 MiB of non-head revisions per project, 512 MiB in the whole database
  (oldest first across projects). The 6 MiB body limit means a head is never
  bigger than that. The database is created with `auto_vacuum = INCREMENTAL` and
  the pages pruning and purging free are given back after each (`PRAGMA incremental_vacuum`); a file an earlier server made without it keeps working as
  it was, its file just doesn't shrink (a one-off `VACUUM` with the server
  stopped turns it on).
- **Limits and media type**: the body is at most 6 MiB (`MAX_BODY_BYTES` in
  `src/api.ts`; 413 `payload-too-large`, answered without reading it all). Reading
  one and parsing it takes many times its size in memory (a 5 MiB body of many
  small objects took about 80 MiB over the idle server), which is why the limit is
  low and the writes go one at a time. A write without `Content-Type: application/json` is 415 `unsupported-media-type`.
- **Unknown paths** are 404 `not-found`; a known path with another method is 405
  `method-not-allowed` with an `Allow` header.

## Tests

```bash
cd server
npm install
npm run typecheck
npm test
```

The tests run the real server on an ephemeral port over a temporary SQLite file.

## Layout

- `src/server.ts`: listening, request bodies, logging, shutdown.
- `src/api.ts`: routing and handlers, a request in and a response out (no socket).
- `src/store.ts`: SQLite (`node:sqlite`), migrations (`meta.user_version`) and every write in a transaction.
