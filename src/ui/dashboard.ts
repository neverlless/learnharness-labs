import type { PluginFrontendContext } from "learnharness-plugin-api";
import type { Endpoint, LabRecord } from "../types.ts";
import { fence } from "./model.ts";

interface Usage { usedMiB: number; capMiB: number; freeDiskGiB: number; budgetMiB: number; availableMiB: number }
interface Preflight { ok: boolean; reasons: string[]; engine?: { kind: Endpoint["kind"]; socket: string } | null; bins: Endpoint["bins"] | null; machinesAllowed: boolean; templates: string[]; usage?: Usage; usageError?: string }
interface Outcome { pulled?: string[]; removed?: string[]; failed: { ref: string; error: string }[] }

const BINS = ["docker", "kubectl", "k3d", "orb"] as const;

/** Pure: status markdown for labs.preflight. */
export function preflightMarkdown(p: Preflight): string {
  const out = [p.ok ? `**Docker engine ready.** ${p.templates.length} lab template(s) available.` : "**Labs are unavailable.**"];
  if (p.engine) out.push(`Engine: ${p.engine.kind} (\`unix://${p.engine.socket}\`)`);
  if (p.reasons.length) out.push(fence(p.reasons.join("\n")));
  const u = p.usage;
  if (u) out.push(`Free lab budget: ${u.availableMiB} of ${u.budgetMiB} MiB (engine memory ${u.usedMiB} / ${u.capMiB} MiB used, ${u.freeDiskGiB.toFixed(1)} GiB disk free).`);
  else if (p.usageError) out.push("Resource usage unavailable:", fence(p.usageError));
  const missing = p.bins ? BINS.filter((b) => !p.bins![b] && (b !== "orb" || p.engine?.kind === "orbstack")) : [];
  if (missing.length) out.push(`Missing binaries: ${missing.join(", ")}`);
  if (p.engine?.kind === "orbstack" && p.bins?.orb && !p.machinesAllowed) {
    out.push("Machine labs are disabled while OrbStack exposes machine ports to the LAN. To allow them, run:", fence("orb config set machines.expose_ports_to_lan false"));
  }
  return out.join("\n\n");
}

function outcomeMarkdown(what: string, o: Outcome): string {
  const done = o.pulled ?? o.removed ?? [];
  const out = [`${what}: ${done.length} image(s).`];
  if (o.failed.length) out.push(fence(o.failed.map((f) => `${f.ref}: ${f.error}`).join("\n")));
  return out.join("\n\n");
}

export function mountDashboard(ctx: PluginFrontendContext, container: HTMLElement, signal: AbortSignal): () => void {
  const root = container.appendChild(document.createElement("div"));
  root.className = "ll-dashboard";
  const pre = ctx.ui.mountMarkdown(root.appendChild(document.createElement("div")), { text: "Loading…" }, { signal });
  const tools = root.appendChild(document.createElement("div"));
  tools.className = "ll-actions";
  const status = ctx.ui.mountMarkdown(root.appendChild(document.createElement("div")), { text: "" }, { signal });
  const table = root.appendChild(document.createElement("table"));
  table.className = "ll-table";
  let rows: AbortController | undefined;
  let seq = 0;

  const act = async (what: string, op: string, input?: unknown) => {
    status.update({ text: `${what}…` });
    try {
      const r = await ctx.call<Outcome | { ok: boolean }>(op, input);
      status.update({ text: "failed" in r ? outcomeMarkdown(what, r) : `${what}: done.` });
    } catch (e) {
      status.update({ text: `${what} failed:\n\n${fence((e as Error).message)}` });
    }
    void load();
  };
  const button = (el: HTMLElement, label: string, onClick: () => Promise<void>, s: AbortSignal, variant: "outline" | "destructive" = "outline") =>
    ctx.ui.mountButton(el, { label, onClick, variant, size: "sm" }, { signal: s });

  button(tools.appendChild(document.createElement("span")), "Tear down all", () => act("Tear down all", "labs.teardownAll"), signal, "destructive");
  button(tools.appendChild(document.createElement("span")), "Pre-pull images", () => act("Pre-pull", "labs.prepull"), signal);
  button(tools.appendChild(document.createElement("span")), "Remove lab images", () => act("Remove images", "labs.pruneImages"), signal);

  const renderLabs = (labs: LabRecord[]) => {
    rows?.abort();
    rows = new AbortController();
    const s = AbortSignal.any([signal, rows.signal]);
    table.replaceChildren();
    const head = table.createTHead().insertRow();
    for (const h of ["Template", "Chat", "State", "Age", ""]) head.appendChild(document.createElement("th")).textContent = h;
    const body = table.createTBody();
    if (!labs.length) { const c = body.insertRow().insertCell(); c.colSpan = 5; c.textContent = "No labs."; return; }
    for (const lab of [...labs].reverse()) {
      const tr = body.insertRow();
      const age = Math.max(0, Math.round((Date.now() - lab.createdAt) / 60000));
      for (const v of [lab.template, lab.chatId, lab.error ? `${lab.state}: ${lab.error}` : lab.state, `${age} min`]) tr.insertCell().textContent = v;
      const cell = tr.insertCell();
      cell.className = "ll-actions";
      if (lab.state === "provisioning" || lab.state === "ready") {
        button(cell.appendChild(document.createElement("span")), "Tear down", () => act("Tear down", "labs.teardown", { labId: lab.labId }), s, "destructive");
      }
      if (lab.state === "ready" || lab.state === "failed") button(cell.appendChild(document.createElement("span")), "Reset", () => act("Reset", "labs.reset", { problemId: lab.problemId }), s);
    }
  };

  const load = async () => {
    const my = ++seq;
    try {
      const [p, labs] = await Promise.all([ctx.call<Preflight>("labs.preflight"), ctx.call<LabRecord[]>("labs.list")]);
      if (my !== seq || signal.aborted) return;
      pre.update({ text: preflightMarkdown(p) });
      renderLabs(labs);
    } catch (e) {
      if (my === seq && !signal.aborted) pre.update({ text: `Could not load labs:\n\n${fence((e as Error).message)}` });
    }
  };

  const offNote = ctx.onNotification((ev) => { if (ev.topic === "labs-changed") void load(); });
  const offResync = ctx.onResync(() => void load());
  void load();
  return () => { offNote(); offResync(); rows?.abort(); root.remove(); };
}
