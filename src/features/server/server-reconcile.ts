import type {ServerEntry} from "./server-api";

// What to do with one project to bring this browser and the server into step. Pure: the sync
// (server-sync.ts) works out the three facts and does what this says.
//
//   here              the server's entry        last in step            → do
//   ------------------------------------------------------------------------------------------------
//   none              live                      (any)                   → import it as a project here
//   none              none or a tombstone       (any)                   → nothing
//   a project         none                      (any)                   → put it, from revision 0
//   a project         live                      never                   → keep both
//   a project         live, same revision       unchanged here          → nothing
//                                               changed here            → put over that revision
//   a project         live, newer revision      unchanged here          → replace it here
//                                               changed here            → keep both
//   a project         live, older revision      (the server is behind)  → put over the server's revision
//   a project         a tombstone               unchanged here, and
//                                               not older than the last
//                                               revision                → delete it here
//                                               otherwise               → revive it: put over the tombstone
//
// "Keep both": the server's version becomes a new project here, and this one goes over the head.
// A blank project with the default name (blank-project.ts) is left out of all of it: nothing is done
// with it, whatever the server holds, until it has something on it or a name of its own.

export interface LocalFacts {
  // The hash of the project's name and content as stored now (server-hash.ts).
  hash: string;
  // Blank and called by the default name.
  blank?: boolean;
}

export interface LastInStep {
  revision: number;
  hash: string;
}

export type Action =
  | {kind: "none"}
  | {kind: "import"}
  | {kind: "put"; baseRevision: number}
  | {kind: "pull"}
  | {kind: "keep-both"}
  | {kind: "delete-local"};

export function decide(local: LocalFacts | undefined, last: LastInStep | undefined, remote: ServerEntry | undefined): Action {
  if (!local) return remote && !remote.deleted ? {kind: "import"} : {kind: "none"};
  if (local.blank) return {kind: "none"};
  if (!remote) return {kind: "put", baseRevision: 0};
  const changed = !last || last.hash !== local.hash;
  if (remote.deleted) {
    if (last && !changed && remote.revision >= last.revision) return {kind: "delete-local"};
    return {kind: "put", baseRevision: remote.revision};
  }
  if (!last) return {kind: "keep-both"};
  if (remote.revision === last.revision) return changed ? {kind: "put", baseRevision: remote.revision} : {kind: "none"};
  if (remote.revision > last.revision) return changed ? {kind: "keep-both"} : {kind: "pull"};
  return {kind: "put", baseRevision: remote.revision};
}
