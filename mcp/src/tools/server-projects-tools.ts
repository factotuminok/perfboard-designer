import type {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import {ProjectFileError, readProjectFile} from "../editor";
import {holdProject, previewLink} from "../project-handles";
import {failure, reply} from "../reply";
import {errorMessage} from "../text";
import {ask, isoTime, projectPath, refusal, Refused, sizeKB, StorageServer, Unreachable} from "./server-storage-api";

// list_server_projects, load_from_server and server_project_history: what the project storage
// server holds (server/, its HTTP API v1), read so an agent can open the boards the user drew in
// the editor, or an earlier version of one. They only ever GET: save_to_server is the one that
// writes. Offered where PERFBOARD_SERVER_URL is set, also to a read-only API key (`canSave` false),
// which save_to_server isn't.

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

// Ids of what agents saved (save_to_server); everything else came from an editor.
const AGENT_ID = /^mcp-/;

// What the server keeps of a project's earlier versions, as its retention policy says (server/README.md).
const RETENTION = "The server keeps the newest 20 versions, then one per hour for 48 hours and one per day for 30 days.";

const readOnly = {readOnlyHint: true, destructiveHint: false, openWorldHint: false};

const noProject = (serverId: string) => `There's no saved project "${serverId}" on the storage server: list_server_projects lists what it has.`;
const WAS_DELETED = "That project was deleted in the editor, so it can't be opened. server_project_history lists its earlier versions for a while; load_from_server opens one of them with its `revision`.";

// A server answering with something other than what the API says.
const unexpected = (status: number, body: Parameters<typeof refusal>[1]) => new Refused(refusal(status, body));

interface Summary {
  id: string;
  name: string;
  revision: number;
  updatedAt: number;
  deleted: boolean;
  size: number;
}

const isSummary = (item: unknown): item is Summary => {
  const entry = item as Partial<Summary> | null;
  return !!entry && typeof entry === "object" && typeof entry.id === "string" && typeof entry.revision === "number";
};

export function registerServerProjectTools(server: McpServer, storage: StorageServer, canSave: boolean) {
  // The server's whole list, most recently changed first, tombstones included.
  async function listed(): Promise<Summary[]> {
    const {status, body} = await ask(storage, "GET", "/projects");
    if (status !== 200 || !Array.isArray(body.projects)) throw unexpected(status, body);
    return body.projects.filter(isSummary);
  }

  const fail = (err: unknown) =>
    failure(err instanceof Unreachable || err instanceof Refused || err instanceof ProjectFileError ? err.message : `It couldn't be done: ${errorMessage(err)}`);

  server.registerTool("list_server_projects", {
    title: "List the editor's saved projects",
    description: [
      "Lists the projects on the user's project storage server, most recently changed first: the boards they drew in the editor (source \"editor\") and the ones agents saved with save_to_server (source \"agent\").",
      "Open one with load_from_server, using its serverId. query keeps only names containing that text (any case); deleted projects are left out unless includeDeleted is true. Nothing is changed.",
    ].join(" "),
    inputSchema: {
      query: z.string().optional().describe("Only projects whose name contains this text, in any case."),
      includeDeleted: z.boolean().optional().describe("Also list projects deleted in the editor (they can't be opened, but their earlier versions may be). Defaults to false."),
      limit: z.number().int().min(1).max(MAX_LIMIT).optional().describe(`At most this many projects, the most recently changed. Defaults to ${DEFAULT_LIMIT}, at most ${MAX_LIMIT}.`),
    },
    annotations: readOnly,
  }, async ({query, includeDeleted, limit}) => {
    try {
      const wanted = query?.trim().toLowerCase();
      const matching = (await listed()).filter(item =>
        (includeDeleted || !item.deleted) && (!wanted || String(item.name ?? "").toLowerCase().includes(wanted)));
      const cap = limit ?? DEFAULT_LIMIT;
      const shown = matching.slice(0, cap);
      return reply({
        projects: shown.map(item => ({
          serverId: item.id,
          name: item.name,
          revision: item.revision,
          updatedAt: isoTime(item.updatedAt),
          sizeKB: sizeKB(item.size),
          ...(item.deleted ? {deleted: true} : {}),
          source: AGENT_ID.test(item.id) ? "agent" : "editor",
        })),
        total: matching.length,
        shown: shown.length,
        ...(shown.length < matching.length
          ? {note: `Only the ${shown.length} most recently changed of ${matching.length} are shown: narrow it with query, or raise limit (at most ${MAX_LIMIT}).`}
          : matching.length === 0 ? {note: "Nothing matches."} : {}),
      });
    } catch (err) {
      return fail(err);
    }
  });

  server.registerTool("load_from_server", {
    title: "Open a saved project to work on it",
    description: [
      "Opens a project from the user's project storage server (serverId from list_server_projects) as a project kept here under a new projectId, read like read_share_link reads a link: change it with edit_project. The server's copy isn't touched.",
      canSave
        ? "save_to_server with that projectId then updates this same server project, unless it changed on the server meanwhile (then nothing is saved and the reply says so). Pass revision (from server_project_history) to open an earlier version instead of the current one: saving it puts it back as the newest."
        : "The API key is read-only, so nothing can be saved back. Pass revision (from server_project_history) to open an earlier version instead of the current one.",
      "Returns the project file, its name, and the revision opened next to the current head. skipped counts entries of the file this reader couldn't keep.",
    ].join(" "),
    inputSchema: {
      serverId: z.string().describe("The project's id on the storage server, from list_server_projects."),
      revision: z.number().int().min(1).optional().describe("An earlier revision of the project, from server_project_history. Defaults to the current one."),
    },
    annotations: readOnly,
  }, async ({serverId, revision}) => {
    const id = serverId.trim();
    if (!id) return failure("Give the serverId of the project: list_server_projects lists them.");
    try {
      const head = await ask(storage, "GET", projectPath(id));
      if (head.status === 404) return failure(noProject(id));
      const deleted = head.status === 410;
      if (!deleted && (head.status !== 200 || typeof head.body.revision !== "number")) throw unexpected(head.status, head.body);
      if (deleted && revision === undefined) return failure(WAS_DELETED);

      // The version asked for: the head as it came, or an earlier one of its own.
      const current = deleted ? undefined : head.body.revision;
      let source = head;
      if (revision !== undefined && revision !== current) {
        if (current !== undefined && revision > current) {
          return failure(`There's no revision ${revision} of "${id}": the newest is ${current}. server_project_history lists them.`);
        }
        source = await ask(storage, "GET", `${projectPath(id)}/revisions/${revision}`);
        if (source.status === 404) return failure("That revision is no longer kept: server_project_history lists what is.");
        if (source.status !== 200) throw unexpected(source.status, source.body);
      }
      const loaded = deleted ? revision! : source.body.revision ?? current!;
      const {project, skipped} = readProjectFile(source.body.project);
      const name = (deleted ? source.body.name : head.body.name)?.toString().trim() || undefined;
      // A deleted project's copy is a new project when it's saved, which save_to_server does by itself.
      // The head is what a save may replace, also of an earlier version, which is opened to put it back.
      const held = await holdProject(project, {...(name ? {name} : {}), ...(deleted ? {} : {serverId: id, serverRevision: current})});

      const older = current !== undefined && loaded !== current;
      const what = deleted
        ? `This is revision ${loaded} of a project that was deleted in the editor.`
        : older ? `This is revision ${loaded} of ${current}.` : `This is the current version (revision ${loaded}).`;
      const then = !canSave
        ? "The API key is read-only, so it can't be saved back to the server."
        : deleted
          ? "Saving it with save_to_server makes a new project."
          : older
            ? "Saving it with save_to_server puts it back as the newest version (the later versions stay in the history)."
            : "Saving it with save_to_server updates this server project, unless it changes there in the meantime: then nothing is saved and you're told.";
      const note = `${what} ${then}`;
      return reply({
        projectId: held.id, ...await previewLink(held), serverId: id, ...(name ? {name} : {}),
        revision: loaded, loadedRevision: loaded, ...(current !== undefined ? {head: current} : {}),
        ...(skipped ? {skipped} : {}), note, project,
      });
    } catch (err) {
      return fail(err);
    }
  });

  server.registerTool("server_project_history", {
    title: "Earlier versions of a saved project",
    description: [
      "Lists the versions the project storage server keeps of one saved project (serverId from list_server_projects), newest first, with when each was saved and its size.",
      "Open one with load_from_server's revision. A deleted project's earlier versions are listed too, for a while. Nothing is changed.",
    ].join(" "),
    inputSchema: {
      serverId: z.string().describe("The project's id on the storage server, from list_server_projects."),
    },
    annotations: readOnly,
  }, async ({serverId}) => {
    const id = serverId.trim();
    if (!id) return failure("Give the serverId of the project: list_server_projects lists them.");
    try {
      const {status, body} = await ask(storage, "GET", `${projectPath(id)}/revisions`);
      if (status === 404) return failure(noProject(id));
      if (status !== 200 || !Array.isArray(body.revisions)) throw unexpected(status, body);
      const entry = (await listed()).find(item => item.id === id);
      if (!entry) return failure(noProject(id));
      const revisions = (body.revisions as {revision: number; name: string; updatedAt: number; size: number}[]);
      // A deleted project's head is its deletion, which has no version of its own: its newest is the last one saved.
      const head = entry.deleted ? revisions[0]?.revision : entry.revision;
      return reply({
        serverId: id,
        name: entry.name,
        ...(entry.deleted ? {deleted: true} : {}),
        head,
        revisions: revisions.map(item => ({
          revision: item.revision,
          name: item.name,
          updatedAt: isoTime(item.updatedAt),
          sizeKB: sizeKB(item.size),
          current: !entry.deleted && item.revision === head,
        })),
        note: [
          entry.deleted
            ? `This project was deleted in the editor (at revision ${entry.revision}); its earlier versions are kept for 90 days after that. load_from_server opens one of them as a copy, and saving it makes a new project.`
            : "Load one with load_from_server's revision.",
          RETENTION,
        ].join(" "),
      });
    } catch (err) {
      return fail(err);
    }
  });
}
