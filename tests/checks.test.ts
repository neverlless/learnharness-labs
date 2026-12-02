import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { runChecks } from "../src/checks/run.ts";
import { PRIMITIVES } from "../src/checks/primitives.ts";
import { loadTemplates } from "../src/spec/load.ts";
import type { Cmd, ExecResult, Endpoint, LabHandle } from "../src/types.ts";

const res = (stdout = "", code: number | null = 0, stderr = ""): ExecResult => ({ code, stdout, stderr, timedOut: false, truncated: false });
const handle = { labId: "aaaaaaaa", runtime: "k3d", shellTarget: "x", ports: [] } as LabHandle;
function fake(script: (cmd: Cmd, n: number) => ExecResult) {
  const calls: Cmd[] = [];
  const provider = { run: async (_e: Endpoint, _h: LabHandle, cmd: Cmd) => { calls.push(cmd); return script(cmd, calls.length); } };
  const go = (specs: any[], extra: object = {}) =>
    runChecks({ provider, ep: {} as Endpoint, handle, specs, totalMs: 60000, perCheckMs: 1000, sleep: async () => {}, ...extra });
  return { calls, go };
}

test("stops at first failure", async () => {
  const f = fake((c) => ("kubectl" in c && c.kubectl[1] === "--raw" ? res("ok") : res("", 1, 'Error from server (NotFound): x not found')));
  const o = await f.go([
    { id: "a", check: "k8s_api_ready" }, { id: "b", check: "resource_exists", kind: "svc", ns: "lab", name: "web", msg: "no svc" }, { id: "c", check: "k8s_api_ready" },
  ]);
  assert.deepEqual(o.map((x) => [x.id, x.ok]), [["a", true], ["b", false]]);
  assert.equal(o[1]!.msg, "no svc");
  assert.equal(o[1]!.error, undefined);
});

test("retry succeeds on 3rd attempt", async () => {
  const f = fake((_c, n) => (n < 3 ? res("", 1, "NotFound") : res("pod/x")));
  const o = await f.go([{ id: "a", check: "resource_exists", kind: "pod", ns: "n", name: "x", retry: { times: 5, intervalS: 1 } }]);
  assert.equal(o[0]!.ok, true);
  assert.equal(f.calls.length, 3);
});

test("jsonpath_equals reports observed/expected", async () => {
  const f = fake(() => res("8080"));
  const o = await f.go([{ id: "port", check: "jsonpath_equals", of: "service/web", ns: "lab", jsonpath: "{.spec.ports[0].port}", expected: "80" }]);
  assert.deepEqual(o[0]!, { id: "port", ok: false, observed: "8080", expected: "80" });
});

test("observe adds extra read on failure", async () => {
  const f = fake((c) => ("kubectl" in c && c.kubectl[1] === "endpoints" ? res("") : res('{"app":"x"}')));
  const o = await f.go([{ id: "sel", check: "endpoints_nonempty", ns: "lab", name: "web", observe: { jsonpath: "{.spec.selector}", of: "service/web" } }]);
  assert.equal(o[0]!.ok, false);
  assert.equal(o[0]!.observed, '{"app":"x"}');
});

test("budget exhausted after retries keeps the last learner miss", async () => {
  const f = fake(() => res("", 1, "NotFound"));
  const o = await f.go([{ id: "a", check: "resource_exists", kind: "pod", ns: "n", name: "x", msg: "no pod", retry: { times: 100, intervalS: 1 } }],
    { totalMs: 30, sleep: () => new Promise((r) => setTimeout(r, 20)) });
  assert.deepEqual(o, [{ id: "a", ok: false, msg: "no pod" }]);
  assert.ok(f.calls.length < 100);
});

test("budget exhausted before any attempt is an error", async () => {
  const f = fake(() => res("ok"));
  const o = await f.go([{ id: "a", check: "k8s_api_ready" }], { totalMs: 0 });
  assert.deepEqual(o, [{ id: "a", ok: false, error: "time budget exceeded" }]);
  assert.equal(f.calls.length, 0);
});

test("http_probe host refuses non-127.0.0.1, no request", async () => {
  const f = fake(() => res(""));
  const o = await f.go([{ id: "h", check: "http_probe", from: "host", url: "http://example.com:8080/", contains: "x" }]);
  assert.equal(o[0]!.ok, false);
  assert.match(o[0]!.error!, /127\.0\.0\.1/);
  assert.equal(f.calls.length, 0);
});

