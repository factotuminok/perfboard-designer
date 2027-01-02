import type {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import {saveHeldProject} from "../project-handles";
import {projectIdInput, projectInput, projectSource} from "../project-source";
import {validateLayout} from "../validate";
import {failure, reply} from "../reply";
import {errorMessage} from "../text";
import {ask, projectPath, refusal, Refused, StorageServer, Unreachable} from "./server-storage-api";

// save_to_server: the board an agent is working on goes into the project storage server's list
// (server/, its HTTP API v1: docs/server-storage.md), where the user's editor finds it on its next
// sync and lists it with their own projects. Offered only where that server is configured
// (PERFBOARD_SERVER_URL), as a private deployment has it on its network, and not to a read-only API
// key; the hosted Worker never gets this. Plain fetch, as every tool here.
//
// It saves over the revision the board was loaded from or last saved as and no other, so that
// nothing anyone else saved is replaced without being asked for (`overwrite`).

const MAX_NAME_LENGTH = 200;
const DEFAULT_NAME = "Untitled (from MCP)";

// What the agent is told of when the board turns up in the editor.
const WHERE =
  "It appears in the editor's project list (File > Projects) within about a minute, or when the editor tab is next focused. " +
  "Saving again keeps the earlier versions: they're in File > Restore Earlier Version.";

type Head = {kind: "live"; revision: number; name: string; project: unknown} | {kind: "missing"} | {kind: "deleted"};

async function headOf(storage: StorageServer, id: string): Promise<Head> {
  const {status, body} = await ask(storage, "GET", projectPath(id));
  if (status === 404) return {kind: "missing"};
  if (status === 410) return {kind: "deleted"};
  if (status !== 200 || typeof body.revision !== "number") throw new Refused(refusal(status, body));
  return {kind: "live", revision: body.revision, name: typeof body.name === "string" ? body.name : "", project: body.project};
}

// A saved board's new head, or why it wasn't saved. Anything else the server answers is thrown.
type Put = {kind: "saved"; revision: number} | {kind: "conflict"; revision?: number} | {kind: "id-taken"; message: string};

async function put(storage: StorageServer, id: string, name: string, project: unknown, baseRevision: number): Promise<Put> {
  // The project as held, untouched: the server stores what it's sent.
  const text = JSON.stringify({name, project, baseRevision});
  const {status, body} = await ask(storage, "PUT", projectPath(id), text);
  if (status === 200 && typeof body.revision === "number") return {kind: "saved", revision: body.revision};
  if (status === 409) return {kind: "conflict", revision: typeof body.revision === "number" ? body.revision : undefined};
  if (status === 403 && body.error === "id-taken") return {kind: "id-taken", message: refusal(status, body)};
  if (body.error === "payload-too-large") {
    throw new Refused(`The project is too big for the storage server: it takes at most 6 MiB and this file is ${(new TextEncoder().encode(text).length / 1024 / 1024).toFixed(1)} MiB.`);
  }
  throw new Refused(refusal(status, body));
}

const newServerId = () => `mcp-${Array.from(crypto.getRandomValues(new Uint8Array(12)), b => (b % 36).toString(36)).join("")}`;

// Why a save over a project was refused, and the ways on. `known` is the revision this board started
// from, if it's that project it came from.
function changedSince(id: string, name: string, head: number, known: number | undefined): string {
  return [
    known === undefined
      ? `Nothing was saved: this board wasn't loaded from "${name}" (serverId "${id}") or saved to it, and what's there (revision ${head}) would be replaced unread.`
      : `Nothing was saved: "${name}" (serverId "${id}") changed on the storage server since this board was loaded or last saved. The server is at revision ${head}; this board started from revision ${known}.`,
    `Either open what's there (load_from_server with serverId "${id}") and make the change again on it, or save this board as a new project (asNew: true), or, only if the user wants what's there replaced, save it with overwrite: true (the replaced version stays in File > Restore Earlier Version).`,
  ].join(" ");
}

export function registerServerStorageTool(server: McpServer, storage: StorageServer) {
  server.registerTool("save_to_server", {
    title: "Save to the editor's project list",
    description: [
      "Saves the project into the user's project storage server, so it shows up in their editor's project list (File > Projects) within about a minute, or when the editor tab is next focused, ready to open and keep working on. Use it to hand over a board for good, or to let them pick it up in their own editor without a link.",
      "Returns serverId. Calling again with the same projectId updates that same project (an earlier version stays in the editor's File > Restore Earlier Version), and saves nothing new if nothing changed; pass serverId to update a project saved before, e.g. from another conversation.",
      "It only saves over the version this projectId was loaded from or last saved as. If the project changed on the server since (the user edited it in the editor, say), or this projectId never read the serverId given, nothing is saved and the reply says what to do; overwrite: true replaces what's there, only when the user wants that.",
      "Errors in the board don't stop the save (the user can open and fix it); the reply counts them.",
    ].join(" "),
    inputSchema: {
      projectId: projectIdInput,
      project: projectInput,
      name: z.string().optional().describe(`The project's name in the editor's list, at most ${MAX_NAME_LENGTH} characters. Defaults to the name the project has here, else "${DEFAULT_NAME}" (an update keeps the name it has on the server).`),
      serverId: z.string().optional().describe("Update the project saved earlier under this serverId instead of making a new one. Defaults to the one this projectId was loaded from or last saved under. One it wasn't needs overwrite: true."),
      overwrite: z.boolean().optional().describe("Replace what the server has even though this board wasn't made from it: it changed since it was loaded or saved, or was never read. Only when the user wants theirs replaced; the replaced version stays in the history. Defaults to false."),
      asNew: z.boolean().optional().describe("Save as a new project and leave the one this projectId came from as it is. Not with serverId. Defaults to false."),
    },
    // overwrite: true replaces a version the agent may never have read, so a client should ask.
    annotations: {readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false},
  }, async ({project, projectId, name, serverId, overwrite, asNew}) => {
    const from = await projectSource({project, projectId});
    if ("error" in from) return failure(from.error);
    const given = name?.trim();
    if (given !== undefined && (!given || given.length > MAX_NAME_LENGTH)) {
      return failure(`\`name\` must be 1 to ${MAX_NAME_LENGTH} characters.`);
    }
    const explicit = serverId?.trim() || undefined;
    if (explicit && asNew) return failure("Give either `serverId` or `asNew`, not both.");
    const wanted = asNew ? undefined : explicit ?? from.held?.serverId;
    const file = from.held?.project ?? from.raw;
    const errors = validateLayout(file).problems.filter(problem => problem.severity === "error").length;

    try {
      const nameFor = (head?: Head & {kind: "live"}) =>
        given ?? (from.held?.name?.trim().slice(0, MAX_NAME_LENGTH).trim() || head?.name || DEFAULT_NAME);
      let id = wanted ?? newServerId();
      let saved: "new" | "updated" | "unchanged" = "new";
      let name = nameFor();
      let revision: number | undefined;
      let gone = !wanted;
      let replaces: string | undefined;
      if (wanted) {
        const known = from.held?.serverId === wanted ? from.held.serverRevision : undefined;
        const text = JSON.stringify(file);
        // Someone saving between the read and the write is read again and judged again.
        for (let attempt = 0; attempt < 2 && revision === undefined; attempt++) {
          const head = await headOf(storage, wanted);
          if (head.kind !== "live") {
            if (explicit) {
              return failure(head.kind === "deleted"
                ? `The project "${wanted}" was deleted on the storage server, and a deleted project stays deleted. Call again without serverId to save this board as a new project.`
                : `The storage server has no project "${wanted}" (it was never saved there). Call again without serverId to save this board as a new project.`);
            }
            // What this projectId was last saved as has gone: a new project is the way on.
            gone = true;
            replaces = `This is a new project, not an update: the one this board was last saved as or loaded from (serverId "${wanted}") ${head.kind === "deleted" ? "was deleted on" : "is no longer on"} the storage server. Tell the user.`;
            break;
          }
          name = nameFor(head);
          // The very same as what's there, as after a save whose answer was lost: nothing to replace.
          if (head.name === name && JSON.stringify(head.project) === text) {
            revision = head.revision;
            saved = "unchanged";
          } else if (!overwrite && head.revision !== known) {
            return failure(changedSince(wanted, head.name, head.revision, known));
          } else {
            const result = await put(storage, wanted, name, file, head.revision);
            if (result.kind === "id-taken") return failure(result.message);
            if (result.kind === "saved") {
              revision = result.revision;
              saved = revision === head.revision ? "unchanged" : "updated";
            }
          }
        }
        if (revision === undefined && !gone) {
          return failure(`Someone else saved "${wanted}" at the same moment, twice in a row. Call again to save this board over it.`);
        }
      }
      if (gone) {
        id = newServerId();
        name = nameFor();
        let result = await put(storage, id, name, file, 0);
        // Ids are random, but another account's can't be told from a free one until it's tried.
        if (result.kind === "id-taken") {
          id = newServerId();
          result = await put(storage, id, name, file, 0);
        }
        if (result.kind === "id-taken") return failure(result.message);
        if (result.kind === "conflict") return failure(`Someone else saved "${id}" at the same moment. Call again to save this board.`);
        revision = result.revision;
      }
      if (from.held) {
        from.held.serverId = id;
        from.held.serverRevision = revision;
        if (given) from.held.name = given;
        await saveHeldProject(from.held);
      }
      return reply({
        serverId: id, name, revision, saved,
        ...(errors ? {check: `The board has ${errors} error${errors === 1 ? "" : "s"} (validate_project lists them); it was saved anyway.`} : {}),
        note: replaces ? `${replaces} ${WHERE}` : WHERE,
      });
    } catch (err) {
      return failure(err instanceof Unreachable || err instanceof Refused ? err.message : `It couldn't be saved: ${errorMessage(err)}`);
    }
  });
}
