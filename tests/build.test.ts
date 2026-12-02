import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "..");

test("build emits loadable package", () => {
  execFileSync("npm", ["run", "build"], { cwd: root, stdio: "pipe" });
  const dist = path.join(root, "dist");
  assert.equal(JSON.parse(readFileSync(path.join(dist, "manifest.json"), "utf8")).id, "orbstack-labs");
  assert.ok(existsSync(path.join(dist, "main.js")));
  assert.ok(existsSync(path.join(dist, "backend.cjs")));
  const backend = createRequire(import.meta.url)(path.join(dist, "backend.cjs"));
  assert.equal(typeof backend.activate, "function");
  assert.ok(!readFileSync(path.join(dist, "backend.cjs"), "utf8").includes("ci-endpoint"));
  const licenses = readFileSync(path.join(dist, "THIRD-PARTY-LICENSES.txt"), "utf8");
  for (const pkg of ["yaml@", "typebox@"]) assert.ok(licenses.includes(pkg), `backend dependency ${pkg} missing from THIRD-PARTY-LICENSES.txt`);
});
