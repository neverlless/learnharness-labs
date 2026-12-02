import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { imageVars, loadTemplates, render, resolveParams } from "../src/spec/load.ts";
import { evaluate, PRIMITIVES } from "../src/checks/primitives.ts";
import type { Cmd } from "../src/types.ts";

const DIR = new URL("../templates/", import.meta.url).pathname;
const templates = loadTemplates(DIR, PRIMITIVES);

test("exactly the five curated templates load", () => {
  assert.deepEqual([...templates.keys()].sort(), [
    "compose-healthcheck", "k8s-expose-service", "k8s-taints-tolerations", "nftables-allow-port", "systemd-failing-unit",
  ]);
});

test("every image is digest-pinned and every footprint fits 3072 MiB", () => {
  for (const t of templates.values()) {
    for (const im of t.images) assert.match(im, /@sha256:[0-9a-f]{64}$/, `${t.id}: ${im}`);
    assert.ok(t.footprint.memMiB <= 3072, `${t.id}: memMiB ${t.footprint.memMiB}`);
  }
});

test("k3d templates run host commands only through kubectl; in-lab commands target nodes", () => {
  for (const t of templates.values()) {
    if (t.runtime !== "k3d") continue;
    const cmds: Cmd[] = [...t.setup, ...t.solution, ...[...t.health, ...t.checks].flatMap((c) => { const cmd = (c as { cmd?: Cmd }).cmd; return cmd ? [cmd] : []; })];
    for (const c of cmds) if ("in" in c) assert.match(c.in, /^(server|agent)-\d+$/, `${t.id}: in ${c.in}`);
  }
});

test("every template has setup or bootstrap, checks and a solution", () => {
  for (const t of templates.values()) {
    assert.ok(t.checks.length > 0 && t.solution.length > 0 && t.health.length > 0, t.id);
    assert.ok(t.setup.length > 0 || t.cloudInit, `${t.id}: nothing breaks the lab`);
  }
});

test("selftest argument parsing", async () => {
  // @ts-expect-error plain .mjs script without types
  const { parseArgs } = await import("../scripts/selftest.mjs");
  assert.deepEqual(parseArgs(["--all"]), { engine: "auto", all: true, ids: [], help: false });
  assert.deepEqual(parseArgs(["--engine", "colima", "compose-healthcheck"]), { engine: "colima", all: false, ids: ["compose-healthcheck"], help: false });
  assert.throws(() => parseArgs([]), /exactly one/);
  assert.throws(() => parseArgs(["--all", "x"]), /exactly one/);
  assert.throws(() => parseArgs(["--engine", "ci", "--all"]), /--engine must be one of/);
  assert.throws(() => parseArgs(["--endpoint", "ci", "--all"]), /unknown option/);
});

test("every rendered check carries the fields its primitive needs", async () => {
  const run = async () => ({ code: 0, stdout: "", stderr: "", timedOut: false, truncated: false });
  for (const t of templates.values()) {
    const vars = { ...resolveParams(t, {}), ...imageVars(t), labId: "deadbeef", kubeconfig: "/k", dockerHost: "unix:///s.sock" };
    for (const spec of render([...t.health, ...t.checks], vars)) {
      const o = await evaluate(spec, { run, probeImage: "busybox@sha256:x" }).catch((e: Error) => ({ ok: false, error: e.message }));
      assert.doesNotMatch(o.error ?? "", /missing field|missing cmd|must be in-cluster or host/, `${t.id}/${spec.id}`);
    }
  }
});

const tpl = (id: string) => templates.get(id)!;
const rendered = (id: string) => { const t = tpl(id); return render(t, { ...resolveParams(t, {}), ...imageVars(t), labId: "deadbeef", kubeconfig: "/k", dockerHost: "unix:///s.sock" }); };
type AnyCheck = { cmd: { argv: string[] } } & Record<string, string>;
const check = (id: string, cid: string) => rendered(id).checks.find((c) => c.id === cid) as unknown as AnyCheck;
const sh = (script: string) => execFileSync("/bin/sh", ["-c", script], { encoding: "utf8" });

