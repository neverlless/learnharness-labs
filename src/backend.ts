import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { JsonValue, PluginBackendContext } from "learnharness-plugin-api";
import type { CheckReport, Endpoint, LabRecord, Settings } from "./types.ts";
import type { LabTemplate } from "./spec/schema.ts";
import { imageVars, loadTemplates, ParamError, render, renderTask, resolveParams } from "./spec/load.ts";
import { PRIMITIVES } from "./checks/primitives.ts";
import { cleanExec, createEndpoint, GuardError, resolveBins } from "./runtime/guard.ts";
import { LabManager, type EnsureRequest } from "./labs/manager.ts";
import { providerFor } from "./runtime/index.ts";
import { runChecks } from "./checks/run.ts";
import { DEFAULT_SETTINGS, loadSettings, saveSettings, validateSettings } from "./labs/settings.ts";
import { activeLabProblemId } from "./labs/problem-state.ts";
import { buildInstructions } from "./instructions.ts";
import { HEADROOM_MIB, measureUsage } from "./labs/budget.ts";

export type Manager = Pick<LabManager,
  "ensure" | "takeOver" | "reset" | "check" | "connectLines" | "teardown" | "teardownAll" | "teardownIfInactive" |
  "reconcile" | "reapIdle" | "list" | "addPulledImages" | "removePulledImages" | "pulledImages" | "touch">;
export interface ManagerOptions { ep: Endpoint; templates: Map<string, LabTemplate>; templatesDir: string; ledgerPath: string; settings: () => Settings; onChange: () => void }
export interface BackendDeps {
  createEndpoint?: (labsDir: string, settings: Settings) => Promise<Endpoint>;
  createManager?: (o: ManagerOptions) => Manager;
}

const CHECK_CAP_MS = 60000;
const RECONCILE_EVERY_MS = 300000;
const PULL_TIMEOUT_MS = 600000;
const RMI_TIMEOUT_MS = 60000;

export const problemSchema = {
  type: "object",
  properties: { template: { type: "string" }, templateVersion: { type: "integer" }, params: { type: "object" } },
  required: ["template", "templateVersion", "params"],
  additionalProperties: false,
} as const;
export const submissionSchema = {
  type: "object",
  properties: { labId: { type: "string" }, note: { type: "string" } },
  required: ["labId"],
  additionalProperties: false,
} as const;

interface Payload { template: string; templateVersion: number; params: Record<string, unknown> }

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** value appears in text as a whole token: 80 does not match inside 8080. */
const mentions = (text: string, value: string) => new RegExp(`(?<![A-Za-z0-9])${escapeRe(value)}(?![A-Za-z0-9])`).test(text);
const LIVE = new Set<LabRecord["state"]>(["provisioning", "ready", "tearing-down"]);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
function obj(input: unknown): Record<string, unknown> {
  if (!isObj(input)) throw new Error("input must be an object");
  return input;
}
function str(o: Record<string, unknown>, k: string): string {
  const v = o[k];
  if (typeof v !== "string" || !v) throw new Error(`${k} must be a non-empty string`);
  return v;
}

function defaultEndpoint(labsDir: string, s: Settings): Promise<Endpoint> {
  const home = homedir();
  const { missing: _m, ...bins } = resolveBins(home);
  return createEndpoint(cleanExec(bins, home), home, labsDir, { engine: s.engine, dockerSocket: s.dockerSocket, env: { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } });
}

/** Runs fn with a signal aborted by `outer` or after `ms`. setTimeout (not AbortSignal.timeout) so tests can fake it. */
async function withCap<T>(outer: AbortSignal | undefined, ms: number, fn: (s: AbortSignal) => Promise<T>): Promise<T> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error("check time cap reached")), ms);
  const onAbort = () => ac.abort(outer?.reason);
  if (outer?.aborted) onAbort(); else outer?.addEventListener("abort", onAbort, { once: true });
  try { return await fn(ac.signal); } finally { clearTimeout(timer); outer?.removeEventListener("abort", onAbort); }
}

