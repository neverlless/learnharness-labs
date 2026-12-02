import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTemplates, resolveParams, render, renderSolutionText, renderTask, ParamError } from "../src/spec/load.ts";

const FX = new URL("./fixtures/templates/", import.meta.url).pathname;
const only = (name: string) => { const d = mkdtempSync(join(tmpdir(), "tpl-")); cpSync(join(FX, name), join(d, name), { recursive: true }); return d; };
const good = () => loadTemplates(only("good")).get("good")!;

test("good loads", () => {
  assert.equal(good().title, "Expose a Deployment via a Service");
  assert.equal(loadTemplates(only("good"), ["k8s_api_ready", "resource_exists"]).size, 1);
});

test("unknown check rejected when knownChecks given", () => {
  assert.throws(() => loadTemplates(only("good"), ["k8s_api_ready"]), /unknown check "resource_exists"/);
});

test("bad-port rejected with message naming service", () => {
  assert.throws(() => loadTemplates(only("bad-port")), /service web: port "8080:80"/);
});

test("kubectl cmd in compose template rejected", () => {
  assert.throws(() => loadTemplates(only("bad-cmd")), /kubectl commands require runtime k3d/);
});

test("fixture dir with all templates lists every invalid one", () => {
  assert.throws(() => loadTemplates(FX), (e: Error) => /bad-cmd/.test(e.message) && /bad-port/.test(e.message));
});

test("resolveParams default + range error", () => {
  const t = good();
  assert.deepEqual(resolveParams(t, {}), { replicas: 2, port: 80 });
  assert.deepEqual(resolveParams(t, { replicas: 3 }), { replicas: 3, port: 80 });
  assert.throws(() => resolveParams(t, { replicas: 9 }), (e: ParamError) => e.messages.includes("replicas must be ≤ 3"));
  assert.throws(() => resolveParams(t, { port: 81, nope: 1 }), (e: ParamError) => e.messages.length === 2);
});

test("render does not split argv elements", () => {
  assert.deepEqual(render(["--image={{images.0}}"], { "images.0": "a b@sha256:x" }), ["--image=a b@sha256:x"]);
});

test("render unknown var throws", () => {
  assert.throws(() => render("{{nope}}", {}), /unknown template variable/);
});

test("renderTask and renderSolutionText", () => {
  const t = good();
  assert.equal(renderTask(t, resolveParams(t, {})), "Expose deployment `web` in namespace `lab` via a Service named `web` on port 80.\n");
  assert.equal(renderSolutionText(t, resolveParams(t, { port: 8080 })), "kubectl -n lab expose deploy web --port=8080 --target-port=80");
});

test("runtime-only vars in task or solution rejected at load", () => {
  for (const [from, to] of [["on port {{port}}", "at {{kubeconfig}}"], ["--port={{port}}", "--port={{labId}}"]] as const) {
    const d = only("good");
    const f = join(d, "good", "lab.yaml");
    writeFileSync(f, readFileSync(f, "utf8").replace(from, to));
    assert.throws(() => loadTemplates(d), /unknown template variable/);
  }
});
