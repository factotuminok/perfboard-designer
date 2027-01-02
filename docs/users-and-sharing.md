# Users, sharing and API keys

**Status: steps 1 to 4 below are built (Edit / Preview, accounts on the server and in the editor, API keys and the MCP
server using them). Sharing and view-only links are not.** What is built is described in `server/README.md` and [server storage](server-storage.md). It extends
[server storage](server-storage.md), and turns its "no authentication" into an option.

## What it gives

- People sign in with Discord, GitHub, or a username and password. Only invited people get an account.
- Each project belongs to somebody. Its owner can let others edit it or only view it.
- The MCP server is used with a person's own API key, and sees what that person sees.
- Guests keep the editor as it is today: boards stay in their browser, and the server isn't asked for anything
  but who they are.

Off unless the server is started with `AUTH=on`. Without it, the server, the editor and the MCP server behave as
they do today, for a private network where everyone shares one list.

## Where it lives

The storage server (`server/`) holds the users and makes every decision. The editor and the MCP server only pass on
who is asking: the editor by a cookie, the MCP server by the caller's key.

```mermaid
flowchart LR
  E[Editor] -- session cookie --> S[Storage server]
  A[AI agent] -- API key --> M[MCP server]
  M -- the same key --> S
  D[Discord or GitHub] -- who signed in --> S
  S --> Q[(SQLite)]
```

No new packages. Node has SQLite, HTTP and Argon2id (`crypto.argon2`, from 24.7, so `engines` goes up from 24.2;
the images already use 26).

The upstream project's accounts ([accounts](accounts.md)) are not used: they run on Cloudflare's Durable Objects,
accept any Google account, and only share for viewing. Their dialogs and their live links are worth copying.

## Signing in

