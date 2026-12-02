import { randomBytes } from "node:crypto";
import type { Cmd, ExecResult } from "../types.ts";
import type { CheckSpec } from "../spec/schema.ts";

export type Run = (cmd: Cmd) => Promise<ExecResult>;
export interface Ctx { run: Run; probeImage?: string }
/** ok=false with `error` means the check could not be evaluated (not a learner failure). */
export interface Outcome { ok: boolean; observed?: string; expected?: string; error?: string }

type S = CheckSpec & Record<string, unknown>;
const str = (s: S, k: string): string => {
  const v = s[k];
  if (typeof v !== "string" && typeof v !== "number") throw new Error(`check ${s.check}: missing field "${k}"`);
  return String(v);
};
const kubectl = (...argv: string[]): Cmd => ({ kubectl: argv });
const bad = (r: ExecResult): string | undefined =>
  r.timedOut ? "timed out" : r.code === null ? "command did not run" : undefined;
const fail = (r: ExecResult): Outcome => ({ ok: false, error: bad(r) ?? (r.stderr.trim() || r.stdout.trim() || `exit ${r.code}`) });

/** Failure of a kubectl get: NotFound is a learner-visible miss, anything else is an error. */
const missOrError = (r: ExecResult): Outcome =>
  !bad(r) && /NotFound|not found/i.test(r.stderr) ? { ok: false } : fail(r);

async function probeHost(url: string, contains: string): Promise<Outcome> {
  let u: URL;
  try { u = new URL(url); } catch { return { ok: false, error: `invalid url ${url}` }; }
  if (u.protocol !== "http:" || u.hostname !== "127.0.0.1") return { ok: false, error: "host probes are limited to http://127.0.0.1" };
  try {
    const body = await (await fetch(u, { redirect: "manual", signal: AbortSignal.timeout(3000) })).text();
    return { ok: body.includes(contains), observed: body };
  } catch (e) { return { ok: false, error: (e as Error).message }; }
}

const prims: Record<string, (s: S, c: Ctx) => Promise<Outcome>> = {
  async resource_exists(s, { run }) {
    const r = await run(kubectl("get", str(s, "kind"), str(s, "name"), "-n", str(s, "ns"), "-o", "name"));
    return r.code === 0 ? { ok: true } : missOrError(r);
  },
  async jsonpath_equals(s, { run }) {
    const expected = str(s, "expected");
    const r = await run(kubectl("get", str(s, "of"), "-n", str(s, "ns"), "-o", `jsonpath=${str(s, "jsonpath")}`));
    if (r.code !== 0) return missOrError(r);
    return { ok: r.stdout === expected, observed: r.stdout, expected };
  },
  async endpoints_nonempty(s, { run }) {
    const r = await run(kubectl("get", "endpoints", str(s, "name"), "-n", str(s, "ns"), "-o", "jsonpath={.subsets[*].addresses[*].ip}"));
    return r.code === 0 ? { ok: r.stdout.trim() !== "" } : missOrError(r);
  },
  async http_probe(s, { run, probeImage }) {
    const url = str(s, "url"), contains = str(s, "contains");
    if (s.from === "host") return probeHost(url, contains);
    if (s.from !== "in-cluster") return { ok: false, error: `http_probe: "from" must be in-cluster or host` };
    if (!probeImage) return { ok: false, error: "in-cluster http_probe needs a probe image (busybox) in template images" };
    const r = await run(kubectl("run", `ll-probe-${randomBytes(3).toString("hex")}`, "--rm", "-i", "--restart=Never", `--image=${probeImage}`, "-n", str(s, "ns"), "--", "wget", "-qO-", "-T3", url));
    if (r.code === 0) return { ok: r.stdout.includes(contains), observed: r.stdout };
    // only the probe pod exiting non-zero (wget failed) is the learner's miss; admission, RBAC, image pull, API errors are not
    const out = `${r.stderr}\n${r.stdout}`.trim();
    return !bad(r) && /terminated \(Error\)|\bwget: /.test(out) ? { ok: false, observed: out } : fail(r);
  },
  async cmd_succeeds(s, { run }) {
    const cmd = s.cmd as Cmd | undefined;
    if (!cmd || typeof cmd !== "object" || !("kubectl" in cmd || "in" in cmd)) return { ok: false, error: "cmd_succeeds: missing cmd" };
    const r = await run(cmd);
    const out = r.stdout + r.stderr;
    if (r.code !== 0) return { ok: false, observed: out, error: bad(r) };
    const want = s.stdoutContains;
    return { ok: typeof want !== "string" || r.stdout.includes(want), observed: r.stdout };
  },
  async k8s_api_ready(_s, { run }) {
    const r = await run(kubectl("get", "--raw", "/readyz"));
    return r.code === 0 ? { ok: r.stdout.trim() === "ok", observed: r.stdout } : fail(r);
  },
  async compose_healthy(s, { run }) {
    const r = await run({ in: str(s, "service"), argv: ["true"] });
    return r.code === 0 ? { ok: true } : { ok: false, error: bad(r), observed: r.stderr.trim() || undefined };
  },
  async machine_running(_s, { run }) {
    const r = await run({ in: "root", argv: ["true"] });
    return r.code === 0 ? { ok: true } : { ok: false, error: bad(r), observed: r.stderr.trim() || undefined };
  },
};

export const PRIMITIVES: readonly string[] = Object.keys(prims);

/** Evaluates one attempt; on a failed k8s check with `observe`, adds the extra jsonpath read as `observed`. */
export async function evaluate(s: CheckSpec, c: Ctx): Promise<Outcome> {
  const fn = prims[s.check];
  if (!fn) return { ok: false, error: `unknown check ${s.check}` };
  const o = await fn(s as S, c);
  const ob = (s as S).observe as { jsonpath?: string; of?: string } | undefined;
  if (!o.ok && !o.error && ob?.jsonpath && ob.of) {
    const r = await c.run(kubectl("get", ob.of, "-n", str(s as S, "ns"), "-o", `jsonpath=${ob.jsonpath}`));
    if (r.code === 0) o.observed = r.stdout;
  }
  return o;
}
