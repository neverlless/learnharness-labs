import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginBackendContext } from "learnharness-plugin-api";
import { createBackend, type BackendDeps, type Manager } from "../src/backend.ts";
import { GuardError } from "../src/runtime/guard.ts";
import type { CheckReport, Endpoint, ExecResult, LabRecord } from "../src/types.ts";

const session = (n: string) => JSON.parse(readFileSync(new URL(`./fixtures/sessions/${n}.json`, import.meta.url), "utf8"));
const IMAGE = "nginx@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise<void>((r) => setImmediate(r)); };
const res = (code = 0, stderr = ""): ExecResult => ({ code, stdout: "", stderr, timedOut: false, truncated: false });

const HANDLERS = ["labs.preflight", "labs.ensure", "labs.takeOver", "labs.reset", "labs.check", "labs.get", "labs.list",
  "labs.teardown", "labs.teardownAll", "labs.prepull", "labs.pruneImages", "settings.get", "settings.save"];

function lab(o: Partial<LabRecord> = {}): LabRecord {
  return { labId: "aaaaaaaa", chatId: "chat1", problemId: "p1", template: "good", templateVersion: 1, params: { replicas: 2, port: 80 },
    runtime: "k3d", state: "ready", createdAt: 0, lastActivityAt: 0, handle: { labId: "aaaaaaaa", runtime: "k3d", kubeconfig: "/kc", shellTarget: "", ports: [] }, ...o };
}

function fakeManager(labs: LabRecord[] = [lab()]) {
  const calls: { name: string; args: unknown[] }[] = [];
  const rec = (name: string, ret: unknown = undefined) => async (...args: unknown[]) => { calls.push({ name, args }); return ret; };
  let pulled: string[] = [];
  const report: CheckReport = { labId: "aaaaaaaa", envBroken: false, health: [{ id: "api-up", ok: true }], checks: [{ id: "svc-exists", ok: true }] };
  const m: Manager & { checkImpl: (p: string, s: AbortSignal) => Promise<CheckReport> } = {
    checkImpl: async () => report,
    ensure: rec("ensure", { state: "provisioning" }) as Manager["ensure"],
    takeOver: rec("takeOver", { state: "provisioning" }) as Manager["takeOver"],
    reset: rec("reset", { state: "provisioning" }) as Manager["reset"],
    check: (p, s) => { calls.push({ name: "check", args: [p, s] }); return m.checkImpl(p, s); },
    connectLines: () => ["export KUBECONFIG=/kc"],
    teardown: rec("teardown") as Manager["teardown"],
    teardownAll: rec("teardownAll") as Manager["teardownAll"],
    teardownIfInactive: rec("teardownIfInactive") as Manager["teardownIfInactive"],
    reconcile: rec("reconcile") as Manager["reconcile"],
    reapIdle: rec("reapIdle") as Manager["reapIdle"],
    list: () => labs,
    addPulledImages: (refs) => { pulled = [...new Set([...pulled, ...refs])]; },
    removePulledImages: (refs) => { pulled = pulled.filter((r) => !refs.includes(r)); },
    pulledImages: () => pulled,
  };
  return { m, calls, report, names: () => calls.map((c) => c.name) };
}

