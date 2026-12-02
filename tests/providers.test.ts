import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import type { EngineKind, Endpoint, ExecOptions, ExecResult } from "../src/types.ts";
import type { LabTemplate } from "../src/spec/schema.ts";
import { providerFor, type LabContext } from "../src/runtime/index.ts";
import { k3dProvider } from "../src/runtime/k3d.ts";
import { GuardError } from "../src/runtime/guard.ts";

const ID = "0a1b2c3d";
const HOME = "/Users/u";
const DOCKER = "/opt/homebrew/bin/docker";
const K3D = "/opt/homebrew/bin/k3d";
const KUBECTL = "/opt/homebrew/bin/kubectl";
const ORB = "/Users/u/.orbstack/bin/orb";
const ORB_SOCK = `${HOME}/.orbstack/run/docker.sock`;
const COLIMA_SOCK = `${HOME}/.colima/default/docker.sock`;
const SOCK = { DOCKER_HOST: `unix://${ORB_SOCK}` };
const H = ["-H", `unix://${ORB_SOCK}`];
const NOT_OURS = ["user-vm", "user-api", "user-web", "ll-notahexid"];

interface Call { bin: string; argv: string[]; opts: ExecOptions }
type Reply = Partial<ExecResult> | ((c: Call) => Partial<ExecResult>);

function setup(kind: EngineKind = "orbstack", replies: Reply[] = [], machinesAllowed = true) {
  const calls: Call[] = [];
  const labsDir = mkdtempSync(join(tmpdir(), "ll-labs-"));
  const ep: Endpoint = {
    kind,
    socket: kind === "orbstack" ? ORB_SOCK : COLIMA_SOCK,
    memTotalMiB: 8192,
    bins: { docker: DOCKER, k3d: K3D, kubectl: KUBECTL, orb: ORB },
    dockerArgs: ["-H", `unix://${kind === "orbstack" ? ORB_SOCK : COLIMA_SOCK}`],
    machinesAllowed,
    labsDir,
    exec: async (bin, argv, opts) => {
      const c = { bin, argv: [...argv], opts };
      calls.push(c);
      const r = replies.shift() ?? {};
      return { code: 0, stdout: "", stderr: "", timedOut: false, truncated: false, ...(typeof r === "function" ? r(c) : r) };
    },
  };
  return { ep, calls, labsDir };
}

function tpl(over: Partial<LabTemplate>): LabTemplate {
  return {
    id: "t", version: 1, title: "T", runtime: "compose", footprint: { memMiB: 900, cpus: 1, diskMiB: 1500 },
    images: ["nginx@sha256:aaaa"], params: {}, setup: [], health: [], task: "x", learnerConnect: [], checks: [], hints: [], solution: [],
    ...over,
  };
}

function ctx(template: LabTemplate, files: Record<string, string> = {}): LabContext {
  const templateDir = mkdtempSync(join(tmpdir(), "ll-tpl-"));
  for (const [n, s] of Object.entries(files)) writeFileSync(join(templateDir, n), s);
  return { labId: ID, chatId: "chat-1", template, params: { port: 8080 }, templateDir };
}

const signal = new AbortController().signal;
const kubeconfig = (server: string) => `apiVersion: v1\nclusters:\n- cluster: {server: "${server}"}\n  name: k3d-ll-${ID}\n`;

// ---------- compose ----------

const COMPOSE = `services:
  web:
    image: "{{images.0}}"
    ports: ["127.0.0.1:{{port}}:80"]
    labels: {app: web}
  db:
    image: postgres
    environment: {LAB: "{{labId}}"}
`;

