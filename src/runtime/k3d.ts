import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Endpoint } from "../types.ts";
import { assertLabKubeconfig } from "./guard.ts";
import { DOWN_TIMEOUT_MS, LIST_TIMEOUT_MS, UP_TIMEOUT_MS, labDir, labName, mustSucceed, ownedIds, type RuntimeProvider } from "./index.ts";

/** A currently free loopback port for the k3d API server. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
  });
}

function need(bin: string | undefined, name: string): string {
  if (!bin) throw new Error(`${name} CLI not found`);
  return bin;
}

export function k3dProvider(home = homedir()): RuntimeProvider {
  // k3d talks to the Docker API directly, so pin it to OrbStack's socket; ci keeps the runner's default.
  // KUBECONFIG: `k3d cluster delete` rewrites the "default" kubeconfig regardless of create flags, so it must never be ~/.kube/config.
  const k3d = (ep: Endpoint, kubeconfig: string, argv: string[], timeoutMs: number, signal?: AbortSignal) =>
    ep.exec(need(ep.bins.k3d, "k3d"), argv, {
      timeoutMs, signal,
      env: { KUBECONFIG: kubeconfig, ...(ep.kind === "orbstack" ? { DOCKER_HOST: `unix://${home}/.orbstack/run/docker.sock` } : {}) },
    });
  const kubeconfigPath = (ep: Endpoint, labId: string) => join(ep.labsDir, labId, "kubeconfig");

  return {
    async up(ep, lab, signal) {
      const name = labName(lab.labId);
      const { servers = 1, agents = 0, k8sVersion } = lab.template.runtimeOptions ?? {};
      if (!k8sVersion) throw new Error(`template ${lab.template.id} needs runtimeOptions.k8sVersion`);
      const mem = `${Math.floor(lab.template.footprint.memMiB / (servers + agents))}M`;
      const dir = labDir(ep, lab.labId);
      const file = join(dir, "kubeconfig");
      const port = await freePort();
      mustSucceed(await k3d(ep, file, [
        "cluster", "create", name, "--servers", String(servers), "--agents", String(agents), "--api-port", `127.0.0.1:${port}`,
        "--kubeconfig-update-default=false", "--kubeconfig-switch-context=false", "--image", `rancher/k3s:${k8sVersion}`,
        "--servers-memory", mem, "--agents-memory", mem, "--wait",
      ], UP_TIMEOUT_MS, signal), "k3d cluster create");
      const kc = mustSucceed(await k3d(ep, file, ["kubeconfig", "get", name], LIST_TIMEOUT_MS, signal), "k3d kubeconfig get");
      writeFileSync(file, kc.stdout, { mode: 0o600 });
      assertLabKubeconfig(file, ep.labsDir, (p) => readFileSync(p, "utf8"));
      return { labId: lab.labId, runtime: "k3d", kubeconfig: file, shellTarget: `k3d-${name}-server-0`, ports: [{ name: "api", host: port }] };
    },

    async run(ep, handle, cmd, opts) {
      const name = labName(handle.labId);
      if ("kubectl" in cmd) {
        const file = kubeconfigPath(ep, handle.labId);
        assertLabKubeconfig(file, ep.labsDir, (p) => readFileSync(p, "utf8"));
        return ep.exec(need(ep.bins.kubectl, "kubectl"), ["--kubeconfig", file, ...cmd.kubectl], opts);
      }
      if (!/^(server|agent)-\d+$/.test(cmd.in)) throw new Error(`invalid k3d node ${JSON.stringify(cmd.in)}`);
      return ep.exec(ep.bins.docker, [...ep.dockerArgs, "exec", `k3d-${name}-${cmd.in}`, ...cmd.argv], opts);
    },

    async down(ep, labId) {
      mustSucceed(await k3d(ep, join(labDir(ep, labId), "kubeconfig"), ["cluster", "delete", labName(labId)], DOWN_TIMEOUT_MS), "k3d cluster delete", /no nodes found|cluster .*not found/i);
    },

    async listOwned(ep) {
      mkdirSync(ep.labsDir, { recursive: true, mode: 0o700 });
      const r = mustSucceed(await k3d(ep, join(ep.labsDir, ".k3d-list-kubeconfig"), ["cluster", "list", "-o", "json"], LIST_TIMEOUT_MS), "k3d cluster list");
      return ownedIds((JSON.parse(r.stdout || "[]") as { name?: unknown }[]).map((c) => c?.name));
    },
  };
}
