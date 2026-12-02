import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parse } from "yaml";
import type { Endpoint, Exec } from "../types.ts";
import { createExec } from "./exec.ts";

export class GuardError extends Error {
  constructor(public reasons: string[]) {
    super(`OrbStack guard refused: ${reasons.join("; ")}`);
    this.name = "GuardError";
  }
}

type Bins = Endpoint["bins"];
const BIN_NAMES = ["docker", "kubectl", "k3d", "orb"] as const;
const DOCKER_ARGS = ["--context", "orbstack"] as const;
const TIMEOUT_MS = 15000;

/** Absolute paths only: the plugin host's PATH is not trusted (it may lack homebrew entirely). */
export function resolveBins(home: string, exists: (p: string) => boolean = existsSync): Bins & { missing: string[] } {
  const dirs = [join(home, ".orbstack/bin"), "/opt/homebrew/bin", "/usr/local/bin"];
  const bins: Partial<Bins> = {};
  const missing: string[] = [];
  for (const name of BIN_NAMES) {
    const found = dirs.map((d) => join(d, name)).find(exists);
    if (found) bins[name] = found;
    else missing.push(name);
  }
  // docker may be missing; preflight reports it, so "" is never executed.
  return { ...bins, docker: bins.docker ?? "", missing };
}

/** The Exec an OrbStack endpoint should use: PATH = dirs of resolved bins + /usr/bin:/bin, no ambient env. */
export function orbstackExec(bins: Bins, home: string): Exec {
  const dirs = [...new Set(Object.values(bins).filter((b): b is string => !!b).map(dirname)), "/usr/bin", "/bin"];
  return createExec({ PATH: dirs.join(":"), HOME: home, LANG: "C.UTF-8" });
}

export interface Preflight { ok: boolean; reasons: string[]; lanExposed: boolean; bins: Bins; missing: string[] }

export async function preflight(exec: Exec, home: string, exists?: (p: string) => boolean): Promise<Preflight> {
  const { missing, ...bins } = resolveBins(home, exists);
  const reasons: string[] = [];
  if (!bins.docker) {
    reasons.push("docker CLI not found in ~/.orbstack/bin, /opt/homebrew/bin or /usr/local/bin");
  } else {
    const r = await exec(bins.docker, [...DOCKER_ARGS, "info", "--format", "{{.Name}}"], { timeoutMs: TIMEOUT_MS });
    const name = r.stdout.trim();
    if (r.code !== 0 || name !== "orbstack") {
      reasons.push(`docker context "orbstack" must report engine name "orbstack", got ${JSON.stringify(name || r.stderr.trim())}`);
    }
  }
  // Fail closed: unknown LAN exposure counts as exposed.
  let lanExposed = true;
  if (bins.orb) {
    const r = await exec(bins.orb, ["config", "show"], { timeoutMs: TIMEOUT_MS });
    const m = r.code === 0 ? /^machines\.expose_ports_to_lan:\s*(\S+)/m.exec(r.stdout) : null;
    if (m) lanExposed = m[1] !== "false";
  }
  return { ok: reasons.length === 0, reasons, lanExposed, bins, missing };
}

/** `exec` should come from orbstackExec(); it is used for preflight and becomes endpoint.exec. */
export async function createOrbstackEndpoint(exec: Exec, home: string, labsDir: string, exists?: (p: string) => boolean): Promise<Endpoint> {
  const p = await preflight(exec, home, exists);
  if (!p.ok) throw new GuardError(p.reasons);
  return { kind: "orbstack", bins: p.bins, dockerArgs: DOCKER_ARGS, machinesAllowed: !p.lanExposed && !!p.bins.orb, labsDir, exec };
}

const LOCAL_HOSTS = new Set(["127.0.0.1", "0.0.0.0"]);

/** Refuse any kubeconfig outside labsDir or pointing at a non-loopback API server. */
export function assertLabKubeconfig(path: string, labsDir: string, readFile: (p: string) => string): void {
  const rel = relative(resolve(labsDir), resolve(path));
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new GuardError([`kubeconfig ${path} is outside ${labsDir}`]);
  let clusters: unknown;
  try {
    clusters = (parse(readFile(path)) as { clusters?: unknown } | null)?.clusters;
  } catch (e) {
    throw new GuardError([`kubeconfig ${path} unreadable: ${(e as Error).message}`]);
  }
  if (!Array.isArray(clusters) || clusters.length === 0) throw new GuardError([`kubeconfig ${path} has no clusters`]);
  const reasons: string[] = [];
  for (const c of clusters) {
    const server = (c as { cluster?: { server?: unknown } } | null)?.cluster?.server;
    let host = "";
    try { host = new URL(String(server)).hostname; } catch { /* reported below */ }
    if (!LOCAL_HOSTS.has(host)) reasons.push(`kubeconfig cluster server ${JSON.stringify(server)} is not 127.0.0.1/0.0.0.0`);
  }
  if (reasons.length) throw new GuardError(reasons);
}
