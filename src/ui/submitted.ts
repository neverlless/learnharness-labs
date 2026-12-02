import type { PluginFrontendContext, PluginProblemProcessingOutcome } from "learnharness-plugin-api";
import { fence, observationsModel } from "./model.ts";

export function mountLabSubmitted(ctx: PluginFrontendContext, props: { signal: AbortSignal; processing?: PluginProblemProcessingOutcome; footerContainer?: HTMLElement }, container: HTMLElement): () => void {
  const p = props.processing;
  const text = p === undefined ? "No check result."
    : "error" in p ? `Check failed:\n\n${fence(String(p.error))}`
    : observationsModel(p.result);
  const h = ctx.ui.mountMarkdown(props.footerContainer ?? container, { text }, { signal: props.signal });
  return () => h.dispose();
}
