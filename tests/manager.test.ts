import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { LabManager } from "../src/labs/manager.ts";
import { DEFAULT_SETTINGS } from "../src/labs/settings.ts";
import type { RuntimeProvider } from "../src/runtime/index.ts";
import type { LabTemplate } from "../src/spec/schema.ts";
import type { Cmd, Endpoint, ExecResult, Settings } from "../src/types.ts";

const good = parse(readFileSync(new URL("./fixtures/templates/good/lab.yaml", import.meta.url), "utf8")) as LabTemplate;
const res = (stdout: string, code = 0): ExecResult => ({ code, stdout, stderr: "", timedOut: false, truncated: false });
const ep: Endpoint = { kind: "docker", socket: "/var/run/docker.sock", memTotalMiB: 8192, bins: { docker: "docker" }, dockerArgs: ["-H", "unix:///var/run/docker.sock"], machinesAllowed: false, labsDir: "/nonexistent", exec: async () => { throw new Error("no exec in tests"); } };

function setup(o: { ep?: Endpoint; templates?: Map<string, LabTemplate>; owned?: string[]; run?: (c: Cmd) => ExecResult; upGate?: Promise<void>; settings?: Partial<Settings>; usage?: { usedMiB: number; capMiB: number; freeDiskGiB: number }; dir?: string; onDown?: (id: string) => Promise<void> } = {}) {
  const calls = { up: [] as string[], down: [] as string[], run: [] as Cmd[] };
  let n = 0;
  const provider: RuntimeProvider = {
    async up(_ep, lab) { calls.up.push(lab.labId); await o.upGate; return { labId: lab.labId, runtime: "k3d", kubeconfig: `/kc/${lab.labId}`, shellTarget: "", ports: [] }; },
    async run(_ep, _h, cmd) { calls.run.push(cmd); return o.run ? o.run(cmd) : res("ok"); },
    async down(_ep, id) { calls.down.push(id); await o.onDown?.(id); },
    async listOwned() { return o.owned ?? []; },
  };
  let now = 1_000_000;
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), "lhl-mgr-"));
  const states: string[] = [];
  const mk = (): LabManager => { const mm: LabManager = new LabManager({
    ep: o.ep ?? ep, templates: o.templates ?? new Map([["good", good]]), templatesDir: "/tpl", ledgerPath: join(dir, "ledger.json"),
    settings: () => ({ ...DEFAULT_SETTINGS, ...o.settings }), now: () => now,
    providerFor: (k) => (k === "k3d" ? provider : { ...provider, listOwned: async () => [] }), measure: async () => o.usage ?? { usedMiB: 0, capMiB: 16384, freeDiskGiB: 100 },
    newLabId: () => ["aaaaaaaa", "cccccccc", "dddddddd"][n++]!, sleep: async () => {},
    onChange: () => { states.push(mm.list().map((r) => `${r.labId}:${r.state}`).join(",")); },
  }); return mm; };
  return { m: mk(), mk, calls, dir, states, advance: (ms: number) => { now += ms; } };
}
const req = (problemId: string, start = false) => ({ chatId: `chat-${problemId}`, problemId, template: "good", params: {}, start });
async function settle(m: LabManager) {
  for (let i = 0; i < 200 && m.list().some((r) => r.state === "provisioning"); i++) await new Promise((r) => setTimeout(r, 1));
}

test("two concurrent ensure for the same problem provision once", async () => {
  const { m, calls } = setup();
  const [a, b] = await Promise.all([m.ensure(req("p1")), m.ensure(req("p1"))]);
  assert.equal(a.state, "provisioning");
  assert.equal(b.state, "provisioning");
  await settle(m);
  assert.deepEqual(calls.up, ["aaaaaaaa"]);
  assert.equal((await m.ensure(req("p1"))).state, "ready");
  // setup rendered with resolved params and image vars
  assert.deepEqual(calls.run[1], { kubectl: ["-n", "lab", "create", "deploy", "web", `--image=${good.images[0]}`, "--replicas=2"] });
  assert.deepEqual(m.connectLines("p1"), ["export KUBECONFIG=/kc/aaaaaaaa", "kubectl -n lab get pods"]);
});

test("second problem while first is live is busy; takeOver tears the holder down first", async () => {
  const { m, calls } = setup();
  await m.ensure(req("p1"));
  await settle(m);
  assert.deepEqual(await m.ensure(req("p2")), { state: "busy", holder: { labId: "aaaaaaaa", chatId: "chat-p1", template: "good" } });
  const r = await m.takeOver(req("p2"));
  assert.equal(r.state, "provisioning");
  assert.deepEqual(calls.down, ["aaaaaaaa"]);
  assert.deepEqual(calls.up, ["aaaaaaaa", "cccccccc"]);
  assert.equal(m.list().find((l) => l.problemId === "p1")?.state, "gone");
});

