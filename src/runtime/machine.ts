import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Endpoint } from "../types.ts";
import { render } from "../spec/load.ts";
import { DOWN_TIMEOUT_MS, LIST_TIMEOUT_MS, UP_TIMEOUT_MS, labDir, labName, mustSucceed, ownedIds, renderVars, type RuntimeProvider } from "./index.ts";

const orb = (ep: Endpoint) => {
  if (!ep.bins.orb) throw new Error("orb CLI not found");
  return ep.bins.orb;
};

/** Why machine labs cannot run on this endpoint, or undefined when they can. */
export function machineRefusal(ep: Endpoint): string | undefined {
  if (ep.kind !== "orbstack") return `machine labs need OrbStack; the detected Docker engine is ${ep.kind}`;
  if (!ep.machinesAllowed) return "machine labs are disabled while OrbStack exposes machine ports to LAN (orb config set machines.expose_ports_to_lan false)";
  return undefined;
}

export const machineProvider: RuntimeProvider = {
  async up(ep, lab, signal) {
    const refused = machineRefusal(ep);
    if (refused) throw new Error(refused);
    const name = labName(lab.labId);
    const { memMiB, cpus, diskMiB } = lab.template.footprint;
    const argv = ["create", "--memory", `${memMiB}M`, "--cpus", String(Math.max(1, Math.ceil(cpus))), "--disk", `${Math.ceil(diskMiB / 1024)}G`];
    if (lab.template.cloudInit) {
      const file = join(labDir(ep, lab.labId), "cloud-init.yaml");
      writeFileSync(file, render(readFileSync(join(lab.templateDir, lab.template.cloudInit), "utf8"), renderVars(lab)), { mode: 0o600 });
      argv.push("-c", file);
    }
    mustSucceed(await ep.exec(orb(ep), [...argv, "ubuntu", name], { timeoutMs: UP_TIMEOUT_MS, signal }), "orb create");
    return { labId: lab.labId, runtime: "machine", shellTarget: name, ports: [] };
  },

  async run(ep, handle, cmd, opts) {
    if ("kubectl" in cmd) throw new Error("kubectl commands are not supported by machine labs");
    if (!/^[a-z_][a-z0-9_-]*$/.test(cmd.in)) throw new Error(`invalid machine user ${JSON.stringify(cmd.in)}`);
    return ep.exec(orb(ep), ["run", "-m", labName(handle.labId), "-u", cmd.in, ...cmd.argv], opts);
  },

  async down(ep, labId) {
    labName(labId);
    // OrbStack may be installed but not the selected engine; orb commands could start its VM.
    if (ep.kind !== "orbstack") return;
    mustSucceed(await ep.exec(orb(ep), ["delete", "-f", labName(labId)], { timeoutMs: DOWN_TIMEOUT_MS }), "orb delete", /machine not found/i);
  },

  async listOwned(ep) {
    if (ep.kind !== "orbstack") return [];
    const r = mustSucceed(await ep.exec(orb(ep), ["list", "-f", "json"], { timeoutMs: LIST_TIMEOUT_MS }), "orb list");
    return ownedIds((JSON.parse(r.stdout || "[]") as { name?: unknown }[]).map((m) => m?.name));
  },
};
