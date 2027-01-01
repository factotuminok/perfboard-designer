import type {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import {saveHeldProject} from "../project-handles";
import {projectIdInput, projectInput, projectSource} from "../project-source";
import {validateLayout} from "../validate";
import {failure, reply} from "../reply";
import {errorMessage} from "../text";

// save_to_server: the board an agent is working on goes into the project storage server's list
// (server/, its HTTP API v1: docs/server-storage.md), where the user's editor finds it on its next
// sync and lists it with their own projects. Offered only where that server is configured
// (PERFBOARD_SERVER_URL), as a private deployment has it on its network: the server has no
// accounts, so the hosted Worker never gets this. Plain fetch, as every tool here.

const MAX_NAME_LENGTH = 200;
const DEFAULT_NAME = "Untitled (from MCP)";
const REQUEST_TIMEOUT_MS = 20_000;

// What the agent is told of when the board turns up in the editor.
const WHERE =
  "It appears in the editor's project list (File > Projects) within about a minute, or when the editor tab is next focused. " +
  "Saving again keeps the earlier versions: they're in File > Restore Earlier Version.";

class Unreachable extends Error {}

interface Answer {
  status: number;
  // The JSON body, when there is one.
  body: {message?: string; revision?: number; name?: string} & Record<string, unknown>;
}

// A request to the storage server. `text` is the JSON body, as it's to be sent.
async function ask(base: string, method: "GET" | "PUT", id: string, text?: string): Promise<Answer> {
  let response: Response;
  try {
    response = await fetch(`${base}/projects/${encodeURIComponent(id)}`, {
      method, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      ...(text === undefined ? {} : {headers: {"Content-Type": "application/json"}, body: text}),
    });
  } catch {
    throw new Unreachable(`The project storage server isn't reachable at ${base}.`);
  }
  let body: Answer["body"] = {};
  try {
    const parsed: unknown = await response.json();
    if (parsed && typeof parsed === "object") body = parsed as Answer["body"];
  } catch {
    // Not JSON: the status says enough.
  }
  return {status: response.status, body};
}

type Head = {kind: "live"; revision: number; name: string} | {kind: "missing"} | {kind: "deleted"};

async function headOf(base: string, id: string): Promise<Head> {
  const {status, body} = await ask(base, "GET", id);
  if (status === 404) return {kind: "missing"};
  if (status === 410) return {kind: "deleted"};
  if (status !== 200 || typeof body.revision !== "number") throw new Error(refusal(status, body));
  return {kind: "live", revision: body.revision, name: typeof body.name === "string" ? body.name : ""};
}

const refusal = (status: number, body: Answer["body"]) =>
  `The project storage server answered with error ${status}${typeof body.message === "string" ? `: ${body.message}` : "."}`;

// A saved board's new head, or what went wrong, in words for the agent.
type Put = {kind: "saved"; revision: number} | {kind: "conflict"; revision?: number} | {kind: "error"; message: string};

async function put(base: string, id: string, name: string, project: unknown, baseRevision: number): Promise<Put> {
  // The project as held, untouched: the server stores what it's sent.
  const text = JSON.stringify({name, project, baseRevision});
  const {status, body} = await ask(base, "PUT", id, text);
  if (status === 200 && typeof body.revision === "number") return {kind: "saved", revision: body.revision};
  if (status === 409) return {kind: "conflict", revision: typeof body.revision === "number" ? body.revision : undefined};
  if (status === 413) {
    return {
      kind: "error",
      message: `The project is too big for the storage server: it takes at most 6 MiB and this file is ${(new TextEncoder().encode(text).length / 1024 / 1024).toFixed(1)} MiB.`,
    };
  }
  return {kind: "error", message: refusal(status, body)};
}

const newServerId = () => `mcp-${Array.from(crypto.getRandomValues(new Uint8Array(12)), b => (b % 36).toString(36)).join("")}`;

export function registerServerStorageTool(server: McpServer, baseUrl: string) {
  const base = baseUrl.trim().replace(/\/+$/, "");
  server.registerTool("save_to_server", {
    title: "Save to the editor's project list",
    description: [
      "Saves the project into the user's project storage server, so it shows up in their editor's project list (File > Projects) within about a minute, or when the editor tab is next focused, ready to open and keep working on. Use it to hand over a board for good, or to let them pick it up in their own editor without a link.",
      "Returns serverId. Calling again with the same projectId updates that same project (an earlier version stays in the editor's File > Restore Earlier Version), and saves nothing new if nothing changed; pass serverId to update a project saved before, e.g. from another conversation.",
      "Errors in the board don't stop the save (the user can open and fix it); the reply counts them.",
    ].join(" "),
    inputSchema: {
      projectId: projectIdInput,
      project: projectInput,
      name: z.string().optional().describe(`The project's name in the editor's list, at most ${MAX_NAME_LENGTH} characters. Defaults to the name the project has here, else "${DEFAULT_NAME}" (an update keeps the name it has on the server).`),
      serverId: z.string().optional().describe("Update the project saved earlier under this serverId instead of making a new one. Defaults to the one this projectId was last saved under."),
    },
    annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false},
  }, async ({project, projectId, name, serverId}) => {
    const from = await projectSource({project, projectId});
    if ("error" in from) return failure(from.error);
    const given = name?.trim();
    if (given !== undefined && (!given || given.length > MAX_NAME_LENGTH)) {
      return failure(`\`name\` must be 1 to ${MAX_NAME_LENGTH} characters.`);
    }
    const explicit = serverId?.trim() || undefined;
    const wanted = explicit ?? from.held?.serverId;
    const file = from.held?.project ?? from.raw;
    const errors = validateLayout(file).problems.filter(problem => problem.severity === "error").length;

    try {
      const nameFor = (head?: Head & {kind: "live"}) =>
        given ?? from.held?.name?.trim().slice(0, MAX_NAME_LENGTH) ?? head?.name ?? DEFAULT_NAME;
      let id = wanted ?? newServerId();
      let saved: "new" | "updated" | "unchanged" = "new";
      let name = nameFor();
      let result: Put | undefined;
      if (wanted) {
        // An update goes over the head it was made from; someone saving in between gets one retry.
        let head: Head = {kind: "missing"};
        for (let attempt = 0; attempt < 2; attempt++) {
          head = await headOf(base, wanted);
          if (head.kind !== "live") break;
          name = nameFor(head);
          result = await put(base, wanted, name, file, head.revision);
          if (result.kind !== "conflict") {
            saved = result.kind === "saved" && result.revision === head.revision ? "unchanged" : "updated";
            break;
          }
        }
        if (head.kind !== "live") {
          if (explicit) {
            return failure(head.kind === "deleted"
              ? `The project "${wanted}" was deleted on the storage server, and a deleted project stays deleted. Call again without serverId to save this board as a new project.`
              : `The storage server has no project "${wanted}" (it was never saved there). Call again without serverId to save this board as a new project.`);
          }
          // What this projectId was last saved as has gone: a new project is the way on.
          id = newServerId();
          name = nameFor();
          result = undefined;
        }
      }
      result ??= await put(base, id, name, file, 0);
      if (result.kind === "conflict") {
        return failure(`Someone else saved "${id}" at the same moment${result.revision ? ` (it's at revision ${result.revision} now)` : ""}, twice in a row. Call again to save this board over it.`);
      }
      if (result.kind === "error") return failure(result.message);
      if (from.held) {
        from.held.serverId = id;
        if (given) from.held.name = given;
        await saveHeldProject(from.held);
      }
      return reply({
        serverId: id, name, revision: result.revision, saved,
        ...(errors ? {check: `The board has ${errors} error${errors === 1 ? "" : "s"} (validate_project lists them); it was saved anyway.`} : {}),
        note: WHERE,
      });
    } catch (err) {
      return failure(err instanceof Unreachable ? err.message : `It couldn't be saved: ${errorMessage(err)}`);
    }
  });
}