test("in-cluster http_probe: busybox pod via kubectl; error without probeImage", async () => {
  const f = fake(() => res("<h1>nginx</h1>"));
  const spec = { id: "r", check: "http_probe", from: "in-cluster", ns: "lab", url: "http://web.lab:80", contains: "nginx" };
  assert.equal((await f.go([spec]))[0]!.error, "in-cluster http_probe needs a probe image (busybox) in template images");
  const o = await f.go([spec], { probeImage: "busybox@sha256:abc" });
  assert.equal(o[0]!.ok, true);
  const argv = (f.calls[0] as { kubectl: string[] }).kubectl;
  assert.match(argv[1]!, /^ll-probe-[0-9a-f]{6}$/);
  assert.ok(argv.includes("--image=busybox@sha256:abc") && argv.includes("lab"));
});

test("in-cluster http_probe: wget failure is a miss, other kubectl run failures are errors", async () => {
  const spec = { id: "r", check: "http_probe", from: "in-cluster", ns: "lab", url: "http://web.lab:80", contains: "nginx" };
  const go = (r: ExecResult) => fake(() => r).go([spec], { probeImage: "busybox@sha256:abc" });
  const miss = (await go(res("", 1, "wget: can't connect to remote host (10.43.0.10): Connection refused\npod lab/ll-probe-abc terminated (Error)")))[0]!;
  assert.equal(miss.ok, false);
  assert.equal(miss.error, undefined);
  assert.match(miss.observed!, /Connection refused/);
  for (const stderr of ['Error from server (Forbidden): pods "ll-probe-abc" is forbidden: exceeded quota', "error: timed out waiting for the condition",
    'Error from server (InternalError): Internal error occurred', "pod lab/ll-probe-abc ErrImagePull"]) {
    const o = (await go(res("", 1, stderr)))[0]!;
    assert.equal(o.ok, false);
    assert.equal(o.error, stderr);
  }
  assert.equal((await go({ ...res("", null), timedOut: true }))[0]!.error, "timed out");
});

test("observed capped at 8 KiB; compose/machine run in lab", async () => {
  const f = fake(() => res("y".repeat(20000)));
  const o = await f.go([{ id: "j", check: "jsonpath_equals", of: "a/b", ns: "n", jsonpath: "{.x}", expected: "z" }]);
  assert.equal(o[0]!.observed!.length, 8192);
  const g = fake(() => res());
  await g.go([{ id: "s", check: "compose_healthy", service: "web" }, { id: "m", check: "machine_running" }]);
  assert.deepEqual(g.calls, [{ in: "web", argv: ["true"] }, { in: "root", argv: ["true"] }]);
});

test("loadTemplates(PRIMITIVES) rejects unknown check name", () => {
  const FX = new URL("./fixtures/templates/good", import.meta.url).pathname;
  const d = mkdtempSync(join(tmpdir(), "tpl-"));
  cpSync(FX, join(d, "good"), { recursive: true });
  assert.equal(loadTemplates(d, PRIMITIVES).size, 1);
  const f = join(d, "good", "lab.yaml");
  writeFileSync(f, readFileSync(f, "utf8").replace("check: k8s_api_ready", "check: bogus_check"));
  assert.throws(() => loadTemplates(d, PRIMITIVES), /unknown check "bogus_check"/);
});

const listen = (h: Parameters<typeof createServer>[1]) => new Promise<Server>((r) => { const s = createServer(h); s.listen(0, "127.0.0.1", () => r(s)); });
const portOf = (s: Server) => (s.address() as AddressInfo).port;

test("host http_probe does not follow redirects", async () => {
  let hits = 0;
  const target = await listen((_q, res) => { hits++; res.end("SECRET"); });
  const redir = await listen((_q, res) => { res.writeHead(302, { location: `http://127.0.0.1:${portOf(target)}/` }); res.end("moved"); });
  try {
    const o = await fake(() => res()).go([{ id: "h", check: "http_probe", from: "host", url: `http://127.0.0.1:${portOf(redir)}/`, contains: "SECRET" }]);
    assert.equal(o[0]!.ok, false);
    assert.equal(o[0]!.observed, "moved");
    assert.equal(hits, 0);
  } finally { redir.close(); target.close(); }
});
