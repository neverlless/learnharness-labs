import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { admit, measureUsage, parseMemUsage, sumDockerStats, sumRunningMachines, UNLIMITED_MACHINE_ASSUMED_MIB } from "../src/labs/budget.ts";
import { DEFAULT_SETTINGS, loadSettings, saveSettings, validateSettings } from "../src/labs/settings.ts";
import type { Endpoint } from "../src/types.ts";

const fx = (n: string) => readFileSync(new URL(`./fixtures/${n}`, import.meta.url), "utf8");
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 0.01, `${a} vs ${b}`);

test("parseMemUsage units", () => {
  near(parseMemUsage("11.16MiB / 7.817GiB"), 11.16);
  near(parseMemUsage("1.2GiB / 7.8GiB"), 1228.8);
  near(parseMemUsage("512KiB / 1GiB"), 0.5);
  near(parseMemUsage("1MB"), 0.9537);
  assert.throws(() => parseMemUsage("garbage"));
});

test("fixtures", () => {
  near(sumDockerStats(fx("docker-stats.txt")), 11.16 + 1228.8 + 0.5);
  assert.deepEqual(sumRunningMachines(fx("orb-list.json")), { mib: 4096, assumed: 0 });
});

test("running machines without a memory limit count as 2048 MiB each", () => {
  const list = JSON.stringify([
    { state: "running", config: { memory_limit_mib: 1024 } }, { state: "running", config: {} },
    { state: "running", config: { memory_limit_mib: 0 } }, { state: "stopped", config: {} },
  ]);
  assert.deepEqual(sumRunningMachines(list), { mib: 1024 + 2 * UNLIMITED_MACHINE_ASSUMED_MIB, assumed: 2 });
  assert.equal(UNLIMITED_MACHINE_ASSUMED_MIB, 2048);
  const r = admit(900, { usedMiB: 7000, capMiB: 8192, freeDiskGiB: 50, assumedMachines: 2 }, S);
  assert.ok(!r.ok && r.reason.includes("(assumed for 2 unlimited machines: 2048 MiB each)"), JSON.stringify(r));
});

const fake = (kind: Endpoint["kind"]): { ep: Endpoint; calls: string[][] } => {
  const calls: string[][] = [];
  const ep: Endpoint = {
    kind, socket: "/s.sock", memTotalMiB: 6144, bins: { docker: "docker", orb: "orb" }, dockerArgs: ["-H", "unix:///s.sock"], machinesAllowed: true, labsDir: "/x",
    exec: async (bin, argv) => {
      calls.push([bin, ...argv]);
      const out = bin === "docker" ? fx("docker-stats.txt") : argv[0] === "config" ? "8192\n" : fx("orb-list.json");
      return { code: 0, stdout: out, stderr: "", timedOut: false, truncated: false };
    },
  };
  return { ep, calls };
};

test("measureUsage orbstack", async () => {
  const { ep, calls } = fake("orbstack");
  const u = await measureUsage(ep, tmpdir());
  assert.deepEqual(calls[0], ["docker", "-H", "unix:///s.sock", "stats", "--no-stream", "--format", "{{json .}}"]);
  assert.equal(u.capMiB, 8192);
  assert.equal(u.usedMiB, Math.round(11.16 + 1228.8 + 0.5 + 4096));
  assert.ok(u.freeDiskGiB > 0);
});

test("measureUsage on other engines uses docker info MemTotal and skips orb", async () => {
  const { ep, calls } = fake("docker-desktop");
  const u = await measureUsage(ep, tmpdir());
  assert.ok(calls.every((c) => c[0] === "docker"));
  assert.equal(u.capMiB, 6144);
  assert.equal(u.usedMiB, Math.round(11.16 + 1228.8 + 0.5));
});

test("measureUsage without MemTotal rejects", async () => {
  const { ep } = fake("colima");
  ep.memTotalMiB = 0;
  await assert.rejects(measureUsage(ep, tmpdir()), /MemTotal/);
});

test("measureUsage orbstack without orb binary rejects", async () => {
  const { ep } = fake("orbstack");
  delete ep.bins.orb;
  await assert.rejects(measureUsage(ep, tmpdir()), /orb binary/);
});

const S = DEFAULT_SETTINGS;
test("admit", () => {
  const u = { usedMiB: 1000, capMiB: 8192, freeDiskGiB: 50 };
  assert.deepEqual(admit(900, u, S), { ok: true });
  const over = admit(4000, u, S);
  assert.ok(!over.ok && over.reason.includes("budget 3072"));
  const cap = admit(900, { usedMiB: 6756, capMiB: 8192, freeDiskGiB: 50 }, S);
  assert.deepEqual(cap, { ok: false, reason: "needs 900 MiB, available 412 MiB (cap 8192, used 6756, headroom 1024)" });
  const disk = admit(900, { ...u, freeDiskGiB: 3 }, S);
  assert.ok(!disk.ok && disk.reason.includes("3.0 GiB") && disk.reason.includes("10 GiB"));
});

test("settings validation", () => {
  assert.deepEqual(validateSettings({}), S);
  assert.throws(() => validateSettings({ memBudgetMiB: 255 }));
  assert.throws(() => validateSettings({ idleTtlMin: 4 }));
  assert.throws(() => validateSettings({ memBudgetMiB: NaN }));
  assert.throws(() => validateSettings({ minFreeDiskGiB: Infinity }));
  assert.throws(() => validateSettings({ teardownOnConclude: "yes" }));
  assert.equal(validateSettings({ engine: "colima", dockerSocket: "unix:///run/user/1000/docker.sock" }).engine, "colima");
  assert.throws(() => validateSettings({ engine: "podman" }), /settings.engine/);
  for (const bad of ["tcp://127.0.0.1:2375", "ssh://user@prod.example.com", "npipe:////./pipe/docker_engine", "/var/run/docker.sock", 1]) {
    assert.throws(() => validateSettings({ dockerSocket: bad }), /settings.dockerSocket/);
  }
});

test("settings load/save", async () => {
  const dir = join(mkdtempSync(join(tmpdir(), "bud-")), "sub");
  assert.deepEqual(await loadSettings(dir), S);
  await saveSettings(dir, { ...S, memBudgetMiB: 2048 });
  assert.equal((await loadSettings(dir)).memBudgetMiB, 2048);
  assert.deepEqual(readdirSync(dir), ["settings.json"]);
});
