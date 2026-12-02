// Proves each curated lab is solvable: provision → checks fail → solution → checks pass → teardown, twice.
// Drives the real LabManager from dist/backend.cjs, so it exercises the plugin's own provision/check path.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const USAGE = `usage: node scripts/selftest.mjs [--endpoint orbstack|ci] (<template-id> | --all)

Creates real labs (containers, k3d clusters, OrbStack machines) one at a time and tears them down.
Machine templates are skipped on the ci endpoint. Requires \`npm run build\` first.`;

const ROUNDS = 2;
const READY_CAP_MS = 600_000;
const POLL_MS = 2_000;
const CHECK_CAP_MS = 120_000;
const SOLUTION_CMD_MS = 180_000;
const SETTINGS = { memBudgetMiB: 6144, minFreeDiskGiB: 10, idleTtlMin: 60, teardownOnConclude: true };

export function parseArgs(argv) {
  const o = { endpoint: "orbstack", all: false, ids: [], help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") o.help = true;
    else if (a === "--all") o.all = true;
    else if (a === "--endpoint") {
      o.endpoint = argv[++i];
      if (o.endpoint !== "orbstack" && o.endpoint !== "ci") throw new Error(`--endpoint must be orbstack or ci, got ${o.endpoint}`);
    } else if (a.startsWith("-")) throw new Error(`unknown option ${a}`);
    else o.ids.push(a);
  }
  if (!o.help && o.all === (o.ids.length > 0)) throw new Error("give exactly one of <template-id> or --all");
  return o;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const brief = (r) => JSON.stringify({ envBroken: r.envBroken, notReady: r.notReady, health: r.health, checks: r.checks }).slice(0, 1500);

async function waitReady(m, problemId) {
  const until = Date.now() + READY_CAP_MS;
  for (;;) {
    const rec = m.list().findLast((r) => r.problemId === problemId);
    if (!rec) throw new Error("lab record vanished");
    if (rec.state === "ready") return rec;
    if (rec.state !== "provisioning") throw new Error(`provisioning ended ${rec.state}: ${rec.error ?? ""}`);
    if (Date.now() > until) throw new Error(`not ready after ${READY_CAP_MS / 1000}s`);
    await sleep(POLL_MS);
  }
}

async function round(api, ep, m, t, n) {
  const problemId = `selftest-${t.id}-${n}`;
  const res = await m.ensure({ chatId: "selftest", problemId, template: t.id, params: {}, start: true });
  if (res.state !== "provisioning" && res.state !== "ready") throw new Error(`ensure: ${JSON.stringify(res)}`);
  const labId = res.lab.labId;
  try {
    const rec = await waitReady(m, problemId);
    const before = await m.check(problemId, AbortSignal.timeout(CHECK_CAP_MS));
    if (before.notReady || before.envBroken || !before.health.every((o) => o.ok)) throw new Error(`pre-solution env not healthy: ${brief(before)}`);
    if (!before.checks.some((o) => !o.ok)) throw new Error(`no failing check before the solution: ${brief(before)}`);
    const provider = api.providerFor(t.runtime);
    const vars = { ...rec.params, ...api.imageVars(t), labId, kubeconfig: rec.handle?.kubeconfig ?? "" };
    for (const cmd of api.render(t.solution, vars)) {
      const r = await provider.run(ep, rec.handle, cmd, { timeoutMs: SOLUTION_CMD_MS });
      if (r.code !== 0) throw new Error(`solution ${JSON.stringify(cmd)} exit ${r.code}${r.timedOut ? " (timed out)" : ""}: ${(r.stderr || r.stdout).trim().slice(0, 1000)}`);
    }
    const after = await m.check(problemId, AbortSignal.timeout(CHECK_CAP_MS));
    if (after.notReady || after.envBroken || after.checks.length !== t.checks.length || !after.checks.every((o) => o.ok)) {
      throw new Error(`checks not all ok after the solution: ${brief(after)}`);
    }
  } finally {
    await m.teardown(labId);
  }
}

async function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); }
  catch (e) { console.error(`${e.message}\n\n${USAGE}`); return 2; }
  if (opts.help) { console.log(USAGE); return 0; }

  const root = fileURLToPath(new URL("../", import.meta.url));
  const backendPath = join(root, "dist", "backend.cjs");
  if (!existsSync(backendPath)) { console.error("dist/backend.cjs not found; run npm run build first"); return 2; }
  const api = createRequire(import.meta.url)(backendPath).__selftest;
  const templatesDir = join(root, "templates");
  const templates = api.loadTemplates(templatesDir, api.PRIMITIVES);
  const ids = opts.all ? [...templates.keys()] : opts.ids;
  const unknown = ids.filter((id) => !templates.has(id));
  if (unknown.length) { console.error(`unknown template(s): ${unknown.join(", ")}; available: ${[...templates.keys()].join(", ")}`); return 2; }

  const labsDir = mkdtempSync(join(tmpdir(), "lhlabs-selftest-"));
  let ep;
  if (opts.endpoint === "ci") {
    const { createCiEndpoint } = await import("./ci-endpoint.mjs");
    ep = createCiEndpoint(api.createExec, labsDir);
  } else {
    const home = homedir();
    const { missing: _m, ...bins } = api.resolveBins(home);
    ep = await api.createOrbstackEndpoint(api.orbstackExec(bins, home), home, labsDir);
  }
  const m = new api.LabManager({ ep, templates, templatesDir, ledgerPath: join(labsDir, "ledger.json"), settings: () => (opts.endpoint === "ci" ? { ...SETTINGS, minFreeDiskGiB: 2 } : SETTINGS) });
  const onSignal = () => { m.teardownAll().finally(() => process.exit(130)); };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  let failed = 0;
  try {
    for (const id of ids) {
      const t = templates.get(id);
      if (t.runtime === "machine" && !ep.machinesAllowed) {
        console.log(`SKIP ${id}: machine labs need OrbStack with machines.expose_ports_to_lan=false (endpoint ${ep.kind})`);
        continue;
      }
      for (let n = 1; n <= ROUNDS; n++) {
        const started = Date.now();
        try {
          await round(api, ep, m, t, n);
          console.log(`PASS ${id} (round ${n}, ${Math.round((Date.now() - started) / 1000)}s)`);
        } catch (e) {
          failed++;
          console.log(`FAIL ${id} (round ${n}): ${e.message}`);
          break;
        }
      }
    }
  } finally {
    await m.teardownAll();
    rmSync(labsDir, { recursive: true, force: true });
  }
  return failed ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then((code) => { process.exitCode = code; }, (e) => { console.error(`FAIL selftest: ${e.message}`); process.exitCode = 1; });
}
