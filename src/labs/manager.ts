import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { CheckReport, Endpoint, LabRecord, Observation, RuntimeKind, Settings } from "../types.ts";
import type { LabTemplate } from "../spec/schema.ts";
import { imageVars, render, resolveParams } from "../spec/load.ts";
import { providerFor as realProviderFor, type RuntimeProvider } from "../runtime/index.ts";
import { runChecks } from "../checks/run.ts";
import { machineRefusal } from "../runtime/machine.ts";
import { admit, measureUsage, type Usage } from "./budget.ts";
import { Ledger } from "./ledger.ts";

export type EnsureResult =
  | { state: "provisioning" | "ready" | "failed"; lab: LabRecord }
  | { state: "busy"; holder: { labId: string; chatId: string; template: string } }
  | { state: "refused"; reason: string }
  | { state: "startable" };
export interface EnsureRequest { chatId: string; problemId: string; template: string; params: Record<string, unknown>; start: boolean }

const SETUP_CMD_TIMEOUT_MS = 120000;
const PROVISION_HEALTH_MS = 120000;
const CHECK_TOTAL_MS = 60000;
const PER_CHECK_MS = 15000;
const PRUNE_AFTER_MS = 7 * 24 * 3600 * 1000;
const KINDS: RuntimeKind[] = ["compose", "k3d", "machine"];
const GLOBAL = Symbol("global");
const isLive = (r: LabRecord) => r.state === "provisioning" || r.state === "ready" || r.state === "tearing-down";

export class LabManager {
  private ledger: Ledger;
  private now: () => number;
  private providerFor: (k: RuntimeKind) => RuntimeProvider;
  private measure: () => Promise<Usage>;
  private newLabId: () => string;
  private queues = new Map<string | symbol, Promise<unknown>>();
  private jobs = new Map<string, { ac: AbortController; done: Promise<void> }>();
  private downs = new Map<string, Promise<void>>();

  constructor(private deps: {
    ep: Endpoint; templates: Map<string, LabTemplate>; templatesDir: string; ledgerPath: string; settings: () => Settings;
    now?: () => number; onChange?: () => void;
    providerFor?: (k: RuntimeKind) => RuntimeProvider; measure?: () => Promise<Usage>; newLabId?: () => string; sleep?: (ms: number) => Promise<void>;
  }) {
    this.ledger = new Ledger(deps.ledgerPath);
    this.now = deps.now ?? Date.now;
    this.providerFor = deps.providerFor ?? realProviderFor;
    this.measure = deps.measure ?? (() => measureUsage(deps.ep));
    this.newLabId = deps.newLabId ?? (() => randomBytes(4).toString("hex"));
  }

  list(): LabRecord[] { return this.ledger.labs.map((r) => ({ ...r })); }
  addPulledImages(refs: string[]): void { this.ledger.addPulledImages(refs); }
  removePulledImages(refs: string[]): void { this.ledger.removePulledImages(refs); }
  pulledImages(): string[] { return this.ledger.pulledImages(); }

  touch(problemId: string): void {
    const r = this.byProblem(problemId);
    if (r && isLive(r)) { r.lastActivityAt = this.now(); this.ledger.save(); }
  }

  ensure(req: EnsureRequest): Promise<EnsureResult> {
    return this.serial(req.problemId, () => this.doEnsure(req));
  }

  /** Tears down whichever lab blocks this problem, then starts it. */
  takeOver(req: EnsureRequest): Promise<EnsureResult> {
    return this.serial(req.problemId, async () => {
      const holder = this.ledger.labs.find((r) => isLive(r) && r.problemId !== req.problemId);
      if (holder) await this.teardown(holder.labId);
      return this.doEnsure({ ...req, start: true });
    });
  }

  reset(problemId: string): Promise<EnsureResult> {
    return this.serial(problemId, async () => {
      const r = this.byProblem(problemId);
      if (!r) return { state: "refused", reason: "no lab for this problem" };
      if (isLive(r)) await this.teardown(r.labId);
      return this.doEnsure({ chatId: r.chatId, problemId, template: r.template, params: r.params, start: true });
    });
  }

  async check(problemId: string, signal: AbortSignal): Promise<CheckReport> {
    const r = this.byProblem(problemId);
    if (!r || r.state !== "ready" || !r.handle) return { labId: r?.labId ?? "", envBroken: false, notReady: true, health: [], checks: [] };
    this.touch(problemId);
    const t = this.template(r.template);
    const vars = this.vars(r, t);
    const deadline = Date.now() + CHECK_TOTAL_MS;
    const run = (specs: LabTemplate["health"]) => runChecks({
      provider: this.providerFor(r.runtime), ep: this.deps.ep, handle: r.handle!, specs: render(specs, vars),
      totalMs: deadline - Date.now(), perCheckMs: PER_CHECK_MS, signal, sleep: this.deps.sleep, probeImage: probeImage(t),
    });
    const health = await run(t.health);
    if (health.some((o) => !o.ok)) return { labId: r.labId, envBroken: true, health, checks: [] };
    const checks = await run(t.checks);
    const report: CheckReport = { labId: r.labId, envBroken: checks.some((o) => o.error !== undefined), health, checks };
    const first = checks.find((o) => !o.ok);
    if (first) report.firstFailure = first.id;
    return report;
  }