test("compose up renders labels/limits and runs scoped compose up", async () => {
  const { ep, calls, labsDir } = setup();
  const h = await providerFor("compose").up(ep, ctx(tpl({ compose: "compose.yaml" }), { "compose.yaml": COMPOSE }), signal);
  const file = join(labsDir, ID, "compose.yaml");
  assert.deepEqual(calls.map((c) => [c.bin, c.argv]), [
    [DOCKER, [...H, "compose", "-p", `ll-${ID}`, "-f", file, "up", "-d", "--wait"]],
  ]);
  assert.equal(calls[0]!.opts.timeoutMs, 300000);
  assert.equal(calls[0]!.opts.signal, signal);
  const doc = parse(readFileSync(file, "utf8"));
  assert.deepEqual(doc.services.web.labels, { app: "web", "io.lhlabs.lab": ID, "io.lhlabs.chat": "chat-1" });
  assert.deepEqual(doc.services.db.labels, { "io.lhlabs.lab": ID, "io.lhlabs.chat": "chat-1" });
  assert.equal(doc.services.web.deploy.resources.limits.memory, "450M");
  assert.equal(doc.services.db.deploy.resources.limits.memory, "450M");
  assert.equal(doc.services.web.image, "nginx@sha256:aaaa");
  assert.deepEqual(doc.services.web.ports, ["127.0.0.1:8080:80"]);
  assert.equal(doc.services.db.environment.LAB, ID);
  assert.deepEqual(h, { labId: ID, runtime: "compose", shellTarget: "web", ports: [{ name: "web:80", host: 8080 }] });
});

test("compose up throws on failure", async () => {
  const { ep } = setup("orbstack", [{ code: 1, stderr: "pull denied" }]);
  await assert.rejects(providerFor("compose").up(ep, ctx(tpl({ compose: "compose.yaml" }), { "compose.yaml": COMPOSE }), signal), /pull denied/);
});

test("compose run/down/listOwned argv", async () => {
  const { ep, calls } = setup("orbstack", [{}, {}, { stdout: `${ID}\n${ID}\nuser-vm\nll-notahexid\n\nffffffff\n` }]);
  const p = providerFor("compose");
  const h = { labId: ID, runtime: "compose" as const, shellTarget: "web", ports: [] };
  await p.run(ep, h, { in: "web", argv: ["cat", "/etc/x"] }, { timeoutMs: 5000 });
  await p.down(ep, ID);
  assert.deepEqual(await p.listOwned(ep), [ID, "ffffffff"]);
  assert.deepEqual(calls.map((c) => c.argv), [
    [...H, "compose", "-p", `ll-${ID}`, "exec", "-T", "web", "cat", "/etc/x"],
    [...H, "compose", "-p", `ll-${ID}`, "down", "-v", "--remove-orphans"],
    [...H, "ps", "-a", "--filter", "label=io.lhlabs.lab", "--format", '{{.Label "io.lhlabs.lab"}}'],
  ]);
  assert.deepEqual(calls.map((c) => c.opts.timeoutMs), [5000, 120000, 30000]);
  await assert.rejects(p.run(ep, h, { kubectl: ["get", "pods"] }, { timeoutMs: 5000 }), /kubectl/);
  await assert.rejects(p.run(ep, h, { in: "--privileged", argv: ["sh"] }, { timeoutMs: 5000 }), /service/);
});

test("compose exec/down pass the lab's compose.yaml when it exists", async () => {
  const { ep, calls, labsDir } = setup();
  const p = providerFor("compose");
  const file = join(labsDir, ID, "compose.yaml");
  mkdirSync(join(labsDir, ID), { recursive: true });
  writeFileSync(file, "services: {}\n");
  await p.run(ep, { labId: ID, runtime: "compose", shellTarget: "web", ports: [] }, { in: "web", argv: ["true"] }, { timeoutMs: 5000 });
  await p.down(ep, ID);
  assert.deepEqual(calls.map((c) => c.argv), [
    [...H, "compose", "-p", `ll-${ID}`, "-f", file, "exec", "-T", "web", "true"],
    [...H, "compose", "-p", `ll-${ID}`, "-f", file, "down", "-v", "--remove-orphans"],
  ]);
});

// ---------- k3d ----------

const K3D_TPL = tpl({ runtime: "k3d", runtimeOptions: { servers: 1, agents: 2, k8sVersion: "v1.31.5-k3s1" } });