function setup(o: { deps?: BackendDeps; manager?: ReturnType<typeof fakeManager>; exec?: (argv: readonly string[]) => ExecResult } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "lhl-be-"));
  cpSync(new URL("./fixtures/templates/good", import.meta.url), join(dir, "code/templates/good"), { recursive: true });
  const reg = { problems: [] as any[], instructions: [] as any[], handlers: new Map<string, (i: unknown) => any>(), listeners: [] as ((e: any) => void)[], emits: [] as unknown[][], cleanups: [] as (() => unknown)[] };
  const sessions = new Map<string, unknown>();
  const ac = new AbortController();
  const ctx = {
    manifest: { id: "orbstack-labs" }, directory: join(dir, "code"), dataDirectory: join(dir, "data"), signal: ac.signal,
    cleanup: (f: () => unknown) => reg.cleanups.push(f),
    learning: { getSession: (id: string) => { const v = sessions.get(id); if (v instanceof Error) throw v; return v ?? null; } },
    registerProblemType: (d: unknown) => { reg.problems.push(d); return () => {}; },
    registerInstructions: (c: unknown) => { reg.instructions.push(c); return () => {}; },
    handle: (n: string, f: (i: unknown) => unknown) => { reg.handlers.set(n, f); return () => {}; },
    events: { on: (l: (e: unknown) => void) => { reg.listeners.push(l); return () => {}; }, emit: (t: string, d: unknown) => reg.emits.push([t, d]) },
  } as unknown as PluginBackendContext;
  const fm = o.manager ?? fakeManager();
  const execCalls: string[][] = [];
  const ep: Endpoint = { kind: "orbstack", bins: { docker: "/usr/local/bin/docker" }, dockerArgs: ["--context", "orbstack"], machinesAllowed: true, labsDir: join(dir, "data/labs"),
    exec: async (bin, argv) => { execCalls.push([bin, ...argv]); return o.exec ? o.exec(argv) : res(); } };
  const deps: BackendDeps = o.deps ?? { createEndpoint: async () => ep, createManager: () => fm.m };
  const dispose = createBackend(ctx, deps);
  const call = (name: string, input?: unknown) => reg.handlers.get(name)!(input);
  return { reg, sessions, fm, execCalls, dispose, call, problem: () => reg.problems[0], fire: (e: unknown) => reg.listeners.forEach((l) => l(e)) };
}

const payload = (o: Record<string, unknown> = {}) => ({ template: "good", templateVersion: 1, params: {}, ...o });
const input = (p: unknown, statement = "Expose deployment web on port 80 with 2 replicas") =>
  ({ chatId: "chat1", contractVersion: 1, input: { statement, mode: "composition", modelSolution: "x", payload: p } });

test("registers lab problem type, schemas and every handler", async () => {
  const s = setup();
  const d = s.problem();
  assert.equal(d.id, "lab");
  assert.equal(d.contractVersion, 1);
  assert.equal(d.tool.toolName, "lab_problem");
  assert.deepEqual(d.problemSchema.properties, { template: { type: "string" }, templateVersion: { type: "integer" }, params: { type: "object" } });
  assert.deepEqual(d.problemSchema.required, ["template", "templateVersion", "params"]);
  assert.deepEqual(d.submissionSchema.properties, { labId: { type: "string" }, note: { type: "string" } });
  assert.deepEqual(d.submissionSchema.required, ["labId"]);
  assert.deepEqual([...s.reg.handlers.keys()].sort(), [...HANDLERS].sort());
  await s.dispose();
});

test("validateProblem", async () => {
  const s = setup();
  const v = s.problem().validateProblem;
  assert.match(v(input(payload({ template: "nope" })))[0], /unknown lab template nope/);
  assert.match(v(input(payload({ templateVersion: 2 })))[0], /version 1/);
  assert.deepEqual(v(input(payload({ params: { replicas: 9 } }))), ["replicas must be ≤ 3"]);
  assert.deepEqual(v(input(payload({ params: { port: 8080 } }))), ["statement must mention port=8080; copy the template task text"]);
  assert.equal(v(input(payload())), undefined);
  await s.dispose();
});

test("processSubmission returns the manager report, notReady for a foreign labId", async () => {
  const s = setup();
  const ps = s.problem().processSubmission;
  const ctx = (labId: string) => ({ ...input(payload()), problemId: "p1", submission: { labId }, thinking: "", signal: new AbortController().signal });
  assert.deepEqual(await ps(ctx("aaaaaaaa")), s.fm.report);
  assert.deepEqual(await ps(ctx("bbbbbbbb")), { labId: "bbbbbbbb", envBroken: false, notReady: true, health: [], checks: [] });
  assert.equal(s.fm.names().filter((n) => n === "check").length, 1);
  await s.dispose();
});

