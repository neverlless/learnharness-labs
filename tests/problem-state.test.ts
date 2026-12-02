import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { activeLabProblemId, PLUGIN_ID } from "../src/labs/problem-state.ts";

const load = (n: string) => JSON.parse(readFileSync(new URL(`./fixtures/sessions/${n}.json`, import.meta.url), "utf8")).messages;

test("PLUGIN_ID", () => assert.equal(PLUGIN_ID, "orbstack-labs"));
test("active lab problem", () => assert.equal(activeLabProblemId(load("active")), "lab-1"));
test("clean conclude frees", () => assert.equal(activeLabProblemId(load("concluded")), null));
test("dismissal marker frees", () => assert.equal(activeLabProblemId(load("dismissed")), null));
test("errored conclude does not free", () => assert.equal(activeLabProblemId(load("errored-conclude")), "lab-1"));
test("native problem active -> null", () => assert.equal(activeLabProblemId(load("native-active")), null));
test("other plugin active -> null", () => assert.equal(activeLabProblemId(load("other-plugin-active")), null));
test("empty record -> null", () => assert.equal(activeLabProblemId([]), null));
test("uninterpretable shapes -> unknown", () => {
  assert.equal(activeLabProblemId({}), "unknown");
  assert.equal(activeLabProblemId(undefined), "unknown");
  assert.equal(activeLabProblemId([{ id: "x", content: [] }]), "unknown");
  assert.equal(activeLabProblemId([{ role: "assistant" }]), "unknown");
  const m = load("active");
  m[2].details.pluginProblem = { pluginId: 5 };
  assert.equal(activeLabProblemId(m), "unknown");
});
