import type { PluginFrontendContext, PluginProblemRenderer, PluginSettingsRow } from "learnharness-plugin-api";
import type { Settings } from "./types.ts";
import { mountLabEditor, type LabPayload } from "./ui/editor.ts";
import { mountLabSubmitted } from "./ui/submitted.ts";
import { mountDashboard } from "./ui/dashboard.ts";

function registerLabSettings(ctx: PluginFrontendContext, initial: Settings): void {
  let current = initial;
  const save = (key: keyof Settings) => async (value: number | boolean) => {
    current = await ctx.call<Settings>("settings.save", { ...current, [key]: value });
    handle.update({ rows: rows() });
  };
  const num = (key: "memBudgetMiB" | "minFreeDiskGiB" | "idleTtlMin", label: string, description: string, min: number, step: number): PluginSettingsRow =>
    ({ type: "number", key, label, description, min, step, value: current[key], onChange: save(key) });
  const rows = (): PluginSettingsRow[] => [
    num("memBudgetMiB", "Memory budget (MiB)", "Largest lab footprint allowed to start.", 256, 256),
    num("minFreeDiskGiB", "Minimum free disk (GiB)", "Refuse to start a lab below this free disk space.", 0, 1),
    num("idleTtlMin", "Idle timeout (minutes)", "Tear down a lab after this long without activity.", 5, 5),
    { type: "toggle", key: "teardownOnConclude", label: "Tear down when the problem ends", value: current.teardownOnConclude, onChange: save("teardownOnConclude") },
  ];
  const handle = ctx.registerSettings({ rows: rows() });
}

export function activate(ctx: PluginFrontendContext): () => void {
  const offs: (() => void)[] = [];
  offs.push(ctx.registerProblemRenderer({
    id: "lab",
    supportedContractVersions: [1],
    mountSubmissionEditor: (container, props) => mountLabEditor(ctx, container, props),
    mountSubmitted: (container, props) => props.signal.aborted ? undefined : mountLabSubmitted(ctx, props, container),
  } satisfies PluginProblemRenderer<LabPayload, { labId: string }>));
  offs.push(ctx.registerView({ id: "labs", name: "Labs", mount: (container, signal) => mountDashboard(ctx, container, signal) }));
  offs.push(ctx.registerAction({ id: "open-labs", name: "Labs", run: () => ctx.app.openView("labs") }));
  offs.push(ctx.placeAction({ id: "labs-sidebar", actionId: "open-labs", location: "sidebar" }));
  ctx.call<Settings>("settings.get")
    .then((s) => { if (!ctx.signal.aborted) registerLabSettings(ctx, s); })
    .catch((e) => console.warn("orbstack-labs: settings unavailable:", e));
  return () => { for (const off of offs.reverse()) { try { off(); } catch { /* host may have unregistered already */ } } };
}