test("learner docker commands target the detected engine socket", () => {
  const r = rendered("compose-healthcheck");
  const docker = [...r.learnerConnect, ...r.hints].filter((l) => l.startsWith("docker "));
  assert.equal(docker.length, 3);
  for (const l of docker) assert.ok(l.startsWith("docker -H 'unix:///s.sock' "), l);
});

test("compose-healthcheck accepts 127.0.0.1 or localhost in the fixed script", () => {
  const argv = check("compose-healthcheck", "script-probes-app").cmd.argv;
  const dir = mkdtempSync(join(tmpdir(), "hc-"));
  const probe = (body: string) => { writeFileSync(join(dir, "hc.sh"), body); try { execFileSync(argv[0]!, [...argv.slice(1, -1), join(dir, "hc.sh")]); return true; } catch { return false; } };
  assert.equal(probe("wget -qO- http://127.0.0.1:8080/healthz\n"), true);
  assert.equal(probe("wget -qO- http://localhost:8080/healthz\n"), true);
  assert.equal(probe("wget -qO- http://127.0.0.1:80/health\n"), false);
  assert.equal(probe("echo ok\n"), false);
});

test("k8s-taints-tolerations checks the toleration key only (operator Exists without effect is valid)", () => {
  const c = check("k8s-taints-tolerations", "toleration");
  assert.equal(c.jsonpath, '{.spec.template.spec.tolerations[?(@.key=="dedicated")].key}');
  assert.equal(c.expected, "dedicated");
});

test("nftables-allow-port probes the first IPv4 address from hostname -I", () => {
  const script = check("nftables-allow-port", "reachable").cmd.argv[2]!;
  const pick = /\$\(hostname -I (\|[^)]*)\)/.exec(script)![1]!;
  assert.equal(sh(`printf 'fd07:b51a::2 192.168.139.7 \\n' ${pick}`).trim(), "192.168.139.7");
  assert.equal(sh(`printf '10.0.0.4 fd07::2 \\n' ${pick}`).trim(), "10.0.0.4");
});

test("k3d templates pre-pull busybox into the cluster during setup and wait for it", () => {
  for (const t of templates.values()) {
    if (t.runtime !== "k3d") continue;
    const setup = render(t.setup, { ...resolveParams(t, {}), ...imageVars(t), labId: "deadbeef", kubeconfig: "/k", dockerHost: "unix:///s.sock" }).map((c) => ("kubectl" in c ? c.kubectl : []));
    const busybox = t.images.find((i) => i.includes("busybox"))!;
    const pulls = setup.filter((a) => a.includes("run") && a.includes(`--image=${busybox}`));
    assert.ok(pulls.length > 0, `${t.id}: no pre-pull of ${busybox}`);
    const names = pulls.map((a) => a[a.indexOf("run") + 1]!);
    const waitIdx = setup.findIndex((a) => a.includes("wait") && a.includes("--for=jsonpath={.status.phase}=Succeeded") && names.every((n) => a.includes(`pod/${n}`)));
    assert.ok(waitIdx >= 0, `${t.id}: pre-pull not awaited`);
    assert.ok(setup.slice(waitIdx).some((a) => a.includes("delete") && names.every((n) => a.includes(n))), `${t.id}: pre-pull pod not deleted`);
  }
  const taints = render(tpl("k8s-taints-tolerations").setup, { taintValue: "batch", ...imageVars(tpl("k8s-taints-tolerations")), labId: "deadbeef", kubeconfig: "" });
  const firstTaint = taints.findIndex((c) => "kubectl" in c && c.kubectl[0] === "taint");
  for (const agent of ["agent-0", "agent-1"]) {
    const i = taints.findIndex((c) => "kubectl" in c && c.kubectl.some((a) => a.includes(`"nodeName":"k3d-ll-deadbeef-${agent}"`)));
    assert.ok(i >= 0 && i < firstTaint, `pre-pull on ${agent} before the taint`);
  }
});
