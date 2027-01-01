import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../src/server.ts";

/** A small valid project file; the server only wants an object with a board. */
export function sampleProject(extra = {}) {
  return {
    version: 3,
    board: { width: 10, height: 8, type: "perfboard" },
    ...extra,
  };
}

/**
 * Starts the real server on an ephemeral port over a database file in a temp directory
 * (`dir`, kept between `restart()`s), with a way to call it.
 */
export async function startTestServer({ dir, now, basePath } = {}) {
  const ownDir = dir ?? mkdtempSync(join(tmpdir(), "perfboard-server-"));
  const file = join(ownDir, "projects.sqlite");
  const lines = [];
  let running = await startServer({
    port: 0,
    host: "127.0.0.1",
    file,
    now,
    basePath,
    log: (line) => lines.push(line),
  });

  const test = {
    dir: ownDir,
    file,
    lines,
    get store() {
      return running.store;
    },
    get url() {
      return `http://127.0.0.1:${running.port}${basePath ?? ""}`;
    },
    /** Calls the API; the body is sent as JSON unless `raw` is given. */
    async call(method, path, { body, raw, headers = {} } = {}) {
      const init = { method, headers: { ...headers } };
      if (body !== undefined) {
        init.body = JSON.stringify(body);
        init.headers["Content-Type"] ??= "application/json";
      }
      if (raw !== undefined) init.body = raw;
      const response = await fetch(`${test.url}${path}`, init);
      const text = await response.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
      return { status: response.status, headers: response.headers, text, json };
    },
    put(id, body, headers) {
      return test.call("PUT", `/projects/${id}`, { body, headers });
    },
    async restart() {
      await running.close();
      running = await startServer({
        port: 0,
        host: "127.0.0.1",
        file,
        now,
        basePath,
        log: (line) => lines.push(line),
      });
    },
    async close({ keepFiles = false } = {}) {
      await running.close();
      if (!keepFiles && dir === undefined)
        rmSync(ownDir, { recursive: true, force: true });
    },
  };
  return test;
}
