// CI-only Endpoint factory for scripts/selftest.mjs. Never imported by src/: the plugin builds endpoints only through the OrbStack guard.
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

/** Absolute path of `name` on PATH (like `which`), or undefined. */
export function which(name, path = process.env.PATH ?? "") {
  for (const dir of path.split(delimiter).filter(Boolean)) {
    const p = join(dir, name);
    if (existsSync(p) && statSync(p).isFile()) return p;
  }
  return undefined;
}

/** Plain docker socket (no --context), machines off. `createExec` comes from dist/backend.cjs __selftest. */
export function createCiEndpoint(createExec, labsDir) {
  const docker = which("docker");
  if (!docker) throw new Error("docker not found on PATH");
  const bins = { docker, kubectl: which("kubectl"), k3d: which("k3d") };
  const exec = createExec({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: homedir(), LANG: "C.UTF-8" });
  return { kind: "ci", bins, dockerArgs: [], machinesAllowed: false, labsDir, exec };
}