test("two different problems racing: only one provisions", async () => {
  const { m, calls } = setup();
  const rs = await Promise.all([m.ensure(req("p1")), m.ensure(req("p2"))]);
  assert.deepEqual(rs.map((r) => r.state).sort(), ["busy", "provisioning"]);
  assert.equal(calls.up.length, 1);
});

test("start:false after gone is startable, start:true provisions again", async () => {
  const { m, calls } = setup();
  await m.ensure(req("p1"));
  await settle(m);
  await m.teardown("aaaaaaaa");
  assert.deepEqual(await m.ensure(req("p1")), { state: "startable" });
  assert.equal((await m.ensure(req("p1", true))).state, "provisioning");
  assert.equal(calls.up.length, 2);
});

test("admission refusal propagates reason", async () => {
  const { m, calls } = setup({ usage: { usedMiB: 0, capMiB: 1500, freeDiskGiB: 100 } });
  const r = await m.ensure(req("p1"));
  assert.equal(r.state, "refused");
  assert.match((r as { reason: string }).reason, /needs 900 MiB, available 476 MiB/);
  assert.equal(calls.up.length, 0);
});

test("machine templates are refused before admission on endpoints without machines", async () => {
  const templates = new Map([["good", { ...good, runtime: "machine" as const }]]);
  const notOrb = setup({ templates, usage: { usedMiB: 0, capMiB: 1, freeDiskGiB: 0 } });
  assert.deepEqual(await notOrb.m.ensure(req("p1", true)), { state: "refused", reason: "machine labs need OrbStack; the detected Docker engine is docker" });
  const lan = setup({ templates, ep: { ...ep, kind: "orbstack", machinesAllowed: false } });
  assert.deepEqual(await lan.m.ensure(req("p1", true)),
    { state: "refused", reason: "machine labs are disabled while OrbStack exposes machine ports to LAN (orb config set machines.expose_ports_to_lan false)" });
  assert.equal(notOrb.calls.up.length + lan.calls.up.length, 0);
  assert.equal(notOrb.m.list().length + lan.m.list().length, 0);
});

test("reconcile destroys only orphans and marks vanished labs gone", async () => {
  const s = setup({ owned: ["aaaaaaaa", "bbbbbbbb"] });
  await s.m.ensure(req("p1"));
  await settle(s.m);
  await s.m.reconcile(() => true);
  assert.deepEqual(s.calls.down, ["bbbbbbbb"]);
  assert.equal(s.m.list()[0]!.state, "ready");
  // lab no longer present in any runtime -> gone
  const s2 = setup({ owned: [], dir: s.dir });
  const m2 = s2.mk();
  await m2.reconcile(() => true);
  assert.equal(m2.list()[0]!.state, "gone");
  assert.deepEqual(s2.calls.down, []);
});

test("reconcile tears down labs whose chat is gone", async () => {
  const { m, calls } = setup({ owned: ["aaaaaaaa"] });
  await m.ensure(req("p1"));
  await settle(m);
  await m.reconcile(async () => false);
  assert.ok(calls.down.includes("aaaaaaaa"));
  assert.equal(m.list()[0]!.state, "gone");
});

test("TTL reap at 61 min, not at 59", async () => {
  const { m, calls, advance } = setup();
  await m.ensure(req("p1"));
  await settle(m);
  advance(59 * 60_000);
  await m.reapIdle();
  assert.deepEqual(calls.down, []);
  advance(2 * 60_000);
  await m.reapIdle();
  assert.deepEqual(calls.down, ["aaaaaaaa"]);
});

test("check before ready is notReady", async () => {
  let open!: () => void;
  const { m } = setup({ upGate: new Promise<void>((r) => { open = r; }) });
  await m.ensure(req("p1"));
  const r = await m.check("p1", new AbortController().signal);
  assert.equal(r.notReady, true);
  assert.equal(r.envBroken, false);
  open();
  await settle(m);
});

test("check: health failure is envBroken and skips task checks; task pass/fail", async () => {
  let readyz = "ok", svc = 0;
  const { m } = setup({ run: (c) => "kubectl" in c && c.kubectl[1] === "--raw" ? res(readyz) : "kubectl" in c && c.kubectl[0] === "get" ? res("", svc) : res("") });
  await m.ensure(req("p1"));
  await settle(m);
  const sig = new AbortController().signal;
  assert.deepEqual(await m.check("p1", sig), { labId: "aaaaaaaa", envBroken: false, health: [{ id: "api-up", ok: true, observed: "ok" }], checks: [{ id: "svc-exists", ok: true }] });
  svc = 1;
  const miss = await m.check("p1", sig);
  assert.equal(miss.envBroken, true); // exit 1 without NotFound = could not evaluate
  readyz = "nope";
  const broken = await m.check("p1", sig);
  assert.equal(broken.envBroken, true);
  assert.deepEqual(broken.checks, []);
});

