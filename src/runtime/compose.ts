import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import type { Endpoint } from "../types.ts";
import { render } from "../spec/load.ts";
import { DOWN_TIMEOUT_MS, LIST_TIMEOUT_MS, UP_TIMEOUT_MS, labDir, labName, mustSucceed, ownedIds, renderVars, type RuntimeProvider } from "./index.ts";

type Service = { labels?: Record<string, string> | string[]; deploy?: { resources?: { limits?: Record<string, unknown> } }; ports?: unknown[] };

const compose = (ep: Endpoint, labId: string, ...rest: string[]) => [...ep.dockerArgs, "compose", "-p", labName(labId), ...rest];
/** The rendered compose.yaml written by up, when it still exists (down falls back to the project name alone). */
const fileArgs = (ep: Endpoint, labId: string): string[] => {
  const file = join(ep.labsDir, labId, "compose.yaml");
  return existsSync(file) ? ["-f", file] : [];
};

export const composeProvider: RuntimeProvider = {
  async up(ep, lab, signal) {
    if (!lab.template.compose) throw new Error(`template ${lab.template.id} has no compose file`);
    const doc = render(parse(readFileSync(join(lab.templateDir, lab.template.compose), "utf8")), renderVars(lab)) as { services?: Record<string, Service> };
    const services = Object.entries(doc?.services ?? {});
    if (!services.length) throw new Error(`compose file ${lab.template.compose} has no services`);
    const mem = `${Math.floor(lab.template.footprint.memMiB / services.length)}M`;
    const ports: { name: string; host: number }[] = [];
    for (const [name, svc] of services) {
      const ours = { "io.lhlabs.lab": lab.labId, "io.lhlabs.chat": lab.chatId };
      svc.labels = Array.isArray(svc.labels)
        ? [...svc.labels.filter((l) => !/^io\.lhlabs\.(lab|chat)=/.test(l)), ...Object.entries(ours).map(([k, v]) => `${k}=${v}`)]
        : { ...svc.labels, ...ours };
      svc.deploy = { ...svc.deploy, resources: { ...svc.deploy?.resources, limits: { ...svc.deploy?.resources?.limits, memory: mem } } };
      // Loader guarantees 127.0.0.1:<host>:<container> strings or {host_ip, published} objects.
      for (const p of svc.ports ?? []) {
        const m = typeof p === "string" ? /^127\.0\.0\.1:(\d+):(\d+)/.exec(p) : null;
        const { published, target } = m ? { published: m[1], target: m[2] } : (p as { published?: unknown; target?: unknown });
        if (published !== undefined) ports.push({ name: `${name}:${String(target)}`, host: Number(published) });
      }
    }
    const file = join(labDir(ep, lab.labId), "compose.yaml");
    writeFileSync(file, stringify(doc), { mode: 0o600 });
    mustSucceed(await ep.exec(ep.bins.docker, compose(ep, lab.labId, "-f", file, "up", "-d", "--wait"), { timeoutMs: UP_TIMEOUT_MS, signal }), "docker compose up");
    return { labId: lab.labId, runtime: "compose", shellTarget: services[0]![0], ports };
  },

  async run(ep, handle, cmd, opts) {
    if ("kubectl" in cmd) throw new Error("kubectl commands are not supported by compose labs");
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(cmd.in)) throw new Error(`invalid compose service ${JSON.stringify(cmd.in)}`);
    return ep.exec(ep.bins.docker, compose(ep, handle.labId, ...fileArgs(ep, handle.labId), "exec", "-T", cmd.in, ...cmd.argv), opts);
  },

  async down(ep, labId) {
    mustSucceed(await ep.exec(ep.bins.docker, compose(ep, labId, ...fileArgs(ep, labId), "down", "-v", "--remove-orphans"), { timeoutMs: DOWN_TIMEOUT_MS }), "docker compose down");
  },

  async listOwned(ep) {
    const r = mustSucceed(await ep.exec(ep.bins.docker, [...ep.dockerArgs, "ps", "-a", "--filter", "label=io.lhlabs.lab", "--format", '{{.Label "io.lhlabs.lab"}}'], { timeoutMs: LIST_TIMEOUT_MS }), "docker ps");
    return ownedIds(r.stdout.split("\n").map((id) => `ll-${id.trim()}`));
  },
};
