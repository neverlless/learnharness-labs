export const PLUGIN_ID = "orbstack-labs";

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Mirrors upstream activeProblemCallOf (honest activation: only calls with a
 * clean result count). Anything not understood returns "unknown" so the
 * caller keeps the lab; a wrong null would destroy a learner's work.
 */
export function activeLabProblemId(messages: unknown): string | null | "unknown" {
  if (!Array.isArray(messages)) return "unknown";
  const results = new Map<string, Rec>();
  for (const m of messages) {
    if (!isRec(m) || typeof m.role !== "string") return "unknown";
    if (m.role !== "toolResult") continue;
    if (typeof m.toolCallId !== "string" || typeof m.isError !== "boolean") return "unknown";
    results.set(m.toolCallId, m);
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as Rec;
    if (m.role === "custom") {
      if (m.customType === "problem-dismissed") return null;
      continue;
    }
    if (m.role !== "assistant") continue;
    if (!Array.isArray(m.content)) return "unknown";
    for (let b = m.content.length - 1; b >= 0; b--) {
      const block = m.content[b];
      if (!isRec(block) || typeof block.type !== "string") return "unknown";
      if (block.type !== "toolCall") continue;
      if (typeof block.id !== "string" || typeof block.name !== "string") return "unknown";
      const result = results.get(block.id);
      if (!result || result.isError) continue; // dangling or errored: never happened
      if (block.name === "conclude") return null;
      if (block.name === "problem") return null; // native problem is active
      const details = result.details;
      if (!isRec(details) || !("pluginProblem" in details)) continue; // ordinary tool
      const p = details.pluginProblem;
      if (!isRec(p) || typeof p.pluginId !== "string" || typeof p.problemId !== "string" || !p.problemId) return "unknown";
      return p.pluginId === PLUGIN_ID ? p.problemId : null;
    }
  }
  return null;
}