test("check: learner miss sets firstFailure, not envBroken", async () => {
  const { m } = setup({ run: (c) => "kubectl" in c && c.kubectl[0] === "get" && c.kubectl[1] !== "--raw" ? { ...res("", 1), stderr: "Error from server (NotFound)" } : res("ok") });
  await m.ensure(req("p1"));
  await settle(m);
  const r = await m.check("p1", new AbortController().signal);
  assert.equal(r.envBroken, false);
  assert.equal(r.firstFailure, "svc-exists");
});

test("check: retrying learner miss that outlasts the budget is a miss, not envBroken", async () => {
  let ticking = false;
  const { m } = setup({ run: (c) => {
    if (ticking) mock.timers.tick(20000);
    return "kubectl" in c && c.kubectl[0] === "get" && c.kubectl[1] !== "--raw" ? { ...res("", 1), stderr: "Error from server (NotFound)" } : res("ok");
  } });
  await m.ensure(req("p1"));
  await settle(m);
  const check = good.checks[0]!;
  check.retry = { times: 100, intervalS: 1 };
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  ticking = true;
  try {
    const r = await m.check("p1", new AbortController().signal);
    assert.equal(r.envBroken, false);
    assert.equal(r.firstFailure, "svc-exists");
    assert.equal(r.checks[0]!.error, undefined);
  } finally { mock.timers.reset(); delete check.retry; }
});

test("a throwing state save after provisioning does not cause an unhandled rejection", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  const warn = mock.method(console, "warn", () => {});
  try {
    const provider: RuntimeProvider = {
      async up() { throw new Error("up failed"); }, async run() { return res("ok"); }, async down() {}, async listOwned() { return []; },
    };
    const m: LabManager = new LabManager({
      ep, templates: new Map([["good", good]]), templatesDir: "/tpl", ledgerPath: join(mkdtempSync(join(tmpdir(), "lhl-mgr-")), "ledger.json"),
      settings: () => DEFAULT_SETTINGS, providerFor: () => provider, measure: async () => ({ usedMiB: 0, capMiB: 16384, freeDiskGiB: 100 }),
      onChange: () => { if (m.list().some((r) => r.state === "failed")) throw new Error("disk full"); },
    });
    await m.ensure(req("p1"));
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    assert.deepEqual(unhandled, []);
    assert.ok(warn.mock.calls.some((c) => /provision of lab/.test(String(c.arguments[0]))));
  } finally { process.off("unhandledRejection", onUnhandled); warn.mock.restore(); }
});

test("touch updates live labs only", async () => {
  const { m, advance } = setup();
  await m.ensure(req("p1"));
  await settle(m);
  advance(1000);
  m.touch("p1");
  assert.equal(m.list()[0]!.lastActivityAt, 1_001_000);
  await m.teardown("aaaaaaaa");
  advance(1000);
  m.touch("p1");
  assert.equal(m.list()[0]!.lastActivityAt, 1_001_000);
});

test("provisioning failure downs the lab and marks failed", async () => {
  const { m, calls } = setup({ run: (c) => "kubectl" in c && c.kubectl[0] === "create" ? { ...res("", 1), stderr: "boom" } : res("ok") });
  await m.ensure(req("p1"));
  await settle(m);
  const rec = m.list()[0]!;
  assert.equal(rec.state, "failed");
  assert.match(rec.error!, /boom/);
  assert.deepEqual(calls.down, ["aaaaaaaa"]);
  // a failed lab of another problem does not block
  assert.equal((await m.ensure(req("p2"))).state, "provisioning");
});

test("teardownIfInactive respects teardownOnConclude and active problem", async () => {
  const off = setup({ settings: { teardownOnConclude: false } });
  await off.m.ensure(req("p1"));
  await settle(off.m);
  await off.m.teardownIfInactive("chat-p1", null);
  assert.deepEqual(off.calls.down, []);
  const on = setup();
  await on.m.ensure(req("p1"));
  await settle(on.m);
  await on.m.teardownIfInactive("chat-p1", "p1");
  assert.deepEqual(on.calls.down, []);
  await on.m.teardownIfInactive("chat-p1", null);
  assert.deepEqual(on.calls.down, ["aaaaaaaa"]);
});

