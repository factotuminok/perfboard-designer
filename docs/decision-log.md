# Decision log

Append-only record of change sets and the decisions in them. New entries go at the end; a superseded
entry is not rewritten but linked from its successor.

## 2027-01-01 — Etched PCB review: docs in step with the code, two decisions recorded

- **Change set:** PcbFinalReview item 6 (docs out of step with the Etched PCB code). Branch
  `feature/etched-pcb-2-5`, shared uncommitted tree; no commit or PR yet. Driving issue: none recorded.
- **Decisions:**
  - A file whose own board is a PCB is to open with that build moved into its `pcb` layout on load.
    Owner: `planner` (PcbFinalReview). Not yet in code: `src/features/project/load-project.ts` and
    `src/features/layouts.ts` still place such a file in the board slot. Review item 1, owner `engineer`.
  - A resize never changes a copper route: a PCB's traces and vias stay where they are, and a resize
    that would move or drop one asks first or refuses. Owner: `planner` (PcbFinalReview). Not yet in
    code: shrinking a PCB still reroutes its copper silently (`resize-grid.ts`). Review item 2, owner
    `engineer`.
  - Docs fact, not a new decision: the `inEditor` and `editorLayout()` text was removed from the docs.
    Neither exists in the code. The builds are described by `buildPlan`, `keepsWhenEmpty` and the PCB's
    own build order (`layoutBuildPlan()`, `layoutHasBuildPlan()`, `BuildState.plans`).
- **Alternatives rejected:** none recorded. The two decisions are recorded as intent only, so the docs
  describe the code as it is, not as it will be.
- **Pages touched:** `CLAUDE.md` (release list; Builds; Etched PCB; resize rules), `ARCHITECTURE.md`
  (Builds; Etched PCB; resize rules).
- **Open questions:** landing the on-load move and the resize ask-or-refuse (review items 1 and 2) |
  `engineer`. Guide note for two same-side crossing traces with no required connections (review item 12) |
  tech-writer, via the `guide/` page.

## 2027-01-01 — Etched PCB review: the two decisions now in code

- **Change set:** PcbFinalReview items 1, 2 and 5 (the code for the decisions above), with the docs brought
  in step. Supersedes the "not yet in code" wording of the entry above. Branch `feature/etched-pcb-2-5`,
  shared uncommitted tree; no commit or PR yet. Driving issue: none recorded.
- **Decisions:**
  - A file whose own board is a PCB opens with that PCB moved into its `pcb` build on load, over a blank
    perfboard of the same size (`withOwnPcbAsBuild()` in `src/project-file/pcb/own-pcb.ts`, called from
    `src/features/project/load-project.ts`). Owner: `planner`; landed by `engineer`.
  - A resize never reroutes a copper route. A trace or solder path that would lose any point is dropped
    only after the editor asks, and the question counts a PCB's vias past the new edge too
    (`src/features/project/resize-grid.ts`). The MCP's `set_board` refuses such a resize instead
    (`fitResize()` in `mcp/src/edit-project.ts`). Owner: `planner`; landed by `engineer`.
  - A PCB's vias on the selected traces' points move with a drag or nudge, and are copied with the copper
    (paste, duplicate), in one undo step; a cut leaves them (`src/features/pcb-change.ts`). Owner: `engineer`.
  - Moving copper refuses a step that would take a trace off the board. Owner: `engineer`.
  - `DETAILS_VERSION` is 2: a published PCB build's details and pictures are its own, and its traces are
    counted apart from wires (`mcp/src/build-posts/board-details.ts`). Owner: `engineer`.
- **Alternatives rejected:** none recorded.
- **Pages touched:** `CLAUDE.md` (Etched PCB; resize rule), `ARCHITECTURE.md` (Etched PCB; resize rule),
  `guide/index.html` (PCB, Print Etch Pattern, Export Fabrication Files, Fabrication Preview; the
  two-traces short note), `docs/decision-log.md` (this entry).
