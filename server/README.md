# Perfboard Designer server

Self-hosted project storage for the editor: a small HTTP API over one SQLite
file. The editor saves every project to it automatically, each save keeps the
earlier revisions, and any browser lists the server's projects. It is optional:
with the server unreachable the editor carries on from the browser's own
storage.

By default everyone who can reach it shares one list of projects. With
`AUTH=on` people sign in, and each has their own (Accounts below).

No dependencies to run (Node 24.7 or later: it runs the TypeScript directly and
has SQLite and Argon2id built in). `typescript` and `@types/node` are only there for
`npm run typecheck`.

## Run it

```bash
cd server
node src/server.ts        # http://127.0.0.1:8081, data in ./data/projects.sqlite
```

| Variable                                     | Default     | Meaning                                                                                                |
| -------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------ |
| `PORT`                                       | `8081`      | Port to listen on.                                                                                     |
| `HOST`                                       | `127.0.0.1` | Address to listen on (the Docker image sets `0.0.0.0`).                                                |
| `DATA_DIR`                                   | `./data`    | Directory for `projects.sqlite` (and its `-wal`/`-shm` files); created if missing.                     |
| `BASE_PATH`                                  | none        | Only if a proxy passes the path on with a prefix (such as `/api`) instead of stripping it.             |
| `AUTH`                                       | off         | `on` for accounts, `off` (or unset) for none. Anything else stops the start, so a typo never opens it. |
| `PUBLIC_URL`                                 | none        | Needed with `AUTH=on`: the editor's address. https, or http for `localhost` or `127.0.0.1` only.       |
| `API_PATH`                                   | `/api`      | The API's public path at that address; only used for the address Discord and GitHub send people to.    |
| `MCP_URL`                                    | none        | The MCP server's public address, to show people beside their keys. https, or http for localhost.       |
| `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET` | none        | Sign-in with Discord. Both or neither.                                                                 |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`   | none        | Sign-in with GitHub. Both or neither.                                                                  |
| `TRUST_PROXY`                                | `0`         | How many proxies are in front, each adding to `X-Forwarded-For`. **Behind a proxy it must be set.**    |
| `MAX_USER_PROJECTS`                          | `200`       | Most projects one person keeps (deleted ones don't count).                                             |
| `MAX_USER_BYTES`                             | `104857600` | Most bytes of one person's current versions together (100 MiB; earlier versions don't count).          |

With a setting it can't use (an `AUTH` that is neither `on` nor `off`, no
`PUBLIC_URL`, a `PUBLIC_URL` or `MCP_URL` that isn't a safe address, half of a
Discord or GitHub pair, a number that isn't one) the server says which and
doesn't start.

> **Behind a proxy, set `TRUST_PROXY`** (1 for a single Traefik, Caddy or nginx).
> At 0 every request counts as coming from the proxy's one address: all your
> users share the limits per address, and one stranger can use up everybody's
> sign-in attempts. With accounts on, the server warns once in its log when it
> sees `X-Forwarded-For` and `TRUST_PROXY` is 0. Set higher than the number of
> proxies, a sender can make up their own address.

Docker, built from the repository root (the image holds `server/src` only):

```bash
docker build -f server/Dockerfile -t perfboard-server .
docker run -p 8081:8081 -v perfboard-data:/data perfboard-server
```

With accounts, add `-e AUTH=on -e PUBLIC_URL=https://boards.example.com -e TRUST_PROXY=1` and the providers' pairs. Keep the secrets out of the command line
and any file in a repository (an env file outside it, or the platform's secrets).

It runs as the non-root `node` user, so the volume (a PVC in Kubernetes) must be
writable by it (uid 1000; `fsGroup: 1000` on a pod).

`SIGTERM` (and `SIGINT`) stops taking connections, lets the requests being
answered finish, and closes the database. One line per request goes to stdout
(time, method, path without its query, status, duration); bodies, cookies and
secrets are never logged. The one exception is the link for the first admin
(below).

## Accounts

With `AUTH=on` only invited people get an account, and each sees their own
projects only.

1. **The first admin.** While there is no admin, every start prints a link to
   the log, `PUBLIC_URL/app/#invite=…`, that makes one. It works once and for
   7 days, and the next start replaces it. Open it in the editor. Projects that
   were on the server before go to this account.
2. **Everybody else.** An admin makes an invite in the editor: a link that works
   once and for 7 days. Whoever opens it picks a username and signs up with a
   password, Discord or GitHub.
3. **A forgotten password.** There is no email. An admin makes a reset link for
   that person: it works once and for 24 hours, and replaces earlier ones.

A username is 3 to 32 of `a-z 0-9 - _`, starting with a letter or digit. A
password is 12 to 200 characters. An account can have a password, Discord and
GitHub together; the last way to sign in can't be removed.

An admin can block a person (their sessions end at once), make or unmake an
admin, and remove a person, moving their projects to another or deleting them.
Blocking, removing or unmaking an admin also withdraws every invite and reset
link they made. Nobody can do these to themselves. An admin sees who keeps how much, not what:
the API gives no one another's project.

### Discord and GitHub

Each is offered once its client id and secret are set. The callback address is
`PUBLIC_URL` + `API_PATH` + `/oauth/<provider>/callback`, for example
`https://boards.example.com/api/oauth/discord/callback`, and must be registered
exactly.

- **Discord:** at <https://discord.com/developers/applications>, make an
  application, and under OAuth2 add the redirect
  `https://boards.example.com/api/oauth/discord/callback`. Copy the Client ID and
  Client Secret. The server asks for the `identify` scope only.
- **GitHub:** at <https://github.com/settings/developers>, make a new **OAuth
  App** (not a GitHub App) with the editor's address as Homepage URL and
  `https://boards.example.com/api/oauth/github/callback` as Authorization
  callback URL. Copy the Client ID and generate a client secret. The server asks
  for no scope, which is the public profile.

The provider is asked who the person is (its numeric id, and a name to show),
and the access token is dropped. Nobody can sign up at a provider's page alone:
without an account or an invite the answer is `no-account`.

### Recovery

When no admin can sign in, run on the server's host, with the server's settings
(`AUTH`, `PUBLIC_URL`, `DATA_DIR`), whether or not it is running:

```bash
node src/admin-link.ts              # a link that makes a new admin account
node src/admin-link.ts <username>   # a link that sets that user's password
docker exec <container> node src/admin-link.ts   # in the container
```

The link is printed once, and works like any other invite or reset. A reset
doesn't unblock a blocked account.

## API keys

For a program that works on a person's boards, above all the
[MCP server](../mcp/README.md). Only with `AUTH=on`.

A person makes keys in the editor's Account dialog: up to 20, each with a name
and a scope.

| Scope   | May                                              |
| ------- | ------------------------------------------------ |
| `read`  | list their projects and read them, revisions too |
| `write` | that, and save projects                          |

A key can't delete a project, make or delete keys, invite anyone, change the
account or sign in to the editor, and it reaches only its person's own projects.
It is `pbd_` and 43 more characters, shown once; the server keeps its SHA-256,
name, scope, last 4 characters and when it was last used. Their downloads and
saves come out of the same allowance as the person's browser.

What a key saves can be undone: the newest version of a project that the person
saved themselves is kept however often a key saves over it (History below).

Keys **keep working** when the password is changed or reset and after "sign out
everywhere": delete a key to end it. Blocking a person stops their keys until
they're unblocked, and removing the person deletes them.

It is sent as `Authorization: Bearer pbd_…`. A request with a `Bearer` header is
by key: its cookie is ignored, also when the key is bad. Any other scheme is
ignored, so the editor also works behind a proxy that asks for a password with
HTTP basic auth. Keys don't work through such a proxy, as a request has one
`Authorization` header only: leave it off the address agents use.

To use one:

- **MCP over HTTP:** give the client the server's `MCP_URL` and the key as a
  Bearer token (`X-API-Key` works too).
- **MCP over stdio:** set `PERFBOARD_SERVER_URL` to the API's address, such as
  `https://boards.example.com/api`, and `PERFBOARD_API_KEY` to the key.

## Deploying behind Caddy

The editor, the API at `/api` and the MCP server at `/mcp` under one name, with
accounts. The images are built from the repository root; `mcp` without
`MCP_API_KEY` asks each caller for their own key.

```yaml
# compose.yaml, in the repository root
services:
  caddy:
    image: caddy:2
    ports: ["80:80", "443:443"]
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy-data:/data
  editor:
    build: { context: ., dockerfile: deploy/Dockerfile }
  server:
    build: { context: ., dockerfile: server/Dockerfile }
    environment:
      AUTH: "on"
      PUBLIC_URL: https://boards.example.com
      MCP_URL: https://boards.example.com/mcp
      TRUST_PROXY: "1"
    volumes:
      - perfboard-data:/data
    mem_limit: 512m
    cpus: 1
    restart: unless-stopped
  mcp:
    build: { context: ., dockerfile: mcp/Dockerfile }
    environment:
      PERFBOARD_SERVER_URL: http://server:8081
      PERFBOARD_EDITOR_URL: https://boards.example.com/app/
      TRUST_PROXY: "1"
      MCP_WORKERS: "4"
    mem_limit: 2g
    cpus: 1
    restart: unless-stopped
volumes:
  caddy-data:
  perfboard-data:
```

```caddy
boards.example.com {
	handle_path /api/* {
		reverse_proxy server:8081 {
			transport http {
				max_conns_per_host 400
			}
		}
	}
	handle /mcp {
		reverse_proxy mcp:8090
	}
	handle {
		reverse_proxy editor:8080
	}
}
```

- `handle_path` takes `/api` off, so the server needs no `BASE_PATH`.
- `TRUST_PROXY: "1"` on both, as Caddy is the one proxy in front of each.
- The memory and CPU limits keep a runaway in one container from taking the host,
  and the other, with it; `restart` brings it back. `MCP_WORKERS` and `mcp`'s
  limit go together: [MCP server, processes, memory and limits](../mcp/README.md#processes-memory-and-limits).
- Keep the server's and the MCP server's ports unpublished: only Caddy is
  reached from outside.
- The first admin's link is in `docker compose logs server`.
- `max_conns_per_host` stays under the server's 512 connections, so that a rush
  makes extra requests wait in Caddy instead of being dropped. It caps what one
  stranger can tie up; it doesn't stop someone with many addresses from making
  sign-in answer 503 while they keep at it.

## Security

**Without `AUTH=on` there is no authentication.** Anyone who can reach the server
can list, read, write and delete every project. Keep it on the LAN, and turn
accounts on before exposing it any further.

**With `AUTH=on`:**

- Serve it over https, the editor and the API on one origin (`PUBLIC_URL`).
- Set `TRUST_PROXY` to the number of proxies in front (see above).
- The editor holds a sign-in, so other sites must not be able to put it in a
  frame. `deploy/nginx.conf` sends `Content-Security-Policy: frame-ancestors 'self'` with `/app/` (and leaves `/embed/` and the other pages frameable).
  **Serving the editor's files some other way, send that header with `/app/`
  yourself.**
- Passwords are stored as Argon2id hashes (19 MiB, 2 passes, 1 lane), of the
  password in Unicode NFKC. At most two are computed at once and a few wait;
  past that the answer is 503 `busy`. One address gets one of the two and three
  places in the queue.
- A session is a random token in an `HttpOnly`, `SameSite=Lax` cookie (`Secure`
  and `__Host-` on https), good for 30 days. It ends at sign-out, and when the
  account is blocked or removed or its password changes. Only the SHA-256 of a
  session, invite or reset token is stored.
- Every request but `GET` and `HEAD` must carry the `Origin` of `PUBLIC_URL`.
- Limits, per 15 minutes unless said: 5 failed sign-ins for one name from one
  address, 20 from one address, 300 for one name from anywhere in 5 minutes; 30
  failed invite checks and 30 starts of a Discord or GitHub sign-in per address.
  IPv6 addresses are counted by /48. Then 429 with `Retry-After`. The counts are
  kept in memory, so a restart clears them.
- Anyone can send a body before signing in, so of those (all but project saves)
  8 are read at once for one address and 256 in all, and past that the answer is
  503 `busy`. A signed-in sender's are counted apart, 8 for each user and 64 in
  all, so an admin can still act while strangers hold every open place. One that
  takes over 5 seconds is 408.
- A project, or the list of them, is held in memory until it has gone, so 2 are
  sent at once per user and 8 in all, and a connection that hasn't taken one in
  2 minutes is cut. 8 more requests may wait per user and 64 in all, for
  downloads and likewise for saves; past that the answer is 503 `busy` with
  `Retry-After`. A request whose sender has gone leaves the queue.
- A cookie whose name appears twice in a request is ignored.
- Invites and resets are only ever in an address's fragment and in request
  bodies, which no server or proxy log holds.
- Whoever runs the server can read its database. Accounts don't change that.

Either way it sends no CORS headers, so it is meant to be used from the editor's
own origin (the editor and the API under one host, the API at a path such as
`/api`). Bodies need `Content-Type: application/json`, so a cross-site form can't
write. Every answer carries `X-Content-Type-Options: nosniff` and
`Cache-Control: no-store`. It takes at most 512 connections.

The database, its `-wal` and `-shm` files and the copy made before accounts are
for the server's user only (mode 0600, and a data directory it creates 0700).
It changes files that were readable by others at each start, and says so in the
log when it isn't permitted to.

## Backup

Everything is in `projects.sqlite`. Copy it with the server stopped, or take a
consistent copy while it runs with SQLite's own backup:

```bash
sqlite3 data/projects.sqlite ".backup 'projects-backup.sqlite'"
```

Copying the file alone while the server runs can miss what is still in the
`-wal` file. With accounts the file also holds usernames and password hashes.

The first start of a server with accounts support (with `AUTH` on or off) adds
the accounts tables. Before that, if the database holds projects, it writes a
copy beside it, `projects-before-v2.sqlite`. An older server won't open the
migrated file: to go back, stop the server, put the copy in place of
`projects.sqlite` and remove `projects.sqlite-wal` and `-shm`. What was saved
since is not in the copy. Delete the copy once you're content.

## API, version 1

All bodies are JSON (UTF-8). The paths are relative to wherever the server is
mounted (the editor's `SERVER_URL`, for example `/api`). Errors are
`{"error": <code>, "message": <text>}`, with more fields where stated.

### Projects

Without accounts these are everyone's. With them they need a session, see only
the caller's own, and need `X-Perfboard-User: <the signed-in user's id>`: 400
`user-required` without it, 409 `other-user` when somebody else is signed in (two
tabs share one cookie). By API key: the `GET`s and, with a `write` key, `PUT`,
with no `Origin` and no `X-Perfboard-User` (one that is sent must match);
`DELETE` is 403 `key-not-allowed`, a `read` key's `PUT` 403 `read-only-key`.

| Request                               | Answer                                                                                                                                                                                        |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /healthz`                        | 200, text `ok`. Open to all.                                                                                                                                                                  |
| `GET /projects`                       | 200 `{projects: [{id, name, revision, updatedAt, deleted, size}]}`, most recently changed first. Tombstones (`deleted: true`, `size` 0) are listed for 90 days.                               |
| `GET /projects/:id`                   | 200 `{id, name, revision, updatedAt, project}`; 404 `not-found`; 410 `deleted` with `revision`, `updatedAt`.                                                                                  |
| `PUT /projects/:id`                   | Body `{name, project, baseRevision}`. 200 `{id, revision, updatedAt}`; 409 `conflict`; 404 `not-found` for a `baseRevision` above 0 on an id the server has never stored.                     |
| `DELETE /projects/:id?baseRevision=n` | 200 `{revision, updatedAt}`; 409 `conflict`; 404 `not-found`.                                                                                                                                 |
| `GET /projects/:id/revisions`         | 200 `{revisions: [{revision, name, updatedAt, size, byKey?}]}`, newest first, at most what the retention policy keeps (History below). `byKey: true` on one saved by API key (with accounts). |
| `GET /projects/:id/revisions/:n`      | 200 `{id, name, revision, updatedAt, project}`; 404 `not-found`.                                                                                                                              |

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
  Bodies are read as they arrive, at most 8 at once and 2 per signed-in person (the
  rest wait, with accounts up to a bound: see Security), and parsed and written
  one at a time, so a slow connection holds up nobody else.
- **Deleting** leaves a tombstone one revision on (so a browser still holding the
  old revision can't save over it): listed as `deleted` for 90 days (purged at
  startup and daily), `GET` answers 410, its revisions can still be read, and a `PUT` with the tombstone's revision as `baseRevision` revives it. With
  accounts only an owner's newest 1,000 tombstones are kept, so a browser that was
  away through more deletions than that may not hear of the oldest. Deleting again
  at the tombstone's revision answers 200 as it is. The tombstone's revision has
  no revision entry of its own, so revision numbers skip it.
- **History** is thinned on every save, in the save's own transaction. A project
  keeps its head (its newest revision, and a deleted project's last one) always,
  plus the newest 20 revisions, plus the newest revision of each clock hour (UTC)
  for the last 48 hours, plus the newest of each day (UTC) for the last 30 days,
  so `GET /projects/:id/revisions` may list more than 50 (at most 20 + 48 + 30).
  Byte caps come on top, and drop the oldest non-head revisions first, never a
  head: 32 MiB of non-head revisions per project, and 512 MiB in the whole database
  (oldest first across projects), or with accounts 128 MiB for each owner. With
  accounts the content of an owner's deleted projects counts toward that cap in
  full and is dropped, oldest first, like earlier versions (on a delete too); the
  tombstone stays, so other browsers still learn of the deletion. The 6 MiB body
  limit means a head is never bigger than that. The database is created with
  `auto_vacuum = INCREMENTAL` and the pages pruning and purging free are given
  back after each (`PRAGMA incremental_vacuum`); a file an earlier server made
  without it keeps working as it was, its file just doesn't shrink (a one-off
  `VACUUM` with the server stopped turns it on).
- **The person's own version** (with accounts). While a project isn't deleted,
  the newest version saved from a browser session is never pruned: not by the
  counts and times above, not by a project's cap and not by the owner's, however
  much an API key saves over it. It isn't part of those caps. While a key's
  version is the current one it counts toward `MAX_USER_BYTES` instead, so a
  key's save needs room for both (413 `storage-full` otherwise). The person's
  next save, or deleting the project, makes it ordinary history again. Older
  versions of theirs are ordinary history and can be pushed out. A save with the
  same text and name as the current version changes nothing, whoever sends it, so
  it doesn't make a key's version the person's.
- **Limits and media type**: the body is at most 6 MiB (`MAX_BODY_BYTES` in
  `src/api.ts`; 413 `payload-too-large`, answered without reading it all). Reading
  one and parsing it takes many times its size in memory (a 5 MiB body of many
  small objects took about 80 MiB over the idle server), which is why the limit is
  low and only one is parsed at a time. A body that takes over 30 seconds to
  arrive is 408 `timeout`, and the connection is closed. A write without
  `Content-Type: application/json` is 415 `unsupported-media-type`.
- **Unknown paths** are 404 `not-found`; a known path with another method is 405
  `method-not-allowed` with an `Allow` header.
- **With accounts**, somebody else's id is 404 on `GET`, `DELETE` and revisions,
  and 403 `id-taken` on `PUT`, which says nothing of whose. A save that would add
  (or revive) a project over `MAX_USER_PROJECTS` is 413 `project-limit`; one that
  grows the owner's current versions past `MAX_USER_BYTES` is 413 `storage-full`.

### By key

With an `Authorization: Bearer` header: 401 `bad-key` (with `WWW-Authenticate: Bearer`)
for one that is malformed, unknown or deleted, 403 `blocked` for a blocked
person's, and 403 `key-not-allowed` on every route but `GET /key` and those under
`/projects` above (`/healthz` answers whatever is sent).

### Accounts

`GET /me` answers `{"auth": false}` without accounts, and the rest of this table
is then 404. With them, every request but `GET` and `HEAD` needs `Origin` (403 `bad-origin`,
not asked of a request by key), bodies here are at most 16 KiB, 401 `signed-out` means no valid
session and 403 `blocked` a blocked account. A user is
`{id, username, admin, hasPassword, logins: [{provider, name}]}`. Times are in ms
since the epoch.

| Request                                                                          | Answer                                                                                                                                                                                                              |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /me`                                                                        | 200 `{auth: true, providers, user}`, `user` null when signed out.                                                                                                                                                   |
| `POST /sign-in` `{username, password}`                                           | 200 `{user}` and the cookie; 401 `bad-credentials`; 403 `blocked` (only after the right password); 429 `too-many`.                                                                                                  |
| `POST /sign-out` `{everywhere?}`                                                 | 200 `{}`, the cookie cleared.                                                                                                                                                                                       |
| `POST /invites/check` `{token}`                                                  | 200 `{kind: "join", admin, expiresAt}` or `{kind: "reset", username, expiresAt}`; 404 `invite-invalid`.                                                                                                             |
| `POST /invites/use` `{token, username, password}` or `{token, password}`         | 200 `{user}` and the cookie; 404 `invite-invalid`; 409 `username-taken`; 400 `invalid-username`, `weak-password`; 403 `blocked` (a blocked user's reset sets the password and signs nobody in).                     |
| `POST /oauth/:provider/start` `{purpose, invite?, username?}`                    | `purpose` is `sign-in`, `join` or `link` (needs a session). 200 `{url}` to send the browser to, and a cookie for 10 minutes. 404 for a provider not set up.                                                         |
| `GET /oauth/:provider/callback`                                                  | 302 to `PUBLIC_URL/app/#auth=` and `signed-in`, `joined`, `linked`, `no-account`, `blocked`, `invite-invalid`, `username-taken`, `login-taken`, `cancelled` or `failed`.                                            |
| `PUT /me/password` `{current?, password}`                                        | 200 `{user}`; `current` when there is one (401 `bad-credentials`). Ends the other sessions.                                                                                                                         |
| `DELETE /me/logins/:provider`                                                    | 200 `{user}`; 409 `last-login`.                                                                                                                                                                                     |
| `GET /me/keys`                                                                   | 200 `{keys: [{id, name, scope, last4, createdAt, lastUsedAt}], mcpUrl?}`, newest first.                                                                                                                             |
| `POST /me/keys` `{name, scope}`                                                  | 200 the key's entry and `key`, shown this once; 400 `invalid-name`, `invalid-scope`; 409 `key-limit`.                                                                                                               |
| `DELETE /me/keys/:id`                                                            | 200 `{}`, also for one that isn't there. Only one's own.                                                                                                                                                            |
| `GET /key`                                                                       | By key only: 200 `{user: {id, username}, name, scope}`; 401 `bad-key` without one.                                                                                                                                  |
| `GET /admin/users`                                                               | 200 `{users: [user + {blocked, createdAt, lastSeenAt, projects, bytes}], invites: [{id, admin, createdBy, createdAt, expiresAt}]}`; `createdBy` is a username, or null. Everything under `/admin`: 403 `not-admin`. |
| `POST /admin/invites` `{admin?}`                                                 | 200 `{id, url, expiresAt}`, the url shown this once.                                                                                                                                                                |
| `DELETE /admin/invites/:id`                                                      | 200 `{}`.                                                                                                                                                                                                           |
| `POST /admin/users/:id/reset`                                                    | 200 `{url, expiresAt}`.                                                                                                                                                                                             |
| `PATCH /admin/users/:id` `{blocked?, admin?}`                                    | 200 `{}`; 409 `yourself`, `last-admin`.                                                                                                                                                                             |
| `DELETE /admin/users/:id` `{projects: "delete"}` or `{projects: "transfer", to}` | 200 `{}`; 409 `yourself`, `last-admin`.                                                                                                                                                                             |

## Tests

```bash
cd server
npm install
npm run typecheck
npm test
```

The tests run the real server on an ephemeral port over a temporary SQLite file.
`tests/deploy.test.mjs` also asks a real nginx for `deploy/nginx.conf`'s headers:
the one on `PATH`, else the deploy image if podman has it; without either it is
skipped.

## Layout

- `src/server.ts`: listening, settings, request bodies, logging, shutdown.
- `src/api.ts`: routing, who may use each route, and the project handlers (no
  socket).
- `src/http.ts`: requests, responses and the errors both sets of routes share.
- `src/slots.ts`: a bounded number of turns, for uploads and password hashes.
- `src/store.ts`: SQLite (`node:sqlite`), migrations (`meta.user_version`) and
  every write of a project in a transaction.
- `src/auth/`: accounts. `routes.ts` (their handlers), `accounts.ts` (users,
  sessions, invites in the same database), `passwords.ts`, `oauth.ts` (Discord
  and GitHub), `limits.ts`, `settings.ts`, `tokens.ts`.
- `src/admin-link.ts`: the recovery links.