export function createBackend(ctx: PluginBackendContext, deps: BackendDeps = {}): () => Promise<void> {
  const templatesDir = join(ctx.directory, "templates");
  const labsDir = join(ctx.dataDirectory, "labs");
  const problems: string[] = [];
  let templates = new Map<string, LabTemplate>();
  try { if (existsSync(templatesDir)) templates = loadTemplates(templatesDir, PRIMITIVES); }
  catch (e) { problems.push((e as Error).message); }
  let settings: Settings = { ...DEFAULT_SETTINGS };
  let guardReasons: string[] = [];
  let ep: Endpoint | null = null;
  let manager: Manager | null = null;
  const warn = (what: string, e: unknown) => { if (!ctx.signal.aborted) console.warn(`labs: ${what}:`, e); };
  const changed = () => { try { ctx.events.emit("labs-changed", {}); } catch (e) { warn("emit labs-changed", e); } };

  const chatExists = (chatId: string): boolean => {
    try { return !!ctx.learning.getSession(chatId); }
    catch (e) {
      const err = e as NodeJS.ErrnoException;
      return !(err?.code === "ENOENT" || /not\s*found/i.test(String(err?.message)));
    }
  };

  const init = (async () => {
    try { settings = await loadSettings(ctx.dataDirectory); }
    catch (e) { problems.push(`settings.json ignored, using defaults: ${(e as Error).message}`); }
    try {
      ep = await (deps.createEndpoint ?? defaultEndpoint)(labsDir, settings);
      const opts: ManagerOptions = { ep, templates, templatesDir, ledgerPath: join(labsDir, "ledger.json"), settings: () => settings, onChange: changed };
      manager = deps.createManager ? deps.createManager(opts) : new LabManager(opts);
    } catch (e) {
      guardReasons = e instanceof GuardError ? e.reasons : [(e as Error).message];
    }
  })();
  const startup = init.then(async () => {
    try { await manager?.reconcile(chatExists, { startup: true }); } catch (e) { warn("startup reconcile", e); }
  });

  const needManager = async (): Promise<Manager> => {
    await init;
    if (!manager) throw new Error(`labs unavailable: ${guardReasons.join("; ")}`);
    return manager;
  };
  const latest = (m: Manager, problemId: string): LabRecord | undefined => m.list().findLast((r) => r.problemId === problemId);

  const unregister: (() => void)[] = [];

  unregister.push(ctx.registerProblemType({
    id: "lab",
    label: "Hands-on lab",
    contractVersion: 1,
    tool: {
      toolName: "lab_problem",
      description: "Pose a hands-on lab from the catalog in your instructions. payload = {template, templateVersion, params}; statement = the template's task text, modelSolution = its solution text (both with your param values). The app provisions the lab; each submission returns observations ({notReady}, {envBroken}, health[], checks[]), not a final assessment. Use conclude to assess and close.",
    },
    problemSchema,
    submissionSchema,
    validateProblem({ input }) {
      const p = input.payload as unknown as Payload;
      const t = templates.get(p.template);
      if (!t) return [`unknown lab template ${p.template}; available: ${[...templates.keys()].join(", ") || "none"}`];
      if (t.version !== p.templateVersion) return [`template ${t.id} is version ${t.version}, not ${p.templateVersion}`];
      let params: Record<string, string | number>;
      try { params = resolveParams(t, p.params); }
      catch (e) { return e instanceof ParamError ? e.messages : [(e as Error).message]; }
      const missing = Object.entries(params).filter(([, v]) => !mentions(input.statement, String(v)));
      return missing.length ? missing.map(([k, v]) => `statement must mention ${k}=${v}; copy the template task text`) : undefined;
    },
    async processSubmission({ problemId, submission, signal }) {
      const labId = (submission as { labId: string }).labId;
      const notReady: CheckReport = { labId, envBroken: false, notReady: true, health: [], checks: [] };
      await startup;
      const r = manager ? latest(manager, problemId) : undefined;
      if (!manager || !r || r.labId !== labId || r.state !== "ready") return notReady as unknown as JsonValue;
      const m = manager;
      return await withCap(signal, CHECK_CAP_MS, (s) => m.check(problemId, s)) as unknown as JsonValue;
    },
  }));

  unregister.push(ctx.registerInstructions({ agents: ["practice"], text: buildInstructions(templates) }));

  const ensureReq = (input: unknown): EnsureRequest => {
    const o = obj(input);
    const template = str(o, "template");
    if (!templates.has(template)) throw new Error(`unknown lab template ${template}`);
    if (!isObj(o.params)) throw new Error("params must be an object");
    if (o.start !== undefined && typeof o.start !== "boolean") throw new Error("start must be a boolean");
    return { chatId: str(o, "chatId"), problemId: str(o, "problemId"), template, params: o.params, start: o.start === true };
  };
  /** True when the chat's active lab problem is known and is a different one (an "unknown" shape allows). */
  const notCurrent = (chatId: string, problemId: string): boolean => {
    let session;
    try { session = ctx.learning.getSession(chatId); } catch { return false; }
    if (!session) return false;
    const active = activeLabProblemId(session.messages);
    return active !== "unknown" && active !== problemId;
  };
  const NOT_CURRENT = { state: "refused", reason: "This lab problem is no longer active." } as const;
  const ensureLike = (op: "ensure" | "takeOver") => async (input: unknown) => {
    const req = ensureReq(input);
    await startup;
    if (!manager) return { state: "refused", reason: guardReasons.join("; ") };
    if (notCurrent(req.chatId, req.problemId)) return NOT_CURRENT;
    if (op === "ensure") manager.touch(req.problemId);
    return manager[op](req);
  };

  const handlers: Record<string, (input: unknown) => unknown> = {
    "labs.preflight": async () => {
      await init;
      const out: Record<string, unknown> = {
        ok: !!manager, reasons: [...guardReasons, ...problems], engine: ep ? { kind: ep.kind, socket: ep.socket } : null,
        bins: ep?.bins ?? null, machinesAllowed: ep?.machinesAllowed ?? false, templates: [...templates.keys()],
      };
      if (ep) {
        try {
          const { usedMiB, capMiB, freeDiskGiB } = await measureUsage(ep);
          const budgetMiB = settings.memBudgetMiB;
          out.usage = { usedMiB, capMiB, freeDiskGiB, budgetMiB, availableMiB: Math.max(0, Math.min(budgetMiB, capMiB - usedMiB - HEADROOM_MIB)) };
        } catch (e) { out.usageError = (e as Error).message; }
      }
      return out;
    },
    "labs.ensure": ensureLike("ensure"),
    "labs.takeOver": ensureLike("takeOver"),
    "labs.reset": async (input) => {
      const problemId = str(obj(input), "problemId");
      await startup;
      if (!manager) return { state: "refused", reason: guardReasons.join("; ") };
      const own = latest(manager, problemId);
      if (own && notCurrent(own.chatId, problemId)) return NOT_CURRENT;
      return manager.reset(problemId);
    },
    "labs.check": async (input) => {
      const problemId = str(obj(input), "problemId");
      const m = await needManager();
      return withCap(ctx.signal, CHECK_CAP_MS, (s) => m.check(problemId, s));
    },
    "labs.get": async (input) => {
      const problemId = str(obj(input), "problemId");
      await startup;
      manager?.touch(problemId);
      const lab = manager ? latest(manager, problemId) ?? null : null;
      const t = lab ? templates.get(lab.template) : undefined;
      if (!manager || !lab || !t) return { lab, task: "", hints: [], connect: [] };
      const params = lab.params as Record<string, string | number>;
      const ready = lab.state === "ready";
      const vars = { ...params, ...imageVars(t), labId: lab.labId, kubeconfig: lab.handle?.kubeconfig ?? "", dockerHost: `unix://${ep!.socket}` };
      return { lab, task: renderTask(t, params), hints: ready ? render(t.hints, vars) : [], connect: manager.connectLines(problemId) };
    },
    "labs.list": async () => { await init; return manager?.list() ?? []; },
    "labs.teardown": async (input) => {
      const labId = str(obj(input), "labId");
      await (await needManager()).teardown(labId);
      return { ok: true };
    },
    "labs.teardownAll": async () => { await (await needManager()).teardownAll(); return { ok: true }; },
    "labs.prepull": async () => {
      const m = await needManager();
      const e = ep!;
      const refs = [...new Set([...templates.values()].flatMap((t) => t.images))];
      const pulled: string[] = [];
      const present: string[] = [];
      const failed: { ref: string; error: string }[] = [];
      for (const ref of refs) {
        // an image the learner already had is not ours to prune later
        const have = await e.exec(e.bins.docker, [...e.dockerArgs, "image", "inspect", "--format", "{{.Id}}", ref], { timeoutMs: RMI_TIMEOUT_MS, signal: ctx.signal });
        if (have.code === 0) { present.push(ref); continue; }
        const r = await e.exec(e.bins.docker, [...e.dockerArgs, "pull", ref], { timeoutMs: PULL_TIMEOUT_MS, signal: ctx.signal });
        if (r.code === 0) { pulled.push(ref); m.addPulledImages([ref]); }
        else failed.push({ ref, error: r.timedOut ? "timed out" : r.stderr.trim() || `exit ${r.code}` });
      }
      return { pulled, present, failed };
    },
    "labs.pruneImages": async () => {
      const m = await needManager();
      const e = ep!;
      const removed: string[] = [];
      const failed: { ref: string; error: string }[] = [];
      // never -f: an image in use by the learner's own containers must stay
      for (const ref of m.pulledImages()) {
        const r = await e.exec(e.bins.docker, [...e.dockerArgs, "rmi", ref], { timeoutMs: RMI_TIMEOUT_MS, signal: ctx.signal });
        if (r.code === 0) removed.push(ref);
        else failed.push({ ref, error: r.timedOut ? "timed out" : r.stderr.trim() || `exit ${r.code}` });
      }
      if (removed.length) m.removePulledImages(removed);
      return { removed, failed };
    },
    "settings.get": async () => { await init; return settings; },
    "settings.save": async (input) => {
      const s = validateSettings(input);
      await saveSettings(ctx.dataDirectory, s);
      settings = s;
      return s;
    },
  };
  for (const [name, fn] of Object.entries(handlers)) unregister.push(ctx.handle(name, fn));

  const onChat = async (chatId: string) => {
    await startup;
    if (!manager) return;
    const session = ctx.learning.getSession(chatId);
    if (!session) return;
    const active = activeLabProblemId(session.messages);
    if (active === "unknown") return;
    if (active !== null && manager.list().some((r) => r.problemId === active && LIVE.has(r.state))) manager.touch(active);
    await manager.teardownIfInactive(chatId, active);
  };
  unregister.push(ctx.events.on((event) => {
    if (event.type !== "turn-settled" && event.type !== "record-changed") return;
    onChat(event.chatId).catch((e) => warn(`teardown check for chat ${event.chatId}`, e));
  }));

  const timer = setInterval(() => {
    void (async () => {
      await startup;
      if (!manager) return;
      await manager.reconcile(chatExists);
      await manager.reapIdle();
    })().catch((e) => warn("periodic reconcile", e));
  }, RECONCILE_EVERY_MS);
  timer.unref?.();

  let disposed: Promise<void> | null = null;
  const dispose = () => disposed ??= (async () => {
    clearInterval(timer);
    for (const u of unregister.splice(0).reverse()) { try { u(); } catch { /* host may have unregistered already */ } }
    await init;
    try { await manager?.teardownAll(); } catch (e) { console.warn("labs: teardown on cleanup:", e); }
  })();
  ctx.cleanup(dispose);
  return dispose;
}

/** For scripts/selftest.mjs only: drives the real provision/check path outside the app. */
export const __selftest = { resolveBins, cleanExec, createEndpoint, LabManager, loadTemplates, render, imageVars, providerFor, runChecks, PRIMITIVES };

export function activate(ctx: PluginBackendContext): void {
  createBackend(ctx);
}