- **Open questions:** the PDF's etch page uses the PDF's single bar scale rather than `etch_calibration`
  (review item 9) | `engineer`. The build step is kept only in memory (`build-mode.ts`, `stepOf`; review
  item 11) | `engineer`. Items 3, 4, 7 and 10 are not confirmed landed by Main | `engineer`.

## 2027-01-01 — Server storage: optional projects saved on a self-hosted server

- **Change set:** branch `feature/server-storage` in this repo and `feature/perfboard-server-storage` in the homelab repo, both uncommitted. No commit or PR yet. Driving issue: none recorded.
- **Decisions:** (the change summary gives each decision but not who owns it, so the owner is not recorded)
  - Each project is also saved automatically to a server on the user's network; the browser copy stays the working copy.
  - The server is a zero-dependency Node service under `server/`, storing projects in SQLite (`node:sqlite`) on a PVC.
  - A project changed on both sides since it was last in step is kept twice: the server's copy becomes a new project named `<name> (server copy)`.
  - Blank untitled projects are not synced.
  - No application authentication yet. The host resolves to the LAN address 192.168.1.3; Traefik basic auth comes later.
  - The feature is optional: off unless `PERFBOARD_SERVER_URL` is set at build time, and the editor works without it.
- **Alternatives rejected:** none recorded.
- **Pages touched:** `docs/server-storage.md` (new), `ARCHITECTURE.md` and `CLAUDE.md` (Server storage), `guide/index.html` (Save to a server), `docs/testing-with-agents.md` (Check server storage), `docs/decision-log.md` (this entry).
- **Open questions:** authentication at the proxy (Traefik basic auth) before the server leaves the LAN | unassigned.

## 2027-01-01 — Server storage: second pass after the review fixes

- **Change set:** the same branches as the entry above (`feature/server-storage`, `feature/perfboard-server-storage`), uncommitted. No commit or PR yet. Driving issue: none recorded.
- **Decisions:** No new decisions; this implements the decisions in the entry above. The facts below were corrected to match the code after the review fixes:
  - Bodies are limited to 6 MiB (`MAX_BODY_BYTES` in `server/src/api.ts`); writes are handled one at a time. Owner not stated.
  - A project keeps its head, its newest 20 revisions, its newest per hour for 48 hours and per day for 30 days, within a 32 MiB per-project cap and a 512 MiB whole-database cap on non-head revisions (`DEFAULT_RETENTION` in `server/src/store.ts`). `GET /projects/:id/revisions` can therefore list up to 98. Owner not stated.
  - The database uses `auto_vacuum = INCREMENTAL`, and pruning and purging give pages back afterwards. Owner not stated.
  - A save is a no-op when its stored text and name match the head's; the server compares a SHA-256 of the stored text, not of sorted keys. Owner not stated.
  - A project open in a tab is not deleted locally when the server deletes it; it goes once the user moves on, and an edit before then revives it on the server. When another tab saves the open project, this tab reloads it unless it has an unsaved edit. Owner not stated.
  - If this browser's storage is full, only that project is refused; the rest keep syncing. Owner not stated.
  - Deploy (homelab `apps/perfboard-designer`): 512Mi memory limit, `NODE_OPTIONS=--max-old-space-size=384`, read-only root filesystem with a `/tmp` emptyDir, `RuntimeDefault` seccomp, uid 1000, and the PVC with `Delete=false,Prune=false`. Owner not stated.
- **Alternatives rejected:** none recorded.
- **Pages touched:** `docs/server-storage.md` (Node 24.2; retention and the 6 MiB body limit in the API section; the no-op wording; open-project and tab behaviour; restore message; homelab backup method), `docs/decision-log.md` (this entry). `ARCHITECTURE.md` and `CLAUDE.md` already matched the code and were not changed; `guide/index.html` was checked and needs no change.
- **Open questions:** merge order: the homelab PR goes first (it adds the image entries the perfboard CI pin script needs); if perfboard merges first, its deploy job fails safe and must be re-run after homelab lands | unassigned. Account sync and server sync are not designed to run together (a sign-out would be re-imported); the homelab build has accounts off | unassigned. Authentication at the proxy (Traefik basic auth) before the server leaves the LAN | unassigned.

