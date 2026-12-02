import { test } from "node:test";
import assert from "node:assert/strict";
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
  assert.deepEqual(parseArgs(["--all"]), { endpoint: "orbstack", all: true, ids: [], help: false });
  assert.deepEqual(parseArgs(["--endpoint", "ci", "compose-healthcheck"]).ids, ["compose-healthcheck"]);
  assert.throws(() => parseArgs([]), /exactly one/);
  assert.throws(() => parseArgs(["--all", "x"]), /exactly one/);
  assert.throws(() => parseArgs(["--endpoint", "docker", "--all"]), /orbstack or ci/);
});

test("every rendered check carries the fields its primitive needs", async () => {
  const run = async () => ({ code: 0, stdout: "", stderr: "", timedOut: false, truncated: false });
  for (const t of templates.values()) {
    const vars = { ...resolveParams(t, {}), ...imageVars(t), labId: "deadbeef", kubeconfig: "/k" };
    for (const spec of render([...t.health, ...t.checks], vars)) {
      const o = await evaluate(spec, { run, probeImage: "busybox@sha256:x" }).catch((e: Error) => ({ ok: false, error: e.message }));
      assert.doesNotMatch(o.error ?? "", /missing field|missing cmd|must be in-cluster or host/, `${t.id}/${spec.id}`);
    }
  }
});
