import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Cmd, Endpoint, ExecResult, LabHandle, RuntimeKind } from "../types.ts";
import type { LabTemplate } from "../spec/schema.ts";
import { imageVars } from "../spec/load.ts";
import { composeProvider } from "./compose.ts";
import { k3dProvider } from "./k3d.ts";
import { machineProvider } from "./machine.ts";

export interface LabContext { labId: string; chatId: string; template: LabTemplate; params: Record<string, string | number>; templateDir: string }
export interface RuntimeProvider {
  up(ep: Endpoint, lab: LabContext, signal: AbortSignal): Promise<LabHandle>;
  run(ep: Endpoint, handle: LabHandle, cmd: Cmd, opts: { timeoutMs: number; signal?: AbortSignal }): Promise<ExecResult>;
  down(ep: Endpoint, labId: string): Promise<void>;
  listOwned(ep: Endpoint): Promise<string[]>;
}

export const UP_TIMEOUT_MS = 300000;
export const DOWN_TIMEOUT_MS = 120000;
export const LIST_TIMEOUT_MS = 30000;

/** Every runtime object is named ll-<labId>; refuse anything else before it reaches argv. */
export function labName(labId: string): string {
  if (!/^[0-9a-f]{8}$/.test(labId)) throw new Error(`invalid labId ${JSON.stringify(labId)}`);
  return `ll-${labId}`;
}

/** labIds from runtime object names, ignoring everything not created by us. */
export function ownedIds(names: unknown[]): string[] {
  return [...new Set(names.flatMap((n) => (typeof n === "string" && /^ll-[0-9a-f]{8}$/.test(n) ? [n.slice(3)] : [])))];
}

/** Throws unless exit 0; `gone` matches the runtime's own "does not exist" message (idempotent down). */
export function mustSucceed(r: ExecResult, what: string, gone?: RegExp): ExecResult {
  if (r.code === 0) return r;
  const msg = (r.stderr.trim() || r.stdout.trim()).slice(0, 2000);
  if (gone && !r.timedOut && r.code !== null && gone.test(msg)) return r;
  throw new Error(`${what} failed${r.timedOut ? " (timed out)" : ""}: ${msg}`);
}

export const renderVars = (lab: LabContext) => ({ ...lab.params, ...imageVars(lab.template), labId: lab.labId });

export function providerFor(kind: RuntimeKind): RuntimeProvider {
  if (kind === "compose") return composeProvider;
  if (kind === "k3d") return k3dProvider();
  if (kind === "machine") return machineProvider;
  throw new Error(`unknown runtime ${String(kind)}`);
}

/** labsDir/<labId>/, created on demand. */
export function labDir(ep: Endpoint, labId: string): string {
  labName(labId);
  const dir = join(ep.labsDir, labId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
