import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readdirSync, readFileSync} from "node:fs";
import {after, test} from "node:test";
import {createServer} from "vite";

const vite = await createServer({configFile: false, server: {middlewareMode: true, hmr: false, watch: {ignored: "**/*"}}, optimizeDeps: {disabled: true}});
after(() => vite.close());
const {buildSteps} = await vite.ssrLoadModule("/src/project-file/build-order.ts");
const {readProjectFile} = await vite.ssrLoadModule("/src/project-file/read-project-file.ts");

const golden = JSON.parse(readFileSync(new URL("./fixtures/build-steps-golden.json", import.meta.url), "utf8"));
const examples = new URL("../examples/", import.meta.url);

// A part's identity is a fresh UUID when an example doesn't carry one, so it isn't part of what's held.
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const digest = steps => createHash("sha256")
  .update(JSON.stringify(steps, (_key, value) => typeof value === "string" ? value.replace(UUID, "<uuid>") : value)).digest("hex");

// The build guide's steps for every example, as they were before the PCB's own build order joined the planner:
// a change to the order of a perfboard, stripboard or breadboard build is a decision, not a side effect.
test("every example's build steps are the ones the fixture holds", () => {
  const names = readdirSync(examples).filter(name => name.endsWith(".json") && name !== "index.json").sort();
  assert.deepEqual(names, Object.keys(golden).sort());
  for (const name of names) {
    const {project} = readProjectFile(JSON.parse(readFileSync(new URL(name, examples), "utf8")));
    assert.equal(digest(buildSteps(project)), golden[name], `${name}: build steps changed`);
  }
});