## 2027-01-01 — MCP server over HTTP on the homelab, alongside the Cloudflare Worker

- **Change set:** branch `feature/mcp-deploy` in this repo, uncommitted. No commit or PR yet. Driving issue: none recorded.
- **Decisions:** (the change summary gives each decision but not who owns it, so the owner is not recorded)
  - The MCP server gets a third entry point, `mcp/src/http.ts`: the same stateless Streamable HTTP at `POST /mcp`, as plain Node, built into a container (`mcp/Dockerfile`) and published by CI as `perfboard-designer-mcp`.
  - It is guarded by one pre-shared key, `MCP_API_KEY` (at least 32 characters), not accounts. Projects live in memory and are lost on restart. No CORS headers.
  - Its hosted extras (`PERFBOARD_IMAGE_URL`, `PERFBOARD_PROJECTS_URL`) are off unless set, unlike the stdio server's public defaults.
  - Why: [INFERENCE] the Cloudflare Worker's storage and accounts are not available on the homelab, so a plain Node process is the smaller deployment. The source does not state this reason.
  - The deploy job pins the MCP image in the homelab's `apps/perfboard-mcp/kustomization.yaml` only when that file is on homelab `main`; otherwise it warns and leaves the image unpinned, so the perfboard PR can merge first.
- **Alternatives rejected:** the Cloudflare Worker, as the homelab deployment target (reason above, [INFERENCE]).
- **Pages touched:** `CLAUDE.md` and `ARCHITECTURE.md` (MCP server: three entry points, the HTTP entry's settings), `mcp/README.md` (Self-hosting over HTTP), `docs/server-storage.md` (Tests and CI: three images, the MCP pin and its warning), `docs/decision-log.md` (this entry).
- **Open questions:**
  - Whether homelab `apps/perfboard-mcp/kustomization.yaml` is on homelab `main` and pins the image, and whether its URL settings match the entry's off-by-default ones | unassigned; not verifiable from this repo.
  - TLS and per-user authentication are not provided by the HTTP entry; the README says to put it behind a TLS-terminating proxy | unassigned.
  - Projects are lost on restart; whether that is acceptable for the homelab | unassigned.
  - Owner of the deployment decision and of the Worker-versus-homelab choice | unassigned.

## 2027-01-01 — CI no longer deploys to the homelab

- **Decision:** the `deploy` job is removed from `.github/workflows/ci.yaml` (it committed the new image tags to the private homelab repo with a write deploy key stored as the secret `HOMELAB_DEPLOY_KEY`), the secret is deleted and the deploy key is removed from `factotuminok/homelab`. CI only checks, builds and pushes images. Owner: the repo owner's request.
- **Why:** this is a public repository: a credential that can change the homelab's manifests should not sit behind its workflows, and deployment should be only what Argo CD does from the homelab repo.
- **Consequence:** image tags in the homelab's kustomizations are bumped there (by hand or by a workflow in the homelab repo), then Argo CD syncs. A merge here no longer changes anything in the cluster.
- **Pages touched:** `.github/workflows/ci.yaml`, `CLAUDE.md`, `docs/server-storage.md`. Earlier entries above that describe the deploy job are history.
## 2027-01-01 — Document save_to_server (MCP saves to the project storage server)

- **Change set:** branch `feature/mcp-save-to-server`; uncommitted working tree; no driving issue number recorded; no commit or PR yet.
- **Decisions:**
  - The MCP server gets one tool, `save_to_server`, that saves a board to the project storage server the editor syncs with; no list or load tool. *Why:* the assignment's scope. *Owner:* Main, from the user's request (not stated in the code).
  - The tool is offered only when `PERFBOARD_SERVER_URL` is set, on the stdio and HTTP entries, never on the hosted Worker. *Why:* `create-server.ts` and the tests. *Owner:* owner not stated.
  - An update goes over the server's current revision; a held project remembers its server id (`HeldProject.serverId`). *Why:* the code in `server-storage-tool.ts`. *Owner:* owner not stated.
  - An explicit `serverId` for a deleted or missing project fails and asks the caller to call again without it; an implicit held id that's gone becomes a new project silently. *Why:* the code. *Owner:* owner not stated.
- **Alternatives rejected:** list and load tools (not built yet); reading the editor's boards from an agent (not built).
- **Pages touched:** `CLAUDE.md` (MCP server: `save_to_server`, `HeldProject.serverId`, `PERFBOARD_SERVER_URL`), `ARCHITECTURE.md` (section 12), `docs/server-storage.md` (new section "Saving from the MCP server"), `docs/decision-log.md` (this entry).
- **Open questions:**
  - `mcp/README.md`, `save_to_server` row: says only that the name "defaults to the project's name here". The code's order is the given name, the held project's name, the server's current name on an update, then `Untitled (from MCP)`. | owner: README owner, via Main.
  - The homelab's in-cluster `PERFBOARD_SERVER_URL` and the unauthenticated path are not verifiable from this repo. | unassigned.
  - Whether the storage server stays unauthenticated beyond the private network. | planner or user.

## 2027-01-01 — MCP tools to list, open and read the history of the server's projects

- **Change set:** branch `feature/mcp-server-projects`; no issue number.
- **Decisions:**
  - Three read-only tools, `list_server_projects`, `load_from_server`, `server_project_history`, reverse the earlier "no list or load tool". *Why:* the user wants agents to work on boards drawn in the editor. *Owner:* user.
  - They go through the storage server's HTTP API, not its SQLite file. *Why:* the server owns the revision, tombstone, size and history rules, and the API is the only thing that enforces them; a sidecar or shared file would bypass them and tie both images to one schema. *Owner:* user, on Main's advice.
  - A loaded project is bound to its `serverId`, and saving it writes a new head over whatever the server has, with no merge; earlier versions stay restorable. *Why:* same as `save_to_server`'s update rule. *Owner:* Main.
- **Pages touched:** `CLAUDE.md`, `ARCHITECTURE.md` (section 12), `docs/server-storage.md` ("Reading back"), `mcp/README.md`.
- **Open questions:** whether `save_to_server` should refuse when the head moved since a board was loaded (a conflict error instead of overwriting). | user.

## 2027-01-01 — Users, sharing and API keys: the design

- **Change set:** `docs/users-and-sharing.md` (design only, nothing built), branch `feature/edit-preview`. No PR yet.
- **Decisions:**
  - Two ways to sign in: Discord, and a username and password. *Owner:* Thomas.
  - Guests may use the editor; their boards stay in their browser. *Owner:* Thomas.
  - The work goes into this fork, behind a setting that is off by default, so an install without users keeps working as it does. *Owner:* Thomas (the fork); proposed (the setting).
  - An Edit / Preview switch keeps a board from being changed by accident. *Owner:* Michael, by way of Thomas. The same lock is to be forced for people a project is shared with as view-only. *Owner:* proposed.
  - Accounts are by invite only, and the storage server makes every access decision; the MCP server passes the caller's key on. *Owner:* proposed.
  - `save_to_server` is to refuse when the project changed since it was loaded, which answers the open question of the entry above. *Owner:* proposed.
- **Alternatives rejected:**
  - Upstream's Google accounts: they need Cloudflare's Durable Objects, let in any Google account, and share for viewing only.
  - A sign-in proxy in front (Authelia, basic auth): it says who may come in, but gives no owners, no sharing and no keys per person.
- **Pages touched:** `docs/users-and-sharing.md` (new), `docs/decision-log.md` (this entry).
- **Open questions:** Michael's agreement to the design and the order of work | Thomas.

## 2027-01-01 — User accounts: work starts, with GitHub sign-in added

- **Change set:** branch `feature/user-auth`.
- **Decisions:**
  - The design in `docs/users-and-sharing.md` is approved, with sign-in by GitHub added beside Discord and a password. *Owner:* Michael and Thomas.
  - Invites and resets are in an address's fragment and in request bodies only, so no server or proxy log holds one. *Owner:* Carmen.
  - Each project request names the user it is for, and the server refuses it for another: two tabs of one browser share a cookie. *Owner:* Carmen.
  - Inviting, blocking and removing people is built with sign-in rather than with the last step, as nobody could be let in otherwise. *Owner:* Carmen.
- **Alternatives rejected:** joining accounts by a matching email or name (someone else's Discord or GitHub account could take one over).
- **Pages touched:** `docs/users-and-sharing.md`, `docs/decision-log.md`.
- **Open questions:** none.

## 2027-01-01 — User accounts built: what the reviews changed

- **Change set:** branch `feature/user-auth`: `server/src/auth/`, `src/features/server/`, the account dialogs, `deploy/nginx.conf`.
- **Decisions:**
  - A local copy of a project is only removed when the server has just confirmed it holds exactly that version for that person, or the user asked for that project to be deleted. What the browser remembers of the server is no proof. *Owner:* Carmen, after the sync review.
  - `AUTH` with a value other than `on` or `off` stops the server from starting: a typo must not mean no accounts. *Owner:* Carmen.
  - Blocking, demoting or removing an admin cancels every invite and reset link they made. *Owner:* Carmen, after the security review.
  - Deleted projects count toward their owner's history limit, and at most 1,000 of an owner's deletions are remembered. A browser that was away for more than that can miss one. *Owner:* Carmen, after the security review.
  - A board from before accounts that the server gave to the first admin is taken into her account unasked only if nothing in it has changed, and goes back to being nobody's when somebody else is there. *Owner:* Carmen, after the sync review.
- **Alternatives rejected:** believing a 404 from `/me` to mean "no accounts" (a proxy's 404 would switch them off).
- **Pages touched:** `server/README.md`, `docs/server-storage.md`, `docs/users-and-sharing.md`, `docs/testing-with-agents.md`, `CLAUDE.md`, `ARCHITECTURE.md`, `guide/index.html`.
- **Open questions:** Discord and GitHub have only been tried against stand-ins, not the real services | Thomas, who has to register the two apps.

## 2027-01-01 — API keys, and the MCP server working as the person whose key it is

- **Change set:** branch `feature/user-auth`, in the same PR as the accounts.
- **Decisions:**
  - The MCP server works with people's own keys when `MCP_API_KEY` isn't set and `PERFBOARD_SERVER_URL` is. With `MCP_API_KEY` it stays as it was: one shared key, for a private network. *Owner:* Carmen.
  - `save_to_server` no longer saves over a version the agent hasn't seen, in any mode. `overwrite: true` does, when the user wants it, and `asNew: true` saves beside it. This changes what the entry "MCP tools to list, open and read the history of the server's projects" decided. *Owner:* Michael and Thomas, by approving the design.
  - A key can't delete a project, and a person's own newest version is never pushed out of the history by what a key saves. *Owner:* Carmen, after the security review.
  - With people's keys, each person's tools run in a process of their own with limits on time, memory and the size of a board. *Owner:* Carmen, after the security review: one board with very many wires could stop the server for everybody. A process and not a thread, as a thread that runs out of memory can end Node as a whole.
  - With people's keys, the MCP server doesn't fetch `src=` links. *Owner:* Carmen: anyone with a key could have it read addresses inside the network it runs in.
  - Keys survive a password change and signing out everywhere, and the editor says so there. *Owner:* Carmen.
- **Alternatives rejected:** caching whose a key is (a deleted key would go on working); OAuth for MCP clients (more to build than the clients in use need).
- **Pages touched:** `mcp/README.md`, `server/README.md`, `docs/server-storage.md`, `docs/users-and-sharing.md`, `CLAUDE.md`, `ARCHITECTURE.md`, `guide/index.html`.
- **Open questions:** none.
