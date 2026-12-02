import { statfs } from "node:fs/promises";
import os from "node:os";
import type { Endpoint, Settings } from "../types.ts";

/** assumedMachines: running machines without a memory limit, counted at UNLIMITED_MACHINE_ASSUMED_MIB each. */
export interface Usage { usedMiB: number; capMiB: number; freeDiskGiB: number; assumedMachines?: number }
export const HEADROOM_MIB = 1024;
export const UNLIMITED_MACHINE_ASSUMED_MIB = 2048;
const T = 15_000;
const UNITS: Record<string, number> = { b: 1 / 1048576, kb: 1000 / 1048576, kib: 1 / 1024, mb: 1e6 / 1048576, mib: 1, gb: 1e9 / 1048576, gib: 1024 };

/** "1.2GiB / 7.8GiB" or "11.16MiB" -> MiB of the first (used) figure. */
export function parseMemUsage(s: string): number {
  const m = /^\s*([\d.]+)\s*([A-Za-z]+)/.exec(s);
  const f = m ? UNITS[m[2]!.toLowerCase()] : undefined;
  if (!m || f === undefined) throw new Error(`unparseable MemUsage: ${s}`);
  return Number(m[1]) * f;
}

export function sumDockerStats(out: string): number {
  return out.split("\n").filter((l) => l.trim()).reduce((a, l) => a + parseMemUsage(JSON.parse(l).MemUsage), 0);
}

export function sumRunningMachines(out: string): { mib: number; assumed: number } {
  const list = JSON.parse(out) as { state?: string; config?: { memory_limit_mib?: number } }[];
  const limits = list.filter((m) => m.state === "running").map((m) => m.config?.memory_limit_mib || 0);
  const assumed = limits.filter((l) => l <= 0).length;
  return { mib: limits.reduce((a, l) => a + l, 0) + assumed * UNLIMITED_MACHINE_ASSUMED_MIB, assumed };
}

export async function measureUsage(ep: Endpoint, home: string = os.homedir()): Promise<Usage> {
  const st = await ep.exec(ep.bins.docker, [...ep.dockerArgs, "stats", "--no-stream", "--format", "{{json .}}"], { timeoutMs: T });
  if (st.code !== 0) throw new Error(`docker stats failed: ${st.stderr.trim()}`);
  let usedMiB = sumDockerStats(st.stdout);
  let capMiB: number;
  let assumedMachines = 0;
  if (ep.kind !== "orbstack") {
    capMiB = ep.memTotalMiB;
    if (!(capMiB > 0)) throw new Error("docker info reported no MemTotal; cannot measure the engine memory cap");
  } else {
    const orb = ep.bins.orb;
    if (!orb) throw new Error("orb binary not available; cannot measure OrbStack memory cap");
    const cfg = await ep.exec(orb, ["config", "get", "memory_mib"], { timeoutMs: T });
    capMiB = Number(cfg.stdout.trim());
    if (cfg.code !== 0 || !Number.isFinite(capMiB) || capMiB <= 0) throw new Error(`orb config get memory_mib failed: ${cfg.stderr.trim() || cfg.stdout.trim()}`);
    const ls = await ep.exec(orb, ["list", "-f", "json"], { timeoutMs: T });
    if (ls.code !== 0) throw new Error(`orb list failed: ${ls.stderr.trim()}`);
    const machines = sumRunningMachines(ls.stdout);
    usedMiB += machines.mib;
    assumedMachines = machines.assumed;
  }
  const d = await statfs(home);
  return { usedMiB: Math.round(usedMiB), capMiB, freeDiskGiB: (d.bavail * d.bsize) / 2 ** 30, assumedMachines };
}

export function admit(footprintMiB: number, u: Usage, s: Settings): { ok: true } | { ok: false; reason: string } {
  if (footprintMiB > s.memBudgetMiB) return { ok: false, reason: `needs ${footprintMiB} MiB, exceeds memory budget ${s.memBudgetMiB} MiB` };
  const avail = u.capMiB - u.usedMiB - HEADROOM_MIB;
  const assumed = u.assumedMachines ? ` (assumed for ${u.assumedMachines} unlimited machines: ${UNLIMITED_MACHINE_ASSUMED_MIB} MiB each)` : "";
  if (footprintMiB > avail) return { ok: false, reason: `needs ${footprintMiB} MiB, available ${avail} MiB (cap ${u.capMiB}, used ${u.usedMiB}${assumed}, headroom ${HEADROOM_MIB})` };
  if (u.freeDiskGiB < s.minFreeDiskGiB) return { ok: false, reason: `free disk ${u.freeDiskGiB.toFixed(1)} GiB is below required ${s.minFreeDiskGiB} GiB` };
  return { ok: true };
}
