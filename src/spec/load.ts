import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { Value } from "typebox/value";
import { LabTemplateSchema, type LabTemplate } from "./schema.ts";
import type { Cmd } from "../types.ts";

export class ParamError extends Error {
  constructor(public messages: string[]) { super(messages.join("; ")); }
}

type Vars = Record<string, string | number>;

/** Deep-substitutes {{name}} in strings only; unknown var throws. */
export function render<T>(value: T, vars: Vars): T {
  if (typeof value === "string") {
    return value.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, k: string) => {
      if (!Object.hasOwn(vars, k)) throw new Error(`unknown template variable {{${k}}}`);
      return String(vars[k]);
    }) as T;
  }
  if (Array.isArray(value)) return value.map((v) => render(v, vars)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, render(v, vars)])) as T;
  }
  return value;
}

export function resolveParams(t: LabTemplate, given: Record<string, unknown>): Record<string, string | number> {
  const errs: string[] = [];
  const out: Record<string, string | number> = {};
  for (const k of Object.keys(given)) if (!Object.hasOwn(t.params, k)) errs.push(`unknown parameter ${k}`);
  for (const [name, p] of Object.entries(t.params)) {
    const v = Object.hasOwn(given, name) && given[name] !== undefined ? given[name] : p.default;
    if (p.type === "integer" ? !Number.isInteger(v) : typeof v !== "string") { errs.push(`${name} must be ${p.type === "integer" ? "an integer" : "a string"}`); continue; }
    if (typeof v === "number") {
      if (p.min !== undefined && v < p.min) { errs.push(`${name} must be ≥ ${p.min}`); continue; }
      if (p.max !== undefined && v > p.max) { errs.push(`${name} must be ≤ ${p.max}`); continue; }
    }
    if (p.enum && !p.enum.includes(v as string | number)) { errs.push(`${name} must be one of ${p.enum.join(", ")}`); continue; }
    out[name] = v as string | number;
  }
  if (errs.length) throw new ParamError(errs);
  return out;
}

export const imageVars = (t: LabTemplate): Vars => Object.fromEntries(t.images.map((im, i) => [`images.${i}`, im]));

export const renderTask = (t: LabTemplate, params: Vars): string => render(t.task, { ...params, ...imageVars(t) });

export function renderSolutionText(t: LabTemplate, params: Vars): string {
  const sol = render(t.solution, { ...params, ...imageVars(t) });
  return sol.map((c) => ("kubectl" in c ? ["kubectl", ...c.kubectl] : [`[in ${c.in}]`, ...c.argv]).join(" ")).join("\n");
}

function composeErrors(file: string): string[] {
  const errs: string[] = [];
  const doc = parse(readFileSync(file, "utf8")) as { services?: Record<string, { ports?: unknown[] }> } | null;
  for (const [svc, def] of Object.entries(doc?.services ?? {})) {
    for (const p of def?.ports ?? []) {
      const ok = typeof p === "string"
        ? /^127\.0\.0\.1:\d+:\d+(\/\w+)?$/.test(p)
        : !!p && typeof p === "object" && (p as { host_ip?: unknown }).host_ip === "127.0.0.1" && (p as { published?: unknown }).published !== undefined;
      if (!ok) errs.push(`service ${svc}: port ${JSON.stringify(p)} must be 127.0.0.1:<host>:<container>`);
    }
  }
  return errs;
}

function validate(dir: string, folder: string, knownChecks?: readonly string[]): LabTemplate | string[] {
  const file = join(dir, folder, "lab.yaml");
  let raw: unknown;
  try { raw = parse(readFileSync(file, "utf8")); } catch (e) { return [`cannot read: ${(e as Error).message}`]; }
  if (!Value.Check(LabTemplateSchema, raw)) {
    return [...Value.Errors(LabTemplateSchema, raw)].map((e) => `${e.instancePath || "/"}: ${e.message}`);
  }
  const t = raw as LabTemplate;
  const errs: string[] = [];
  if (t.id !== folder) errs.push(`id "${t.id}" must equal folder name "${folder}"`);
  const cmds: Cmd[] = [...t.setup, ...t.solution];
  if (t.runtime !== "k3d" && cmds.some((c) => "kubectl" in c)) errs.push(`kubectl commands require runtime k3d`);
  if (t.runtime !== "k3d" && t.runtimeOptions?.k8sVersion) errs.push(`k8sVersion requires runtime k3d`);
  for (const [name, p] of Object.entries(t.params)) if (p.type === "string" && !p.enum) errs.push(`param ${name}: string params need an enum`);
  const checkCmds = [...t.health, ...t.checks].map((c) => (c as { cmd?: unknown }).cmd).filter((c): c is Cmd => !!c && typeof c === "object");
  for (const c of [...cmds, ...checkCmds]) {
    if (!("kubectl" in c) || !Array.isArray(c.kubectl)) continue;
    // the provider pins kubeconfig/context; a template must not redirect kubectl elsewhere
    const bad = c.kubectl.find((a) => a === "-s" || /^--(kubeconfig|context|server)/.test(a));
    if (bad) errs.push(`kubectl argument ${bad} is not allowed`);
  }
  if (knownChecks) {
    for (const c of [...t.health, ...t.checks]) if (!knownChecks.includes(c.check)) errs.push(`unknown check "${c.check}" (${c.id})`);
  }
  for (const key of ["compose", "cloudInit"] as const) {
    const name = t[key];
    if (name === undefined) continue;
    if (name.includes("/") || name.includes("\\") || name.startsWith(".")) { errs.push(`${key} must be a plain sibling file name`); continue; }
    const p = join(dir, folder, name);
    if (!existsSync(p)) { errs.push(`${key} file ${name} not found`); continue; }
    if (key === "compose") { try { errs.push(...composeErrors(p)); } catch (e) { errs.push(`compose: ${(e as Error).message}`); } }
  }
  if (t.runtime === "compose" && !t.compose) errs.push(`runtime compose requires "compose"`);
  try {
    const params = resolveParams(t, {});
    const narrow = { ...params, ...imageVars(t) };
    render({ task: t.task, solution: t.solution }, narrow);
    render({ setup: t.setup, health: t.health, checks: t.checks, learnerConnect: t.learnerConnect, hints: t.hints }, { ...narrow, kubeconfig: "", labId: "", dockerHost: "" });
  } catch (e) { errs.push(e instanceof ParamError ? `bad param default: ${e.message}` : (e as Error).message); }
  return errs.length ? errs : t;
}

/** Loads <dir>/<id>/lab.yaml; throws listing every invalid template. */
export function loadTemplates(dir: string, knownChecks?: readonly string[]): Map<string, LabTemplate> {
  const out = new Map<string, LabTemplate>();
  const bad: string[] = [];
  for (const folder of readdirSync(dir).sort()) {
    if (!statSync(join(dir, folder)).isDirectory()) continue;
    const r = validate(dir, folder, knownChecks);
    if (Array.isArray(r)) bad.push(...r.map((m) => `${folder}: ${m}`)); else out.set(r.id, r);
  }
  if (bad.length) throw new Error(`invalid lab templates:\n${bad.join("\n")}`);
  return out;
}
