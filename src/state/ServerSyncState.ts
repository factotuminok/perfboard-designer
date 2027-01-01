// How the projects of this browser stand with the editor's own server, when it has one
// (src/features/server/). The server is an extra: the editor works from this browser's storage
// whatever these say.

// "off": no server, or nobody signed in to one with accounts. "signed-out": the session ended by
// itself, changes wait here. "idle": every change has reached it. "syncing": sending or fetching, or a
// change waiting to be sent. "offline": it couldn't be reached, changes wait here. "error": it
// answered with a problem. "conflict-kept": changed here and elsewhere since they were in step, both
// kept.
export type ServerSyncStatus = "off" | "signed-out" | "idle" | "syncing" | "offline" | "conflict-kept" | "error";

export class ServerSyncState {
  static status: ServerSyncStatus = "off";
  // When the server last heard every change, in ms since the epoch.
  static syncedAt?: number;
  // Why the last attempt didn't work, until one does.
  static problem?: string;
  // The projects whose latest version the server has, as of the last time anything was sent.
  static inStep = new Set<string>();
  // The projects still blank with the default name, which aren't sent (features/server/blank-project.ts).
  static blank = new Set<string>();
  // The projects a conflict kept a second version of, until the user has seen them.
  static keptBoth: string[] = [];
}
