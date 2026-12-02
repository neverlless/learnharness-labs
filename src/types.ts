export type RuntimeKind = "compose" | "k3d" | "machine";
export interface ExecOptions { timeoutMs: number; env?: Record<string, string>; signal?: AbortSignal; stdin?: string; maxOutputBytes?: number }
export interface ExecResult { code: number | null; stdout: string; stderr: string; timedOut: boolean; truncated: boolean }
export type Exec = (bin: string, argv: readonly string[], opts: ExecOptions) => Promise<ExecResult>;
export type EngineKind = "orbstack" | "docker-desktop" | "colima" | "rancher-desktop" | "docker";
export type EngineSetting = "auto" | EngineKind;
export interface Endpoint {
  kind: EngineKind;
  socket: string;                         // absolute path of the engine's unix socket
  memTotalMiB: number;                    // docker info MemTotal
  bins: { docker: string; kubectl?: string; k3d?: string; orb?: string };
  dockerArgs: readonly string[];          // ["-H", "unix://<socket>"]
  machinesAllowed: boolean;               // orbstack with LAN exposure off only
  labsDir: string;                        // <dataDirectory>/labs
  exec: Exec;
}
/** A template command: kubectl argv on host (k3d only) or argv inside the lab. */
export type Cmd = { kubectl: string[] } | { in: string; argv: string[] };
export interface LabHandle { labId: string; runtime: RuntimeKind; kubeconfig?: string; shellTarget: string; ports: { name: string; host: number }[] }
export interface Observation { id: string; ok: boolean; observed?: string; expected?: string; msg?: string; error?: string }
export interface CheckReport { labId: string; envBroken: boolean; notReady?: boolean; health: Observation[]; checks: Observation[]; firstFailure?: string }
export type LabState = "provisioning" | "ready" | "failed" | "tearing-down" | "gone";
export interface LabRecord { labId: string; chatId: string; problemId: string; template: string; templateVersion: number; params: Record<string, unknown>; runtime: RuntimeKind; state: LabState; error?: string; handle?: LabHandle; createdAt: number; lastActivityAt: number }
export interface Settings { memBudgetMiB: number; minFreeDiskGiB: number; idleTtlMin: number; teardownOnConclude: boolean; engine: EngineSetting; dockerSocket: string }
