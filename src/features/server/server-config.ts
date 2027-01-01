// Where this editor's own server is, if it has one: the self-hosted copy that keeps every project
// and its earlier revisions (server/, docs in ARCHITECTURE.md). PERFBOARD_SERVER_URL when the editor
// is built or run (vite.config.ts), e.g. `/api` beside the editor or `http://localhost:8081`.
// Empty or `off` (the default) means the editor has no server at all: no requests, no UI.
const configured = __PERFBOARD_SERVER_URL__.trim();

export const SERVER_URL: string | undefined = configured === "" || configured.toLowerCase() === "off" ? undefined : configured.replace(/\/+$/, "");

// Whether this editor keeps its projects on a server too.
export const SERVER_SYNC = SERVER_URL !== undefined;
