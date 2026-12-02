import type { PluginProblemSubmissionState } from "learnharness-plugin-api";
import type { EnsureResult } from "../labs/manager.ts";
import type { LabRecord, Observation } from "../types.ts";

export type EditorAction = "start" | "takeOver" | "reset" | "check" | "hints";
export interface EditorModel { title: string; taskText: string; body: string[]; actions: EditorAction[]; submission: PluginProblemSubmissionState }
/** Extra data from labs.get: rendered task, learnerConnect lines and hints. */
export interface LabExtras { connect?: string[]; hints?: string[]; task?: string }

/** Markdown-inert inline text: escapes markup and HTML, flattens newlines. */
export const inline = (s: string): string => String(s).replace(/\s*\n\s*/g, " ").replace(/[\\`*_[\]<>&~$|!]/g, "\\$&");

/** Untrusted multi-line text as inert markdown: every ASCII punctuation escaped, lines kept as hard breaks. */
export const plainText = (s: string): string => String(s).split(/\n\s*\n/).map((para) =>
  para.split("\n").map((l) => l.trim().replace(/[!-/:-@[-`{-~]/g, "\\$&")).filter(Boolean).join("\\\n")).filter(Boolean).join("\n\n");

/** Verbatim code block; the fence is longer than any backtick run inside. */
export function fence(s: string): string {
  const run = Math.max(0, ...(String(s).match(/`+/g) ?? []).map((m) => m.length));
  const f = "`".repeat(Math.max(3, run + 1));
  return `${f}\n${s}\n${f}`;
}

const EMPTY: PluginProblemSubmissionState = { status: "empty" };
const UNREADY: PluginProblemSubmissionState = { status: "unready", value: { labId: "" } };

export function editorModel(r: EnsureResult | { state: "loading" }, extras: LabExtras = {}): EditorModel {
  const taskText = extras.task ? `**Task**\n\n${plainText(extras.task)}` : "";
  return { taskText, ...stateModel(r, extras) };
}

function stateModel(r: EnsureResult | { state: "loading" }, extras: LabExtras): Omit<EditorModel, "taskText"> {
  switch (r.state) {
    case "loading": return { title: "Lab", body: ["Checking lab…"], actions: [], submission: EMPTY };
    case "startable": return { title: "Lab stopped", body: ["This problem's lab is no longer running."], actions: ["start"], submission: EMPTY };
    case "busy": return {
      title: "Another lab is running",
      body: [`Busy: lab ${inline(r.holder.template)} from chat ${inline(r.holder.chatId)}`, "Only one lab runs at a time."],
      actions: ["takeOver"], submission: EMPTY,
    };
    case "refused": return { title: "Lab cannot start", body: [fence(r.reason)], actions: ["start"], submission: EMPTY };
    case "provisioning": return { title: `Starting lab ${inline(r.lab.template)}…`, body: ["Provisioning, this can take a minute or two."], actions: [], submission: UNREADY };
    case "failed": return { title: `Lab ${inline(r.lab.template)} failed`, body: [fence(r.lab.error ?? "unknown error")], actions: ["reset"], submission: UNREADY };
    case "ready": return readyModel(r.lab, extras);
  }
}

function readyModel(lab: LabRecord, { connect = [], hints }: LabExtras): Omit<EditorModel, "taskText"> {
  const body: string[] = [];
  if (connect.length) body.push("Connect:", fence(connect.join("\n")));
  const links = (lab.handle?.ports ?? []).filter((p) => Number.isInteger(p.host) && p.host > 0 && p.host < 65536)
    .map((p) => `- [${inline(p.name)}](http://127.0.0.1:${p.host})`);
  if (links.length) body.push(links.join("\n"));
  const actions: EditorAction[] = ["check", "reset"];
  if (hints === undefined || hints.length) actions.push("hints");
  return { title: `Lab ${inline(lab.template)} is ready`, body, actions, submission: { status: "ready", value: { labId: lab.labId } } };
}

const isObs = (o: unknown): o is Observation => {
  const x = o as Observation;
  return typeof x === "object" && x !== null && typeof x.id === "string" && typeof x.ok === "boolean";
};

function obsLines(list: Observation[]): string[] {
  return list.flatMap((o) => {
    const out = [`${o.ok ? "✓" : "✗"} ${inline(o.id)}`];
    if (typeof o.msg === "string") out.push(inline(o.msg));
    if (typeof o.error === "string") out.push("Error:", fence(o.error));
    if (typeof o.observed === "string") out.push("Observed:", fence(o.observed));
    if (typeof o.expected === "string") out.push("Expected:", fence(o.expected));
    return out;
  });
}

/** Markdown for a CheckReport (live check or saved processing.result); unknown shapes are not trusted. */
export function observationsModel(report: unknown): string {
  const r = report as { envBroken?: unknown; notReady?: unknown; health?: unknown; checks?: unknown };
  const ok = typeof r === "object" && r !== null && Array.isArray(r.health) && Array.isArray(r.checks)
    && r.health.every(isObs) && r.checks.every(isObs);
  if (!ok) return "Saved check result is unavailable.";
  if (r.notReady === true) return "The lab was not ready, so nothing was checked.";
  const parts: string[] = [];
  if (r.envBroken === true) parts.push("**Environment problem — not your mistake**");
  parts.push(...obsLines([...(r.envBroken === true ? r.health as Observation[] : []), ...(r.checks as Observation[])]));
  if (parts.length === 0) parts.push("No checks ran.");
  return parts.join("\n\n");
}