  connectLines(problemId: string): string[] {
    const r = this.byProblem(problemId);
    if (r?.state !== "ready") return [];
    const t = this.template(r.template);
    return render(t.learnerConnect, this.vars(r, t));
  }

  /** Idempotent; concurrent calls for the same lab share one teardown. Rethrows a failed down after marking the lab failed. */
  teardown(labId: string): Promise<void> {
    const pending = this.downs.get(labId);
    if (pending) return pending;
    const r = this.ledger.labs.find((x) => x.labId === labId);
    if (!r || !isLive(r)) return Promise.resolve();
    const p = (async () => {
      this.setState(r, "tearing-down");
      const job = this.jobs.get(labId);
      job?.ac.abort();
      await job?.done;
      try {
        await this.providerFor(r.runtime).down(this.deps.ep, labId);
        this.setState(r, "gone");
      } catch (e) {
        this.setState(r, "failed", `teardown failed: ${(e as Error).message}`);
        throw e;
      }
    })().finally(() => this.downs.delete(labId));
    this.downs.set(labId, p);
    return p;
  }

  async teardownAll(): Promise<void> {
    await Promise.allSettled(this.ledger.labs.filter(isLive).map((r) => this.teardown(r.labId)));
  }

  async teardownIfInactive(chatId: string, activeProblemId: string | null): Promise<void> {
    if (!this.deps.settings().teardownOnConclude) return;
    const stale = this.ledger.labs.filter((r) => isLive(r) && r.chatId === chatId && r.problemId !== activeProblemId);
    await Promise.allSettled(stale.map((r) => this.teardown(r.labId)));
  }

  /**
   * Ledger ↔ runtimes: destroy unknown/stale owned objects, mark vanished labs gone, finish interrupted work, prune old records.
   * `startup`: labs never outlive the app, so destroy every owned object and mark every live record gone.
   * Runs under the global lock (no new provisions meanwhile) and never touches labs with a provision or teardown in flight.
   */
  reconcile(chatExists: (chatId: string) => boolean | Promise<boolean>, opts: { startup?: boolean } = {}): Promise<void> {
    return this.serial(GLOBAL, () => this.doReconcile(chatExists, opts));
  }

  private async doReconcile(chatExists: (chatId: string) => boolean | Promise<boolean>, opts: { startup?: boolean }): Promise<void> {
    const inFlight = new Set([...this.jobs.keys(), ...this.downs.keys()]);
    const busy = (id: string) => inFlight.has(id) || this.jobs.has(id) || this.downs.has(id);
    for (const kind of KINDS) {
      const provider = this.providerFor(kind);
      let owned: string[];
      try { owned = await provider.listOwned(this.deps.ep); } catch { continue; } // runtime unavailable: leave its labs alone
      if (opts.startup) {
        for (const id of owned) if (!busy(id)) await provider.down(this.deps.ep, id).catch(() => {});
        continue;
      }
      for (const id of owned) {
        if (busy(id)) continue;
        const r = this.ledger.labs.find((x) => x.labId === id);
        if (r && isLive(r) && r.state === "ready" && await chatExists(r.chatId)) continue;
        if (r && isLive(r)) await this.teardown(id).catch(() => {});
        else await provider.down(this.deps.ep, id).catch(() => {});
      }
      for (const r of this.ledger.labs) {
        if (r.runtime !== kind || !isLive(r) || busy(r.labId)) continue;
        if (!owned.includes(r.labId)) this.setState(r, "gone");
        // provisioning/tearing-down with no job in this process was interrupted by a restart
        else if (r.state !== "ready") await this.teardown(r.labId).catch(() => {});
      }
    }
    if (opts.startup) for (const r of this.ledger.labs) if (isLive(r) && !busy(r.labId)) this.setState(r, "gone");
    const cutoff = this.now() - PRUNE_AFTER_MS;
    const before = this.ledger.labs.length;
    this.ledger.labs = this.ledger.labs.filter((r) => isLive(r) || r.lastActivityAt >= cutoff);
    if (this.ledger.labs.length !== before) this.ledger.save();
  }

  async reapIdle(): Promise<void> {
    const ttl = this.deps.settings().idleTtlMin * 60000;
    const idle = this.ledger.labs.filter((r) => r.state === "ready" && this.now() - r.lastActivityAt > ttl);
    await Promise.allSettled(idle.map((r) => this.teardown(r.labId)));
  }

