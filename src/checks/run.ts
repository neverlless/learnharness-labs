import type { Endpoint, LabHandle, Observation } from "../types.ts";
import type { CheckSpec } from "../spec/schema.ts";
import type { RuntimeProvider } from "../runtime/index.ts";
import { evaluate } from "./primitives.ts";

const MAX_OBSERVED = 8192;
const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface RunChecksParams {
  provider: Pick<RuntimeProvider, "run">; ep: Endpoint; handle: LabHandle; specs: CheckSpec[];
  totalMs: number; perCheckMs: number; signal?: AbortSignal; sleep?: (ms: number) => Promise<void>;
  /** busybox image ref for in-cluster http_probe */
  probeImage?: string;
}

/** Runs rendered specs in order and stops after the first failure (ok=false). */
export async function runChecks(p: RunChecksParams): Promise<Observation[]> {
  const sleep = p.sleep ?? realSleep;
  const deadline = Date.now() + p.totalMs;
  const out: Observation[] = [];
  for (const spec of p.specs) {
    const times = spec.retry?.times ?? 1;
    let o: Observation = { id: spec.id, ok: false, error: "time budget exceeded" };
    for (let i = 0; i < times; i++) {
      const left = deadline - Date.now();
      if (left <= 0) break; // keeps the last attempt's outcome; the error stands only if none ran
      const run = (cmd: Parameters<RunChecksParams["provider"]["run"]>[2]) =>
        p.provider.run(p.ep, p.handle, cmd, { timeoutMs: Math.min(p.perCheckMs, left), signal: p.signal });
      try {
        const r = await evaluate(spec, { run, probeImage: p.probeImage });
        o = { id: spec.id, ok: r.ok };
        if (r.observed !== undefined) o.observed = r.observed.slice(0, MAX_OBSERVED);
        if (r.expected !== undefined) o.expected = r.expected;
        if (r.error) o.error = r.error;
        if (!r.ok && spec.msg) o.msg = spec.msg;
      } catch (e) { o = { id: spec.id, ok: false, error: (e as Error).message }; }
      if (o.ok || p.signal?.aborted || i === times - 1) break;
      await sleep((spec.retry?.intervalS ?? 0) * 1000);
    }
    out.push(o);
    if (!o.ok) break;
  }
  return out;
}