test("k3d up creates scoped cluster, writes and guards kubeconfig", async () => {
  const { ep, calls, labsDir } = setup("orbstack", [{}, { stdout: kubeconfig("https://127.0.0.1:1") }]);
  const h = await k3dProvider().up(ep, ctx(K3D_TPL), signal);
  const port = h.ports[0]!.host;
  assert.ok(port > 0);
  const kc = join(labsDir, ID, "kubeconfig");
  assert.deepEqual(calls.map((c) => [c.bin, c.argv]), [
    [K3D, ["cluster", "create", `ll-${ID}`, "--servers", "1", "--agents", "2", "--api-port", `127.0.0.1:${port}`,
      "--kubeconfig-update-default=false", "--kubeconfig-switch-context=false", "--image", "rancher/k3s:v1.31.5-k3s1",
      "--servers-memory", "300M", "--agents-memory", "300M", "--wait"]],
    [K3D, ["kubeconfig", "get", `ll-${ID}`]],
  ]);
  for (const c of calls) assert.deepEqual(c.opts.env, { ...SOCK, KUBECONFIG: kc });
  assert.equal(calls[0]!.opts.timeoutMs, 300000);
  assert.equal(readFileSync(kc, "utf8"), kubeconfig("https://127.0.0.1:1"));
  assert.deepEqual(h, { labId: ID, runtime: "k3d", kubeconfig: kc, shellTarget: `k3d-ll-${ID}-server-0`, ports: [{ name: "api", host: port }] });
});

test("k3d up fails closed on remote kubeconfig server", async () => {
  const { ep } = setup("orbstack", [{}, { stdout: kubeconfig("https://10.0.0.5:6443") }]);
  await assert.rejects(k3dProvider().up(ep, ctx(K3D_TPL), signal), GuardError);
});

test("k3d on another engine pins DOCKER_HOST to that engine's socket", async () => {
  const { ep, calls, labsDir } = setup("colima", [{}, { stdout: kubeconfig("https://0.0.0.0:6443") }]);
  await k3dProvider().up(ep, ctx(K3D_TPL), signal);
  for (const c of calls) assert.deepEqual(c.opts.env, { DOCKER_HOST: `unix://${COLIMA_SOCK}`, KUBECONFIG: join(labsDir, ID, "kubeconfig") });
});

test("k3d run/down/listOwned argv", async () => {
  const { ep, calls, labsDir } = setup("orbstack", [{}, {}, {}, {
    stdout: JSON.stringify([...NOT_OURS, `ll-${ID}`].map((name) => ({ name, nodes: [] }))),
  }]);
  const p = k3dProvider();
  const kc = join(labsDir, ID, "kubeconfig");
  mkdirSync(join(labsDir, ID));
  writeFileSync(kc, kubeconfig("https://127.0.0.1:41000"));
  const h = { labId: ID, runtime: "k3d" as const, kubeconfig: kc, shellTarget: `k3d-ll-${ID}-server-0`, ports: [] };
  await p.run(ep, h, { kubectl: ["get", "pods", "-A"] }, { timeoutMs: 7000 });
  await p.run(ep, h, { in: "agent-1", argv: ["crictl", "ps"] }, { timeoutMs: 7000 });
  await p.down(ep, ID);
  assert.deepEqual(await p.listOwned(ep), [ID]);
  assert.deepEqual(calls.map((c) => [c.bin, c.argv]), [
    [KUBECTL, ["--kubeconfig", kc, "get", "pods", "-A"]],
    [DOCKER, [...H, "exec", `k3d-ll-${ID}-agent-1`, "crictl", "ps"]],
    [K3D, ["cluster", "delete", `ll-${ID}`]],
    [K3D, ["cluster", "list", "-o", "json"]],
  ]);
  assert.ok(!calls[0]!.opts.env || !("KUBECONFIG" in calls[0]!.opts.env));
  // k3d never sees the default kubeconfig: delete/list rewrite whatever KUBECONFIG resolves to.
  assert.deepEqual(calls[2]!.opts.env, { ...SOCK, KUBECONFIG: kc });
  assert.deepEqual(calls[3]!.opts.env, { ...SOCK, KUBECONFIG: join(labsDir, ".k3d-list-kubeconfig") });
  assert.deepEqual(calls.map((c) => c.opts.timeoutMs), [7000, 7000, 120000, 30000]);
  await assert.rejects(p.run(ep, h, { in: "serverlb", argv: ["sh"] }, { timeoutMs: 1 }), /node/);
});

