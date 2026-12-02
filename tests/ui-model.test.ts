import assert from "node:assert/strict";
import test from "node:test";
import { editorModel, fence, inline, observationsModel, plainText } from "../src/ui/model.ts";
import type { LabRecord } from "../src/types.ts";

const lab = (over: Partial<LabRecord> = {}): LabRecord => ({
  labId: "ab12cd34", chatId: "chat-1", problemId: "p1", template: "k8s-basic", templateVersion: 1, params: {},
  runtime: "k3d", state: "ready", createdAt: 0, lastActivityAt: 0,
  handle: { labId: "ab12cd34", runtime: "k3d", kubeconfig: "/data/labs/ab12cd34/kubeconfig", shellTarget: "x", ports: [{ name: "web", host: 30080 }] },
  ...over,
});

test("loading has no lab and an empty submission", () => {
  const m = editorModel({ state: "loading" });
  assert.deepEqual(m.actions, []);
  assert.deepEqual(m.submission, { status: "empty" });
});

test("busy names the holder's template and chat and offers take-over", () => {
  const m = editorModel({ state: "busy", holder: { labId: "ffff0000", chatId: "chat-9", template: "compose-web" } });
  assert.ok(m.body.includes("Busy: lab compose-web from chat chat-9"));
  assert.deepEqual(m.actions, ["takeOver"]);
  assert.deepEqual(m.submission, { status: "empty" });
});

test("startable offers start", () => {
  const m = editorModel({ state: "startable" });
  assert.deepEqual(m.actions, ["start"]);
  assert.deepEqual(m.submission, { status: "empty" });
});

test("refused shows the reason fenced", () => {
  const m = editorModel({ state: "refused", reason: "needs 900 MiB, available 412 MiB" });
  assert.ok(m.body.join("\n").includes("```\nneeds 900 MiB, available 412 MiB\n```"));
  assert.deepEqual(m.submission, { status: "empty" });
});

test("provisioning and failed are unready", () => {
  assert.deepEqual(editorModel({ state: "provisioning", lab: lab({ state: "provisioning" }) }).submission, { status: "unready", value: { labId: "" } });
  const f = editorModel({ state: "failed", lab: lab({ state: "failed", error: "boom" }) });
  assert.deepEqual(f.submission, { status: "unready", value: { labId: "" } });
  assert.deepEqual(f.actions, ["reset"]);
  assert.ok(f.body.join("\n").includes("boom"));
});

test("ready lists connect lines and loopback port links, submits the labId", () => {
  const m = editorModel({ state: "ready", lab: lab() }, { connect: ["kubectl --kubeconfig /data/labs/ab12cd34/kubeconfig get pods"] });
  const text = m.body.join("\n");
  assert.ok(text.includes("```\nkubectl --kubeconfig /data/labs/ab12cd34/kubeconfig get pods\n```"));
  assert.ok(text.includes("[web](http://127.0.0.1:30080)"));
  assert.deepEqual(m.actions, ["check", "reset", "hints"]);
  assert.deepEqual(m.submission, { status: "ready", value: { labId: "ab12cd34" } });
});

test("ready omits hints action when there are no hints", () => {
  assert.deepEqual(editorModel({ state: "ready", lab: lab() }, { hints: [] }).actions, ["check", "reset"]);
});

test("ready with a non-integer port does not emit a link", () => {
  const bad = lab({ handle: { labId: "ab12cd34", runtime: "k3d", shellTarget: "x", ports: [{ name: "x", host: "1)(javascript:" as unknown as number }] } });
  assert.ok(!editorModel({ state: "ready", lab: bad }).body.join("\n").includes("javascript"));
});

test("inline escapes markdown and html; fence outgrows backtick runs", () => {
  assert.equal(inline("<img src=x>*a*\n[l](u)"), "\\<img src=x\\>\\*a\\* \\[l\\](u)");
  assert.equal(fence("a ``` b"), "````\na ``` b\n````");
});

test("observationsModel marks pass/fail with fenced observed/expected", () => {
  const md = observationsModel({
    labId: "ab12cd34", envBroken: false, health: [],
    checks: [
      { id: "pods-ready", ok: true },
      { id: "replicas", ok: false, observed: "1 `x`", expected: "3", msg: "scale <it>" },
    ],
  });
  assert.ok(md.includes("✓ pods-ready"));
  assert.ok(md.includes("✗ replicas"));
  assert.ok(md.includes("```\n1 `x`\n```"));
  assert.ok(md.includes("```\n3\n```"));
  assert.ok(md.includes("scale \\<it\\>"));
  assert.ok(!md.includes("Environment problem"));
});