| | How |
|---|---|
| Username and password | Argon2id, 19 MiB, 2 passes, 1 lane (OWASP's minimum). At most two hashes at a time, since the container has 512 MB. Passwords have 12 characters or more. |
| Discord | Authorization code flow with a client secret, `state` and PKCE. Scope `identify` only: an id and a name, no email. |
| GitHub | The same flow, with an OAuth app and no scope at all: the public profile only. |
| More than one | An account can have any of them together. Discord and GitHub are added from the Account dialog while signed in, and the last way to sign in can't be removed. |

Discord's and GitHub's access tokens are used once, to ask who it is, and not kept.

- **An invite is the only way in.** An admin makes a link that works once and for 7 days. Opening it asks for a
  username and offers every way to sign up. Discord or GitHub without an account or an invite is refused.
- **Accounts are never joined by a matching name.** Only someone signed in can add Discord or GitHub to their account.
- **The first admin.** With `AUTH=on` and no users, the server prints a one-time invite for an admin to its log.
- **A forgotten password.** There is no email, so an admin makes a one-time reset link.
- **Sessions.** A random token in an `HttpOnly`, `Secure`, `SameSite=Lax` cookie, 30 days. Only its SHA-256 is stored,
  so a session ends at once when signed out, or when the account is blocked or its password changes.
- **Guessing.** Failed sign-ins are slowed by username and by address. The address comes from the proxy's header
  only when `TRUST_PROXY` says there is one.
- **Other sites.** A change made with a cookie must carry the editor's own `Origin`. The API sends no CORS headers.

## Who can do what

| | Viewer | Editor | Owner |
|---|---|---|---|
| Open, copy, export, simulate, see earlier versions | yes | yes | yes |
| Change it | no: always in Preview | yes | yes |
| Restore an earlier version over it | no | yes | yes |
| Share it, stop sharing it, delete it | no | no | yes |

- An owner picks people by username. They only find people by typing the whole name: there is no list to browse.
- Someone a project is shared with can leave it. "Delete" says "Leave" for them, and the project stays.
- A project can also have a view-only link, for people without an account. Turning it off kills that link for good.
- An admin manages people: invite, block, reset, remove. An admin can't open other people's projects in the app.
  (Whoever runs the server can read its database. That can't be prevented here, and the app shouldn't suggest otherwise.)
- Removing a person asks who gets their projects, or deletes them.
- A project someone can't see answers `404`, as one that doesn't exist.

**Edit / Preview** is the same lock used twice. Anyone can put a project in Preview so as not to change it by accident.
For a viewer it is always on. The server refuses a viewer's save in any case, as what a browser does can't be trusted.

## API keys

- A person makes them in the Account dialog, each with a name and a scope: *read*, or *read and write*.
- `pbd_` and 32 random bytes. Shown once. The server keeps the SHA-256, the last 4 characters, and when it was last used.
- The MCP server's HTTP entry asks the storage server whose a key is on every request, so a deleted key stops at once.
  It works this way when `MCP_API_KEY` isn't set; with it, one key is shared by everybody, as before. The stdio entry
  reads `PERFBOARD_API_KEY`.
- A key reads, and with *read and write* saves. It can't delete a project, make keys, invites or shares, or sign in to
  the editor. The newest version a person saved themselves is kept whatever a key saves over it.
- Each person's agents run apart from everybody else's: their boards in progress are their own, and one that hangs or
  runs out of memory stops nobody else.
- `save_to_server` refuses when the project has changed since the agent loaded it, in every mode, and says what the ways
  on are. Before, it saved over the newer version. (This answers the open question in the decision log.)
- With people's own keys the MCP server fetches nothing from an address in a link: it would be a way into the network
  it runs in.

Keys work in clients that can send a header. Clients that only offer OAuth sign-in are not covered.

## What has to change in the sync

The sync was written for one person. With several, its rules for "the server has no such project" do harm
(`src/features/server/server-reconcile.ts`, `server-sync.ts`).

| Case | Today | Needed |
|---|---|---|
| Access to a project was taken away | The server has no such project, so the browser sends it again as new | The list says `removed`. An unchanged copy goes. A changed one is kept as a project of one's own, with a new id. |
| Another person signs in on the same browser | Every project in the browser is sent to them | The sync record says whose it is. Only that person's are synced. |
| Someone signs in who has guest projects | Same | They are asked once which to keep in the account. |
| Two tabs, and another person signs in on one | The other tab sends its person's projects to them | Each request says who it is for, and the server refuses it for anyone else. |
| Signed out, or the session ran out | A deletion refused with any 4xx is forgotten | Only 404 and 409 settle a deletion. 401 stops the sync, and the chip says "Signed out: saved here". |
| A shared project is deleted by someone who doesn't own it | It is deleted for everybody | It is left. |
| Two people change one project at once | The second keeps both: theirs, and "(server copy)" | The same, with the other person's name on the copy. |

This is not live co-editing. Two people editing one board at the same moment get two versions to choose from.

Signing out sends what is unsent, then takes the account's projects out of the browser, unless asked not to.

## What has to change in the server

- **Slow uploads.** A save's body is read inside the one write queue (`api.ts`, `oneAtATime`), so one slow connection
  holds up everybody's saves, for up to the 2-minute request limit. Who is asking is checked first, then the body is
  read, and only the write itself queues.
- **History.** The 512 MiB kept for earlier versions is shared, oldest first (`store.ts`, `#pruneTotal`), so one busy
  person pushes out everybody else's. It becomes a limit per owner.
- **Limits per person** on projects and bytes, set by the server's settings.
- **Ids.** A save with an id that is somebody else's answers `403`, without the name it sends back today. The browser
  then gives its copy a new id.
- **Existing projects** go to the first admin when `AUTH=on` is first used. The database is backed up first.

## Tables

Added by one migration, appended to `MIGRATIONS`:

| Table | Holds |
|---|---|
| `users` | id, username (unique in any case), admin, password hash, created, last seen, blocked |
| `logins` | provider, the provider's id for the person (unique together), user, name to show |
| `oauth_flows` | a sign-in under way: state hash, browser hash, provider, purpose, PKCE verifier, expires |
| `sessions` | token hash, user, created, expires |
| `api_keys` | id, user, name, token hash, last 4, scope, created, last used |
| `invites` | token hash, kind (join, reset), user (for a reset), admin, created by, expires; a used one is deleted |
| `project_members` | project, user, role (viewer, editor), removed at |
| `project_links` | project, key hash, created |
| `projects` | gains `owner_id` |

## API

Added to version 1, under the same base. Everything under `/projects` works as it does now, within what the caller may see,
and its entries gain `role`, `owner` and, for a project no longer shared, `removed`.

| Request | For |
|---|---|
| `GET /me` | who is signed in, if anyone, and which ways to sign in there are |
| `POST /sign-in`, `POST /sign-out` | password sign-in; `{everywhere: true}` ends every session |
| `POST /oauth/:provider/start`, `GET /oauth/:provider/callback` | Discord and GitHub: sign-in, sign-up with an invite, and adding one to an account |
| `POST /invites/check`, `POST /invites/use` | what an invite is for; using it |
| `PUT /me/password`, `DELETE /me/logins/:provider` | the last way to sign in can't be removed |
| `GET`, `POST /me/keys`, `DELETE /me/keys/:id` | API keys |
| `GET /projects/:id/members`, `PUT`, `DELETE /projects/:id/members/:username` | sharing |
| `PUT`, `DELETE /projects/:id/link`, `GET /shared/:key` | the view-only link |
| `GET`, `PATCH`, `DELETE /admin/users…`, `POST`, `DELETE /admin/invites…` | people |

Secrets never go in the log. The path is logged without its query, and an invite is sent in a body or an address's
fragment, never in a path. The view-only link's key (`/shared/`) is to be masked.

## Settings

| Variable | Meaning |
|---|---|
| `AUTH` | `on` for users; anything else is as today |
| `PUBLIC_URL` | the editor's address, for cookies, the `Origin` check, invites and Discord's redirect; must be https, except on localhost |
| `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET` | Discord sign-in, offered only when both are set |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | the same for GitHub |
| `TRUST_PROXY` | how many proxies are in front |
| `MAX_USER_PROJECTS`, `MAX_USER_BYTES` | limits per person |

## Order of work

Each step is a pull request that leaves the app working.

1. Edit / Preview. Needs no server. **Built.** A viewer's lock will be a second source for `isReadOnly()`
   (`src/features/read-only.ts`).
2. Server: users, both sign-ins, invites, sessions, owners, limits, the slow-upload fix. **Built.**
3. Editor: sign-in, the Account dialog, the sync changes above. **Built.**
4. API keys, and the MCP server using them. **Built. From here it can be put on the internet.**
5. Sharing with people, and viewers' forced Preview.
6. View-only links.

Inviting, blocking and removing people comes with steps 2 and 3, as nobody could be let in without it.

Before step 4 is deployed: a review of the server by someone who didn't write it, and tests that try every request as a
guest, a stranger, a viewer, an editor, an owner, a blocked user, and with each kind of key. Steps 2 to 4 have had both.

To put it on the internet behind one proxy:

- `AUTH=on`, `PUBLIC_URL` as the https address, `TRUST_PROXY=1`, and only the proxy able to reach the server's port:
  with `TRUST_PROXY` set, anyone who connects directly can make up their own address.
- Whatever serves `/app/` sends `Content-Security-Policy: frame-ancestors 'self'`, as `deploy/nginx.conf` does.
- The first admin's link in the log is used before the address is public: whoever opens it first is the admin.

## License

The AGPL asks that people using a changed version over a network can get its source. The fork is public. The app needs a
link to it in the About or Help menu, and what is deployed has to be pushed.

## Sources

- [OWASP: Password Storage](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)
- [Node.js: crypto.argon2](https://nodejs.org/docs/latest/api/crypto.html)
- [Discord: OAuth2](https://docs.discord.com/developers/topics/oauth2), and PKCE in its
  [change log](https://docs.discord.com/developers/change-log)
- [GitHub: authorizing OAuth apps](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps),
  [PKCE](https://github.blog/changelog/2025-07-14-pkce-support-for-oauth-and-github-app-authentication)