test("processSubmission: lab not ready -> notReady, never checks", async () => {
  const s = setup({ manager: fakeManager([lab({ state: "provisioning" })]) });
  const r = await s.problem().processSubmission({ ...input(payload()), problemId: "p1", submission: { labId: "aaaaaaaa" }, thinking: "", signal: new AbortController().signal });
  assert.equal(r.notReady, true);
  assert.ok(!s.fm.names().includes("check"));
  await s.dispose();
});

test("processSubmission aborts the check at 60 s", async () => {
  const fm = fakeManager();
  let seen: AbortSignal | undefined;
  fm.m.checkImpl = (_p, sig) => { seen = sig; return new Promise((r) => sig.addEventListener("abort", () => r({ ...fm.report, envBroken: true }))); };
  const s = setup({ manager: fm });
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const p = s.problem().processSubmission({ ...input(payload()), problemId: "p1", submission: { labId: "aaaaaaaa" }, thinking: "", signal: new AbortController().signal });
    await flush();
    mock.timers.tick(59999);
    assert.equal(seen!.aborted, false);
    mock.timers.tick(1);
    assert.equal((await p).envBroken, true);
    assert.equal(seen!.aborted, true);
  } finally { mock.timers.reset(); }
  await s.dispose();
});

test("instructions for practice carry each template's task and solution", async () => {
  const s = setup();
  assert.equal(s.reg.instructions.length, 1);
  const { agents, text } = s.reg.instructions[0];
  assert.deepEqual(agents, ["practice"]);
  assert.match(text, /### good \(version 1\)/);
  assert.ok(text.includes("Expose deployment `web` in namespace `lab` via a Service named `web` on port 80."));
  assert.ok(text.includes("kubectl -n lab expose deploy web --port=80 --target-port=80"));
  assert.match(text, /modelSolution/);
  await s.dispose();
});

test("turn-settled and record-changed tear down inactive labs; unknown shape keeps them", async () => {
  const s = setup();
  s.sessions.set("c-active", session("active"));
  s.sessions.set("c-dismissed", session("dismissed"));
  s.sessions.set("c-weird", { messages: {} });
  await flush();
  s.fire({ type: "turn-settled", chatId: "c-active" });
  s.fire({ type: "record-changed", chatId: "c-dismissed" });
  s.fire({ type: "turn-settled", chatId: "c-weird" });
  s.fire({ type: "chats-changed" });
  await flush();
  const td = s.fm.calls.filter((c) => c.name === "teardownIfInactive").map((c) => c.args);
  assert.deepEqual(td, [["c-active", "lab-1"], ["c-dismissed", null]]);
  await s.dispose();
});

test("preflight failure: everything registered, ensure refused with reasons", async () => {
  const s = setup({ deps: { createEndpoint: async () => { throw new GuardError(["docker context \"orbstack\" missing"]); } } });
  assert.equal(s.reg.problems.length, 1);
  assert.equal(s.reg.handlers.size, HANDLERS.length);
  const pf = await s.call("labs.preflight");
  assert.equal(pf.ok, false);
  assert.deepEqual(pf.reasons, ["docker context \"orbstack\" missing"]);
  assert.deepEqual(await s.call("labs.ensure", { chatId: "c", problemId: "p", template: "good", params: {} }), { state: "refused", reason: "docker context \"orbstack\" missing" });
  await assert.rejects(s.call("labs.ensure", { chatId: "c", problemId: "p", template: "nope", params: {} }), /unknown lab template/);
  await assert.rejects(s.call("labs.ensure", { chatId: "c", problemId: "p", template: "good" }), /params/);
  await s.dispose();
});

test("reconcile at activation and every 5 min; cleanup tears down and stops the interval", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    const s = setup();
    await flush();
    assert.deepEqual(s.fm.calls.filter((c) => c.name === "reconcile").map((c) => c.args[1]), [{ startup: true }]);
    const chatExists = s.fm.calls[0]!.args[0] as (id: string) => boolean;
    s.sessions.set("c1", { messages: [] });
    assert.equal(chatExists("c1"), true);
    assert.equal(chatExists("c2"), false);
    s.sessions.set("c3", new Error("chat c3 not found"));
    s.sessions.set("c4", new Error("EACCES: permission denied"));
    assert.equal(chatExists("c3"), false);
    assert.equal(chatExists("c4"), true);
    mock.timers.tick(300000);
    await flush();
    assert.deepEqual(s.fm.names(), ["reconcile", "reconcile", "reapIdle"]);
    assert.equal(s.reg.cleanups.length, 1);
    await s.reg.cleanups[0]!();
    assert.ok(s.fm.names().includes("teardownAll"));
    mock.timers.tick(600000);
    await flush();
    assert.equal(s.fm.names().filter((n) => n === "reconcile").length, 2);
  } finally { mock.timers.reset(); }
});

