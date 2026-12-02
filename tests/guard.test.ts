import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Exec } from "../src/types.ts";
import { resolveBins, preflight, createOrbstackEndpoint, assertLabKubeconfig, orbstackExec, GuardError } from "../src/runtime/guard.ts";

const HOME = "/Users/u";
const LABS = "/data/labs";
const orbConfig = readFileSync(new URL("./fixtures/orb-config.txt", import.meta.url), "utf8");
const allBins = (p: string) => ["/opt/homebrew/bin/docker", "/opt/homebrew/bin/orb"].includes(p);

function fakeExec(dockerName: string): Exec {
  return async (bin, argv) => {
    const ok = { code: 0, stderr: "", timedOut: false, truncated: false };
    if (bin.endsWith("/docker")) {
      assert.deepEqual(argv.slice(0, 2), ["--context", "orbstack"]);
      return { ...ok, stdout: `${dockerName}\n` };
    }
    if (bin.endsWith("/orb")) return { ...ok, stdout: orbConfig };
    throw new Error(`unexpected ${bin}`);
  };
}

test("resolveBins finds homebrew docker with minimal PATH", () => {
  const b = resolveBins(HOME, (p) => p === "/opt/homebrew/bin/docker");
  assert.equal(b.docker, "/opt/homebrew/bin/docker");
  assert.ok(b.missing.includes("k3d"));
  assert.ok(!b.missing.includes("docker"));
});

test("resolveBins prefers ~/.orbstack/bin", () => {
  const b = resolveBins(HOME, (p) => p === `${HOME}/.orbstack/bin/docker` || p === "/usr/local/bin/docker");
  assert.equal(b.docker, `${HOME}/.orbstack/bin/docker`);
});

test("preflight refuses missing docker", async () => {
  const p = await preflight(fakeExec("orbstack"), HOME, () => false);
  assert.equal(p.ok, false);
  assert.ok(p.missing.includes("docker"));
});

test("preflight refuses non-orbstack docker", async () => {
  const p = await preflight(fakeExec("desktop-linux"), HOME, allBins);
  assert.equal(p.ok, false);
  assert.match(p.reasons.join(" "), /orbstack/);
  await assert.rejects(createOrbstackEndpoint(fakeExec("desktop-linux"), HOME, LABS, allBins), GuardError);
});

test("preflight reads LAN exposure", async () => {
  const p = await preflight(fakeExec("orbstack"), HOME, allBins);
  assert.equal(p.ok, true);
  assert.equal(p.lanExposed, true);
  const exec = fakeExec("orbstack");
  const ep = await createOrbstackEndpoint(exec, HOME, LABS, allBins);
  assert.equal(ep.machinesAllowed, false);
  assert.deepEqual(ep.dockerArgs, ["--context", "orbstack"]);
  assert.equal(ep.kind, "orbstack");
  assert.equal(ep.labsDir, LABS);
  assert.equal(ep.exec, exec);
});

test("machines allowed when LAN exposure off", async () => {
  const off = orbConfig.replace("machines.expose_ports_to_lan: true", "machines.expose_ports_to_lan: false");
  const exec: Exec = async (bin, argv) => {
    const r = await fakeExec("orbstack")(bin, argv, { timeoutMs: 1 });
    return bin.endsWith("/orb") ? { ...r, stdout: off } : r;
  };
  const ep = await createOrbstackEndpoint(exec, HOME, LABS, allBins);
  assert.equal(ep.machinesAllowed, true);
});

test("kubeconfig with remote server refused", () => {
  const kc = (server: string) => () => `apiVersion: v1\nclusters:\n- name: c\n  cluster:\n    server: ${server}\n`;
  const p = `${LABS}/abcd1234/kubeconfig`;
  assert.throws(() => assertLabKubeconfig(p, LABS, kc("https://prod.example.com:6443")), GuardError);
  assertLabKubeconfig(p, LABS, kc("https://127.0.0.1:53211"));
  assertLabKubeconfig(p, LABS, kc("https://0.0.0.0:53211"));
  assert.throws(() => assertLabKubeconfig("/Users/u/.kube/config", LABS, kc("https://127.0.0.1:1")), GuardError);
  assert.throws(() => assertLabKubeconfig(`${LABS}/../x/kubeconfig`, LABS, kc("https://127.0.0.1:1")), GuardError);
  assert.throws(() => assertLabKubeconfig(p, LABS, () => "apiVersion: v1\nclusters: []\n"), GuardError);
});

test("orbstackExec runs with LANG C.UTF-8", async () => {
  const exec = orbstackExec({ docker: "/opt/homebrew/bin/docker" }, HOME);
  const r = await exec(process.execPath, ["-e", "console.log(process.env.LANG)"], { timeoutMs: 5000 });
  assert.equal(r.stdout.trim(), "C.UTF-8");
});

test("ambient KUBECONFIG ignored", async () => {
  process.env.KUBECONFIG = "/tmp/work";
  try {
    const exec = orbstackExec({ docker: "/opt/homebrew/bin/docker" }, HOME);
    const r = await exec(process.execPath, ["-e", "console.log(process.env.KUBECONFIG ?? 'none')"], { timeoutMs: 5000 });
    assert.equal(r.stdout.trim(), "none");
  } finally {
    delete process.env.KUBECONFIG;
  }
});