  private async doEnsure(req: EnsureRequest): Promise<EnsureResult> {
    const own = this.byProblem(req.problemId);
    if (own && (own.state === "provisioning" || own.state === "ready")) return { state: own.state, lab: { ...own } };
    if (own?.state === "tearing-down") await this.teardown(own.labId).catch(() => {});
    if (own?.state === "failed" && !req.start) return { state: "failed", lab: { ...own } };
    if (own?.state === "gone" && !req.start) return { state: "startable" };
    return this.serial(GLOBAL, async () => {
      const holder = this.ledger.labs.find((r) => isLive(r) && r.problemId !== req.problemId);
      if (holder) return { state: "busy", holder: { labId: holder.labId, chatId: holder.chatId, template: holder.template } };
      const t = this.deps.templates.get(req.template);
      if (!t) return { state: "refused", reason: `unknown lab template ${req.template}` };
      const noMachines = t.runtime === "machine" ? machineRefusal(this.deps.ep) : undefined;
      if (noMachines) return { state: "refused", reason: noMachines };
      let params: Record<string, string | number>;
      try { params = resolveParams(t, req.params); } catch (e) { return { state: "refused", reason: (e as Error).message }; }
      let verdict: ReturnType<typeof admit>;
      try { verdict = admit(t.footprint.memMiB, await this.measure(), this.deps.settings()); }
      catch (e) { return { state: "refused", reason: `cannot measure resources: ${(e as Error).message}` }; }
      if (!verdict.ok) return { state: "refused", reason: verdict.reason };
      const now = this.now();
      const rec: LabRecord = {
        labId: this.newLabId(), chatId: req.chatId, problemId: req.problemId, template: t.id, templateVersion: t.version,
        params, runtime: t.runtime, state: "provisioning", createdAt: now, lastActivityAt: now,
      };
      // one record per problem: a new provision replaces the old gone/failed one
      this.ledger.labs = [...this.ledger.labs.filter((r) => r.problemId !== req.problemId), rec];
      this.setState(rec, "provisioning");
      this.provision(rec, t);
      return { state: "provisioning", lab: { ...rec } };
    });
  }

  private provision(rec: LabRecord, t: LabTemplate): void {
    const ac = new AbortController();
    const provider = this.providerFor(t.runtime);
    const ep = this.deps.ep;
    const done = (async () => {
      try {
        const handle = await provider.up(ep, { labId: rec.labId, chatId: rec.chatId, template: t, params: rec.params as Record<string, string | number>, templateDir: join(this.deps.templatesDir, t.id) }, ac.signal);
        rec.handle = handle;
        this.ledger.save();
        const vars = this.vars(rec, t);
        for (const cmd of render(t.setup, vars)) {
          if (ac.signal.aborted) return;
          const r = await provider.run(ep, handle, cmd, { timeoutMs: SETUP_CMD_TIMEOUT_MS, signal: ac.signal });
          if (r.code !== 0) throw new Error(`setup command failed${r.timedOut ? " (timed out)" : ""}: ${(r.stderr.trim() || r.stdout.trim() || `exit ${r.code}`).slice(0, 2000)}`);
        }
        const health = await runChecks({ provider, ep, handle, specs: render(t.health, vars), totalMs: PROVISION_HEALTH_MS, perCheckMs: PER_CHECK_MS, signal: ac.signal, sleep: this.deps.sleep, probeImage: probeImage(t) });
        const bad = health.find((o) => !o.ok);
        if (bad) throw new Error(`health check ${bad.id} failed: ${describe(bad)}`);
        if (!ac.signal.aborted && rec.state === "provisioning") this.setState(rec, "ready");
      } catch (e) {
        if (ac.signal.aborted || rec.state !== "provisioning") return; // teardown owns the lab now
        await provider.down(ep, rec.labId).catch(() => {});
        this.setState(rec, "failed", (e as Error).message);
      }
    })().catch((e) => console.warn(`labs: provision of lab ${rec.labId}:`, e)).finally(() => this.jobs.delete(rec.labId));
    this.jobs.set(rec.labId, { ac, done });
  }

  private setState(r: LabRecord, state: LabRecord["state"], error?: string): void {
    r.state = state;
    if (error === undefined) delete r.error; else r.error = error;
    this.ledger.save();
    this.deps.onChange?.();
  }

  private byProblem(problemId: string): LabRecord | undefined {
    return this.ledger.labs.findLast((r) => r.problemId === problemId);
  }

  private template(id: string): LabTemplate {
    const t = this.deps.templates.get(id);
    if (!t) throw new Error(`unknown lab template ${id}`);
    return t;
  }

  private vars(r: LabRecord, t: LabTemplate): Record<string, string | number> {
    return { ...(r.params as Record<string, string | number>), ...imageVars(t), labId: r.labId, kubeconfig: r.handle?.kubeconfig ?? "", dockerHost: `unix://${this.deps.ep.socket}` };
  }

  /** Runs fn after every earlier fn queued under the same key. */
  private serial<T>(key: string | symbol, fn: () => Promise<T>): Promise<T> {
    const p = (this.queues.get(key) ?? Promise.resolve()).then(fn);
    const tail = p.catch(() => {});
    this.queues.set(key, tail);
    void tail.then(() => { if (this.queues.get(key) === tail) this.queues.delete(key); });
    return p;
  }
}

const probeImage = (t: LabTemplate) => t.images.find((i) => i.includes("busybox"));
const describe = (o: Observation) => o.error ?? o.msg ?? (o.observed !== undefined ? `observed ${o.observed.slice(0, 500)}` : "not ok");