test("observationsModel shows envBroken banner and health", () => {
  const md = observationsModel({ labId: "a", envBroken: true, health: [{ id: "api", ok: false, error: "timeout" }], checks: [] });
  assert.ok(md.startsWith("**Environment problem — not your mistake**"));
  assert.ok(md.includes("✗ api"));
  assert.ok(md.includes("```\ntimeout\n```"));
});

test("observationsModel handles notReady and garbage", () => {
  assert.match(observationsModel({ labId: "", envBroken: false, notReady: true, health: [], checks: [] }), /not ready/);
  assert.match(observationsModel("nope"), /unavailable/);
  assert.match(observationsModel({ checks: [{ id: 1 }] }), /unavailable/);
});

test("preflightMarkdown lists missing binaries and the LAN fix", async () => {
  const { preflightMarkdown } = await import("../src/ui/dashboard.ts");
  const orb = { kind: "orbstack" as const, socket: "/Users/u/.orbstack/run/docker.sock" };
  const md = preflightMarkdown({ ok: true, reasons: [], engine: orb, bins: { docker: "/d", orb: "/o" }, machinesAllowed: false, templates: ["a"] });
  assert.ok(md.includes("Engine: orbstack (`unix:///Users/u/.orbstack/run/docker.sock`)"), md);
  assert.ok(md.includes("Missing binaries: kubectl, k3d"));
  assert.ok(md.includes("```\norb config set machines.expose_ports_to_lan false\n```"));
  // the LAN fix and the orb binary are OrbStack-only
  assert.ok(!preflightMarkdown({ ok: true, reasons: [], engine: { kind: "colima", socket: "/s" }, bins: { docker: "/d", orb: "/o" }, machinesAllowed: false, templates: [] }).includes("LAN"));
  assert.match(preflightMarkdown({ ok: true, reasons: [], engine: { kind: "colima", socket: "/s" }, bins: { docker: "/d" }, machinesAllowed: false, templates: [] }), /Missing binaries: kubectl, k3d$/);
  assert.ok(!preflightMarkdown({ ok: true, reasons: [], bins: { docker: "/d", kubectl: "/k", k3d: "/k3", orb: "/o" }, machinesAllowed: true, templates: [] }).includes("LAN"));
  assert.match(preflightMarkdown({ ok: false, reasons: ["docker CLI not found"], bins: null, machinesAllowed: false, templates: [] }), /unavailable[\s\S]*docker CLI not found/);
});

test("preflightMarkdown shows the free lab budget or why it is unknown", async () => {
  const { preflightMarkdown } = await import("../src/ui/dashboard.ts");
  const base = { ok: true, reasons: [], bins: { docker: "/d", kubectl: "/k", k3d: "/k3", orb: "/o" }, machinesAllowed: true, templates: ["a"] };
  const md = preflightMarkdown({ ...base, usage: { usedMiB: 3000, capMiB: 8192, freeDiskGiB: 42.25, budgetMiB: 3072, availableMiB: 3072 } });
  assert.ok(md.includes("Free lab budget: 3072 of 3072 MiB (engine memory 3000 / 8192 MiB used, 42.3 GiB disk free)."), md);
  assert.ok(preflightMarkdown({ ...base, usageError: "docker stats failed: boom" }).includes("Resource usage unavailable:\n\n```\ndocker stats failed: boom\n```"));
});

test("taskText shows the rendered task under a Task heading, in every state", () => {
  assert.equal(editorModel({ state: "loading" }).taskText, "");
  const m = editorModel({ state: "busy", holder: { labId: "a", chatId: "c", template: "t" } }, { task: "Scale web to 3 replicas.\nThen check." });
  assert.equal(m.taskText, "**Task**\n\nScale web to 3 replicas\\.\\\nThen check\\.");
});

test("taskText escapes markdown and HTML coming from a param value", () => {
  const t = editorModel({ state: "startable" }, { task: "Create namespace <img src=x onerror=1>[x](javascript:a) `y` *z*\n# h\n- l\n    code" }).taskText;
  const body = t.slice("**Task**\n\n".length);
  for (const ch of ["<", ">", "[", "]", "(", ")", "`", "*", "#", "-"]) {
    assert.ok(!new RegExp(`(^|[^\\\\])\\${ch}`).test(body), `unescaped ${ch} in ${body}`);
  }
  assert.ok(!/^ {4}/m.test(body), "indented code block");
  assert.equal(plainText("a\n\n\nb"), "a\n\nb");
});
