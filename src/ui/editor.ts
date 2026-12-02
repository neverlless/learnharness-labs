import type { JsonValue, PluginFrontendContext, PluginProblemEditorHandle, PluginProblemEditorProps } from "learnharness-plugin-api";
import type { EnsureResult } from "../labs/manager.ts";
import { editorModel, inline, observationsModel, type EditorAction, type LabExtras } from "./model.ts";

// a type alias, not an interface: the host requires payloads assignable to JsonValue
export type LabPayload = { template: string; templateVersion: number; params: { [k: string]: JsonValue } };
interface LabInfo { task: string; connect: string[]; hints: string[] }

const LABELS: Record<EditorAction, string> = {
  start: "Start lab", takeOver: "Tear it down and start this one", reset: "Reset lab", check: "Check", hints: "Show hints",
};

export function mountLabEditor(ctx: PluginFrontendContext, container: HTMLElement, props: PluginProblemEditorProps<LabPayload>): PluginProblemEditorHandle {
  const life = new AbortController();
  const signal = AbortSignal.any([props.signal, life.signal]);
  const root = container.appendChild(document.createElement("div"));
  root.className = "ll-editor";
  const mainEl = root.appendChild(document.createElement("div"));
  const actionsEl = root.appendChild(document.createElement("div"));
  actionsEl.className = "ll-actions";
  const checkEl = root.appendChild(document.createElement("div"));
  const main = ctx.ui.mountMarkdown(mainEl, { text: "" }, { signal });
  const check = ctx.ui.mountMarkdown(checkEl, { text: "" }, { signal });

  const { chatId, problemId } = props;
  const req = (start: boolean) => ({ chatId, problemId, template: props.input.payload.template, params: props.input.payload.params, start });
  let active = props.active;
  let result: EnsureResult | { state: "loading" } = { state: "loading" };
  let extras: LabExtras = {};
  let started = false;
  let busy = false;
  let showHints = false;
  let sent = JSON.stringify(props.submission);
  let seq = 0;
  let buttons: AbortController | undefined;

  const render = () => {
    if (signal.aborted) return;
    const m = editorModel(result, extras);
    const hints = showHints && extras.hints?.length ? ["Hints:", extras.hints.map((h) => `- ${inline(h)}`).join("\n")] : [];
    main.update({ text: [m.taskText, `**${m.title}**`, ...m.body, ...hints].filter(Boolean).join("\n\n") });
    if (result.state !== "ready") check.update({ text: "" });
    buttons?.abort();
    buttons = new AbortController();
    actionsEl.replaceChildren();
    for (const a of m.actions) {
      const label = a === "hints" && showHints ? "Hide hints" : LABELS[a];
      ctx.ui.mountButton(actionsEl.appendChild(document.createElement("span")), {
        label, disabled: busy, variant: a === "takeOver" ? "destructive" : a === "check" ? "default" : "outline", onClick: () => run(a),
      }, { signal: AbortSignal.any([signal, buttons.signal]) });
    }
    // The editor never submits; it only publishes whether the lab is ready.
    const next = JSON.stringify(m.submission);
    if (started && next !== sent) { sent = next; props.onChange(m.submission); }
  };

  const show = async (r: EnsureResult) => {
    const info = await ctx.call<LabInfo>("labs.get", { problemId });
    return { r, ex: { task: info.task, connect: info.connect, hints: info.hints } };
  };
  const apply = async (load: () => Promise<EnsureResult>) => {
    const my = ++seq;
    let next: { r: EnsureResult; ex: LabExtras };
    try { next = await show(await load()); }
    catch (e) { next = { r: { state: "refused", reason: (e as Error).message }, ex: {} }; }
    if (my !== seq || signal.aborted) return;
    started = true;
    result = next.r;
    extras = next.ex;
    render();
  };
  const refresh = () => { if (active || started) void apply(() => ctx.call<EnsureResult>("labs.ensure", req(false))); };

  const run = async (a: EditorAction) => {
    if (a === "hints") { showHints = !showHints; render(); return; }
    busy = true;
    render();
    try {
      if (a === "check") check.update({ text: observationsModel(await ctx.call("labs.check", { problemId })) });
      else if (a === "start") await apply(() => ctx.call<EnsureResult>("labs.ensure", req(true)));
      else if (a === "takeOver") await apply(() => ctx.call<EnsureResult>("labs.takeOver", req(true)));
      else await apply(() => ctx.call<EnsureResult>("labs.reset", { problemId }));
    } catch (e) {
      check.update({ text: `Check failed:\n\n${inline((e as Error).message)}` });
    } finally {
      busy = false;
      render();
    }
  };

  const offNote = ctx.onNotification((ev) => { if (ev.topic === "labs-changed") refresh(); });
  const offResync = ctx.onResync(refresh);
  const dispose = () => {
    if (life.signal.aborted) return;
    life.abort();
    offNote();
    offResync();
    root.remove();
  };
  if (props.signal.aborted) dispose();
  else props.signal.addEventListener("abort", dispose, { once: true });
  render();
  refresh();

  return {
    update(next) {
      const wake = next.active && !active;
      active = next.active;
      if (wake && !started) refresh();
    },
    focus() { root.querySelector("button")?.focus(); },
    dispose,
  };
}
