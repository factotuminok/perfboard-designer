/**
 * The headers deploy/nginx.conf serves the editor with, asked of a real nginx: the one on PATH
 * (as on CI's runners), else the deploy image if podman already has it; skipped without either.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const IMAGE = "docker.io/nginxinc/nginx-unprivileged:1.30-alpine";
const PORT = 18000 + (process.pid % 2000);

const works = (command, args) => {
  try {
    execFileSync(command, args, { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};
const runner = works("nginx", ["-v"])
  ? "nginx"
  : works("podman", ["image", "exists", IMAGE]) && "podman";

/** Starts nginx on the deploy's configuration over `root`; the answer stops it. */
function startNginx(dir, root) {
  const conf = readFileSync(
    join(import.meta.dirname, "../../deploy/nginx.conf"),
    "utf8"
  );
  const server = join(dir, "default.conf");
  if (runner === "podman") {
    writeFileSync(server, conf);
    const id = execFileSync("podman", [
      "run",
      "--detach",
      "--rm",
      `--publish=127.0.0.1:${PORT}:8080`,
      `--volume=${server}:/etc/nginx/conf.d/default.conf:ro,Z`,
      `--volume=${root}:/usr/share/nginx/html:ro,Z`,
      IMAGE,
    ])
      .toString()
      .trim();
    return () => works("podman", ["rm", "--force", "--time=0", id]);
  }
  writeFileSync(
    server,
    conf
      .replace("listen 8080;", `listen 127.0.0.1:${PORT};`)
      .replace("/usr/share/nginx/html", root)
  );
  const main = join(dir, "nginx.conf");
  writeFileSync(
    main,
    `daemon off; error_log stderr; pid ${dir}/nginx.pid;
     events {}
     http {
       access_log off; default_type text/html;
       client_body_temp_path ${dir}/body; proxy_temp_path ${dir}/proxy;
       fastcgi_temp_path ${dir}/fastcgi; uwsgi_temp_path ${dir}/uwsgi;
       scgi_temp_path ${dir}/scgi;
       include ${server};
     }`
  );
  const child = spawn("nginx", ["-c", main, "-p", dir], { stdio: "ignore" });
  return () => child.kill();
}

test(
  "the editor can't be framed by another site, and the embed can",
  { skip: !runner && "no nginx, and podman doesn't have the deploy image" },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "perfboard-nginx-"));
    const root = join(dir, "html");
    for (const page of ["", "app", "embed", "view"]) {
      mkdirSync(join(root, page), { recursive: true });
      writeFileSync(join(root, page, "index.html"), "page");
    }
    // The container's nginx is another user.
    chmodSync(dir, 0o755);
    const stop = startNginx(dir, root);
    try {
      const base = `http://127.0.0.1:${PORT}`;
      let up = false;
      for (let n = 0; n < 50 && !up; n++) {
        up = await fetch(`${base}/healthz`).then(
          (response) => response.ok,
          () => false
        );
        if (!up) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.ok(up, "nginx didn't start");
      const headers = async (path) => {
        const response = await fetch(`${base}${path}`);
        assert.equal(response.status, 200, path);
        return [
          response.headers.get("content-security-policy"),
          response.headers.get("x-content-type-options"),
        ];
      };
      for (const path of ["/app", "/app/", "/app/index.html", "/%61pp/?a=1"])
        assert.deepEqual(
          await headers(path),
          ["frame-ancestors 'self'", "nosniff"],
          path
        );
      for (const path of ["/", "/embed/", "/view/"])
        assert.deepEqual(await headers(path), [null, "nosniff"], path);
    } finally {
      stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }
);