test("ensure waits for startup reconcile and passes a validated request", async () => {
  const s = setup();
  await s.call("labs.ensure", { chatId: "c", problemId: "p", template: "good", params: { port: 8080 }, start: true });
  assert.deepEqual(s.fm.names(), ["reconcile", "ensure"]);
  assert.deepEqual(s.fm.calls[1]!.args[0], { chatId: "c", problemId: "p", template: "good", params: { port: 8080 }, start: true });
  await s.dispose();
});

test("labs.get renders task, hints only when ready, connect lines", async () => {
  const s = setup();
  const g = await s.call("labs.get", { problemId: "p1" });
  assert.equal(g.lab.labId, "aaaaaaaa");
  assert.match(g.task, /on port 80\./);
  assert.deepEqual(g.hints, ["kubectl expose --help"]);
  assert.deepEqual(g.connect, ["export KUBECONFIG=/kc"]);
  assert.deepEqual(await s.call("labs.get", { problemId: "zzz" }), { lab: null, task: "", hints: [], connect: [] });
  await s.dispose();
  const p = setup({ manager: fakeManager([lab({ state: "provisioning" })]) });
  assert.deepEqual((await p.call("labs.get", { problemId: "p1" })).hints, []);
  await p.dispose();
});

test("prepull records pulled images; prune removes only those, never forced", async () => {
  const s = setup({ exec: (argv) => (argv[2] === "rmi" ? res(1, "image is being used by running container") : res()) });
  assert.deepEqual(await s.call("labs.prepull"), { pulled: [IMAGE], failed: [] });
  assert.deepEqual(s.fm.m.pulledImages(), [IMAGE]);
  const r = await s.call("labs.pruneImages");
  assert.deepEqual(r, { removed: [], failed: [{ ref: IMAGE, error: "image is being used by running container" }] });
  assert.deepEqual(s.execCalls, [
    ["/usr/local/bin/docker", "--context", "orbstack", "pull", IMAGE],
    ["/usr/local/bin/docker", "--context", "orbstack", "rmi", IMAGE],
  ]);
  await s.dispose();
});

test("settings save validates and persists", async () => {
  const s = setup();
  assert.equal((await s.call("settings.get")).memBudgetMiB, 3072);
  await assert.rejects(s.call("settings.save", { memBudgetMiB: 10 }), /memBudgetMiB/);
  assert.equal((await s.call("settings.save", { idleTtlMin: 30 })).idleTtlMin, 30);
  assert.equal((await s.call("settings.get")).idleTtlMin, 30);
  await s.dispose();
});

test("manager state changes emit labs-changed", async () => {
  const fm = fakeManager();
  let onChange: (() => void) | undefined;
  const s = setup({ deps: { createEndpoint: async () => ({} as Endpoint), createManager: (o) => { onChange = o.onChange; return fm.m; } } });
  await flush();
  onChange!();
  assert.deepEqual(s.reg.emits, [["labs-changed", {}]]);
  await s.dispose();
});

test("successful prune removes the ref from pulledImages; next prune does not touch it", async () => {
  const s = setup();
  await s.call("labs.prepull");
  assert.deepEqual(await s.call("labs.pruneImages"), { removed: [IMAGE], failed: [] });
  assert.deepEqual(s.fm.m.pulledImages(), []);
  assert.deepEqual(await s.call("labs.pruneImages"), { removed: [], failed: [] });
  assert.equal(s.execCalls.filter((c) => c[3] === "rmi").length, 1);
  await s.dispose();
});
