import { test } from "node:test";
import assert from "node:assert/strict";
import { createExec } from "../src/runtime/exec.ts";

const exec = createExec({ PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" });
const node = process.execPath;

test("env is allowlisted", async () => {
  process.env.SECRET_TOKEN = "x";
  const r = await exec(node, ["-e", "console.log(JSON.stringify(process.env))"], { timeoutMs: 5000, env: { FOO: "1" } });
  const keys = Object.keys(JSON.parse(r.stdout));
  const allowed = new Set(["PATH", "HOME", "LANG", "FOO", "__CF_USER_TEXT_ENCODING"]); // last one: injected by macOS on exec
  assert.ok(keys.every((k) => allowed.has(k)), keys.join(","));
  assert.ok(!keys.includes("SECRET_TOKEN"));
});

test("argv is not shell-interpreted", async () => {
  const r = await exec(node, ["-e", "console.log(process.argv[1])", "a; rm -rf ~"], { timeoutMs: 5000 });
  assert.equal(r.stdout, "a; rm -rf ~\n");
});

test("timeout kills process group", async () => {
  const script = `const {spawn}=require("child_process");
const c=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});
console.log(c.pid);setInterval(()=>{},1000);`;
  const t0 = Date.now();
  const r = await exec(node, ["-e", script], { timeoutMs: 300 });
  assert.equal(r.timedOut, true);
  assert.ok(Date.now() - t0 < 2000);
  const pid = Number(r.stdout.trim());
  assert.ok(pid > 0);
  await new Promise((res) => setTimeout(res, 100));
  assert.throws(() => process.kill(pid, 0));
});

test("output capped", async () => {
  const r = await exec(node, ["-e", "process.stdout.write('x'.repeat(100*1024))"], { timeoutMs: 5000, maxOutputBytes: 8192 });
  assert.ok(r.stdout.length <= 8192);
  assert.equal(r.truncated, true);
});

test("abort signal", async () => {
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 200);
  const r = await exec(node, ["-e", "setInterval(()=>{},1000)"], { timeoutMs: 10000, signal: ac.signal });
  assert.equal(r.code, null);
  assert.equal(r.timedOut, false);
});