test("ledger survives restart and refuses newer versions", async () => {
  const s = setup();
  await s.m.ensure(req("p1"));
  await settle(s.m);
  s.m.addPulledImages(["x@sha256:1"]);
  const m2 = s.mk();
  assert.equal(m2.list()[0]!.state, "ready");
  assert.equal(m2.list()[0]!.labId, "aaaaaaaa");
  assert.deepEqual(m2.pulledImages(), ["x@sha256:1"]);
  writeFileSync(join(s.dir, "ledger.json"), JSON.stringify({ version: 2, labs: [], pulledImages: [] }));
  assert.throws(() => s.mk(), /unsupported ledger version 2/);
});

test("startup reconcile destroys every owned lab and marks live records gone", async () => {
  const s = setup({ owned: ["aaaaaaaa", "bbbbbbbb"] });
  await s.m.ensure(req("p1"));
  await settle(s.m);
  const m2 = s.mk();
  await m2.reconcile(() => true, { startup: true });
  assert.deepEqual(s.calls.down, ["aaaaaaaa", "bbbbbbbb"]);
  assert.equal(m2.list()[0]!.state, "gone");
  assert.deepEqual(await m2.ensure(req("p1")), { state: "startable" });
});

test("startup reconcile turns a stale provisioning record into gone", async () => {
  let open!: () => void;
  const s = setup({ upGate: new Promise<void>((r) => { open = r; }) });
  await s.m.ensure(req("p1")); // ledger now holds "provisioning"; simulate a restart before it finishes
  const m2 = s.mk();
  assert.equal(m2.list()[0]!.state, "provisioning");
  await m2.reconcile(() => true, { startup: true });
  assert.equal(m2.list()[0]!.state, "gone");
  open();
  await settle(s.m);
});

test("reconcile while a provision finishes does not mark the new lab gone or destroy it later", async () => {
  let open!: () => void;
  const owned = ["bbbbbbbb"];
  const s = setup({ owned, upGate: new Promise<void>((r) => { open = r; }), onDown: async (id) => { if (id === "bbbbbbbb") { open(); await settle(s.m); } } });
  await s.m.ensure(req("p1"));
  await s.m.reconcile(() => true);
  await settle(s.m);
  assert.equal(s.m.list()[0]!.state, "ready");
  owned.push("aaaaaaaa");
  await s.m.reconcile(() => true);
  assert.deepEqual(s.calls.down, ["bbbbbbbb", "bbbbbbbb"]);
  assert.equal(s.m.list()[0]!.state, "ready");
});

test("startup reconcile leaves an in-flight provision alone", async () => {
  let open!: () => void;
  const s = setup({ owned: ["aaaaaaaa"], upGate: new Promise<void>((r) => { open = r; }) });
  await s.m.ensure(req("p1"));
  const rec = s.m.reconcile(() => true, { startup: true });
  open();
  await rec;
  await settle(s.m);
  assert.deepEqual(s.calls.down, []);
  assert.equal(s.m.list()[0]!.state, "ready");
});

test("teardown during provisioning: one down, ends gone, never ready or failed", async () => {
  let open!: () => void;
  const s = setup({ upGate: new Promise<void>((r) => { open = r; }) });
  await s.m.ensure(req("p1"));
  const td = s.m.teardown("aaaaaaaa");
  open();
  await td;
  await settle(s.m);
  assert.deepEqual(s.calls.down, ["aaaaaaaa"]);
  assert.equal(s.m.list()[0]!.state, "gone");
  assert.ok(!s.states.some((x) => /aaaaaaaa:(ready|failed)/.test(x)), s.states.join(" | "));
});

test("takeOver while the holder is still provisioning", async () => {
  let open!: () => void;
  const s = setup({ upGate: new Promise<void>((r) => { open = r; }) });
  await s.m.ensure(req("p1"));
  const r = s.m.takeOver(req("p2"));
  open();
  assert.equal((await r).state, "provisioning");
  await settle(s.m);
  assert.deepEqual(s.calls.down, ["aaaaaaaa"]);
  assert.deepEqual(s.m.list().map((l) => `${l.problemId}:${l.state}`), ["p1:gone", "p2:ready"]);
  assert.ok(!s.states.some((x) => /aaaaaaaa:(ready|failed)/.test(x)), s.states.join(" | "));
});

test("removePulledImages drops only the given refs and persists", () => {
  const { m, mk } = setup();
  m.addPulledImages(["a@sha256:1", "b@sha256:2"]);
  m.removePulledImages(["a@sha256:1", "zzz"]);
  assert.deepEqual(m.pulledImages(), ["b@sha256:2"]);
  assert.deepEqual(mk().pulledImages(), ["b@sha256:2"]);
});
