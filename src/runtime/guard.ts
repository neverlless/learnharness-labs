import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parse } from "yaml";
import type { EngineKind, EngineSetting, Endpoint, Exec } from "../types.ts";
import { createExec } from "./exec.ts";

export class GuardError extends Error {
  constructor(public reasons: string[]) {
    super(`Docker engine guard refused: ${reasons.join("; ")}`);
    this.name = "GuardError";
  }
}

type Bins = Endpoint["bins"];
const BIN_NAMES = ["docker", "kubectl", "k3d", "orb"] as const;
const TIMEOUT_MS = 15000;
export const NO_ENGINE = "No local Docker engine found. Install OrbStack, Docker Desktop, Colima or Rancher Desktop.";

/** Absolute paths only: the plugin host's PATH is not trusted (it may lack homebrew entirely). */
export function resolveBins(home: string, exists: (p: string) => boolean = existsSync): Bins & { missing: string[] } {
  const dirs = [join(home, ".orbstack/bin"), "/opt/homebrew/bin", "/usr/local/bin", join(home, ".rd/bin"), "/usr/bin"];
  const bins: Partial<Bins> = {};
  const missing: string[] = [];
  for (const name of BIN_NAMES) {
    const found = dirs.map((d) => join(d, name)).find(exists);
    if (found) bins[name] = found;
    else missing.push(name);
  }
  // docker may be missing; createEndpoint refuses it, so "" is never executed.
  return { ...bins, docker: bins.docker ?? "", missing };
}

/** The Exec an endpoint should use: PATH = dirs of resolved bins + /usr/bin:/bin, no ambient env (DOCKER_HOST, DOCKER_CONTEXT, KUBECONFIG). */
export function cleanExec(bins: Bins, home: string): Exec {
  const dirs = [...new Set(Object.values(bins).filter((b): b is string => !!b).map(dirname)), "/usr/bin", "/bin"];
  return createExec({ PATH: dirs.join(":"), HOME: home, LANG: "C.UTF-8" });
}

/** Well-known local engine sockets, in detection order. Ambient DOCKER_HOST/DOCKER_CONTEXT are deliberately not consulted. */
export function candidateSockets(home: string, env: Record<string, string | undefined> = {}): string[] {
  return [
    join(home, ".orbstack/run/docker.sock"),
    join(home, ".docker/run/docker.sock"),
    join(home, ".docker/desktop/docker.sock"),
    join(home, ".colima/default/docker.sock"),
    join(home, ".colima/docker.sock"),
    join(home, ".rd/docker.sock"),
    "/var/run/docker.sock",
    ...(env.XDG_RUNTIME_DIR && isAbsolute(env.XDG_RUNTIME_DIR) ? [join(env.XDG_RUNTIME_DIR, "docker.sock")] : []),
  ];
}

/** Engine kind from `docker info` JSON. */
export function identifyEngine(info: { Name?: unknown; OperatingSystem?: unknown }): EngineKind {
  const name = String(info.Name ?? "");
  const os = String(info.OperatingSystem ?? "");
  if (name === "orbstack" || os === "OrbStack") return "orbstack";
  if (os === "Docker Desktop") return "docker-desktop";
  if (name === "colima" || name.startsWith("colima-")) return "colima";
  if (name === "lima-rancher-desktop") return "rancher-desktop";
  return "docker";
}

/** "" or a unix:///absolute/path socket; returns the path. Refuses tcp://, ssh://, npipe:// and anything else. */
export function parseSocketSetting(s: string): string | undefined {
  if (!s) return undefined;
  const path = s.startsWith("unix://") ? s.slice("unix://".length) : "";
  if (!isAbsolute(path)) throw new GuardError([`dockerSocket must be a unix:///absolute/path socket, got ${JSON.stringify(s)}`]);
  return path;
}

export interface EngineOptions { engine?: EngineSetting; dockerSocket?: string; env?: Record<string, string | undefined>; exists?: (p: string) => boolean }
export interface Engine { kind: EngineKind; socket: string; memTotalMiB: number }

/** First reachable engine socket that matches the `engine` setting, verified with `docker -H unix://<sock> info`. */
export async function detectEngine(exec: Exec, docker: string, home: string, o: EngineOptions = {}): Promise<Engine> {
  const want = o.engine ?? "auto";
  const exists = o.exists ?? existsSync;
  const override = parseSocketSetting(o.dockerSocket ?? "");
  const socks = override ? [override] : candidateSockets(home, o.env).filter(exists);
  const tried: string[] = [];
  for (const socket of [...new Set(socks)]) {
    const r = await exec(docker, ["-H", `unix://${socket}`, "info", "--format", "{{json .}}"], { timeoutMs: TIMEOUT_MS });
    let info: { Name?: unknown; OperatingSystem?: unknown; MemTotal?: unknown } | undefined;
    try { info = r.code === 0 ? JSON.parse(r.stdout) : undefined; } catch { /* reported below */ }
    if (!info) { tried.push(`${socket}: ${(r.stderr.trim() || r.stdout.trim() || `exit ${r.code}`).slice(0, 200)}`); continue; }
    const kind = identifyEngine(info);
    if (want !== "auto" && kind !== want) { tried.push(`${socket}: is ${kind}, not ${want}`); continue; }
    return { kind, socket, memTotalMiB: Math.floor(Number(info.MemTotal) / 1048576) || 0 };
  }
  throw new GuardError([want === "auto" ? NO_ENGINE : `No running ${want} Docker engine found.`, ...tried]);
}

/** `exec` should come from cleanExec(); it is used for detection and becomes endpoint.exec. */
export async function createEndpoint(exec: Exec, home: string, labsDir: string, o: EngineOptions = {}): Promise<Endpoint> {
  const { missing: _m, ...bins } = resolveBins(home, o.exists);
  if (!bins.docker) throw new GuardError([`docker CLI not found in ~/.orbstack/bin, /opt/homebrew/bin, /usr/local/bin, ~/.rd/bin or /usr/bin. ${NO_ENGINE}`]);
  const engine = await detectEngine(exec, bins.docker, home, o);
  // Fail closed: unknown LAN exposure counts as exposed.
  let lanExposed = true;
  if (engine.kind === "orbstack" && bins.orb) {
    const r = await exec(bins.orb, ["config", "show"], { timeoutMs: TIMEOUT_MS });
    const m = r.code === 0 ? /^machines\.expose_ports_to_lan:\s*(\S+)/m.exec(r.stdout) : null;
    if (m) lanExposed = m[1] !== "false";
  }
  return {
    kind: engine.kind, socket: engine.socket, memTotalMiB: engine.memTotalMiB, bins, dockerArgs: ["-H", `unix://${engine.socket}`],
    machinesAllowed: engine.kind === "orbstack" && !lanExposed && !!bins.orb, labsDir, exec,
  };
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