test("k3d run refuses a kubeconfig pointing off-host", async () => {
  const { ep, calls, labsDir } = setup();
  mkdirSync(join(labsDir, ID));
  writeFileSync(join(labsDir, ID, "kubeconfig"), kubeconfig("https://prod.example.com:6443"));
  const h = { labId: ID, runtime: "k3d" as const, shellTarget: "", ports: [] };
  await assert.rejects(k3dProvider().run(ep, h, { kubectl: ["get", "ns"] }, { timeoutMs: 1 }), GuardError);
  assert.equal(calls.length, 0);
});

// ---------- machine ----------

const M_TPL = tpl({ runtime: "machine", footprint: { memMiB: 1024, cpus: 2, diskMiB: 5000 }, cloudInit: "cloud-init.yaml" });

test("machine up refused while LAN exposure is on", async () => {
  const { ep, calls } = setup("orbstack", [], false);
  await assert.rejects(providerFor("machine").up(ep, ctx(M_TPL, { "cloud-init.yaml": "#cloud-config\n" }), signal),
    { message: "machine labs are disabled while OrbStack exposes machine ports to LAN (orb config set machines.expose_ports_to_lan false)" });
  assert.equal(calls.length, 0);
});

test("machine up refused on a non-OrbStack engine", async () => {
  const { ep, calls } = setup("docker-desktop", [], false);
  await assert.rejects(providerFor("machine").up(ep, ctx(M_TPL, { "cloud-init.yaml": "#cloud-config\n" }), signal),
    { message: "machine labs need OrbStack; the detected Docker engine is docker-desktop" });
  assert.equal(calls.length, 0);
});

test("machine listOwned/down never call orb on a non-OrbStack engine", async () => {
  const { ep, calls } = setup("docker-desktop");
  const p = providerFor("machine");
  assert.deepEqual(await p.listOwned(ep), []);
  await p.down(ep, ID);
  await assert.rejects(p.down(ep, "bad"), /labId/);
  assert.equal(calls.length, 0);
});

test("machine up/run/down/listOwned argv", async () => {
  const { ep, calls, labsDir } = setup("orbstack", [{}, {}, { code: 1, stderr: "machine not found: ll-0a1b2c3d" }, {
    stdout: JSON.stringify([...NOT_OURS, `ll-${ID}`].map((name) => ({ name, state: "running" }))),
  }]);
  const p = providerFor("machine");
  const h = await p.up(ep, ctx(M_TPL, { "cloud-init.yaml": "#cloud-config\nwrite_files: [{path: /x, content: '{{labId}}'}]\n" }), signal);
  const ci = join(labsDir, ID, "cloud-init.yaml");
  assert.match(readFileSync(ci, "utf8"), new RegExp(`content: '${ID}'`));
  await p.run(ep, h, { in: "root", argv: ["systemctl", "status", "nginx"] }, { timeoutMs: 9000 });
  await p.down(ep, ID); // "not found" is success
  assert.deepEqual(await p.listOwned(ep), [ID]);
  assert.deepEqual(calls.map((c) => [c.bin, c.argv]), [
    [ORB, ["create", "--memory", "1024M", "--cpus", "2", "--disk", "5G", "-c", ci, "ubuntu", `ll-${ID}`]],
    [ORB, ["run", "-m", `ll-${ID}`, "-u", "root", "systemctl", "status", "nginx"]],
    [ORB, ["delete", "-f", `ll-${ID}`]],
    [ORB, ["list", "-f", "json"]],
  ]);
  assert.deepEqual(h, { labId: ID, runtime: "machine", shellTarget: `ll-${ID}`, ports: [] });
});

// ---------- shared ----------

test("down validates labId and fails on real errors", async () => {
  for (const kind of ["compose", "k3d", "machine"] as const) {
    const { ep, calls } = setup("orbstack", [{ code: 1, stderr: "permission denied" }]);
    const p = providerFor(kind);
    for (const bad of ["", "ll-0a1b2c3d", "0A1B2C3D", "0a1b2c3", "*", "0a1b2c3d e"]) await assert.rejects(p.down(ep, bad), /labId/);
    assert.equal(calls.length, 0);
    await assert.rejects(p.down(ep, ID), /permission denied/);
  }
});

test("down treats not-found as success", async () => {
  const { ep } = setup("orbstack", [{ code: 1, stderr: "FATA[0000] No nodes found for given cluster" }]);
  await k3dProvider().down(ep, ID);
});
