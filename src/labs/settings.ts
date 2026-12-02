import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { EngineSetting, Settings } from "../types.ts";

export const DEFAULT_SETTINGS: Settings = { memBudgetMiB: 3072, minFreeDiskGiB: 10, idleTtlMin: 60, teardownOnConclude: true, engine: "auto", dockerSocket: "" };
export const ENGINES: readonly EngineSetting[] = ["auto", "orbstack", "docker-desktop", "colima", "rancher-desktop", "docker"];

export function validateSettings(x: unknown): Settings {
  const o = (x ?? {}) as Record<string, unknown>;
  const num = (k: "memBudgetMiB" | "minFreeDiskGiB" | "idleTtlMin"): number => {
    const v = o[k] ?? DEFAULT_SETTINGS[k];
    if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`settings.${k} must be a finite number`);
    return v;
  };
  const tc = o.teardownOnConclude ?? DEFAULT_SETTINGS.teardownOnConclude;
  if (typeof tc !== "boolean") throw new Error("settings.teardownOnConclude must be a boolean");
  const engine = o.engine ?? DEFAULT_SETTINGS.engine;
  if (!ENGINES.includes(engine as EngineSetting)) throw new Error(`settings.engine must be one of ${ENGINES.join(", ")}`);
  const dockerSocket = o.dockerSocket ?? DEFAULT_SETTINGS.dockerSocket;
  if (typeof dockerSocket !== "string" || (dockerSocket && !/^unix:\/\/\//.test(dockerSocket))) throw new Error("settings.dockerSocket must be empty or a unix:///absolute/path socket");
  const s: Settings = { memBudgetMiB: num("memBudgetMiB"), minFreeDiskGiB: num("minFreeDiskGiB"), idleTtlMin: num("idleTtlMin"), teardownOnConclude: tc, engine: engine as EngineSetting, dockerSocket };
  if (s.memBudgetMiB < 256) throw new Error("settings.memBudgetMiB must be >= 256");
  if (s.idleTtlMin < 5) throw new Error("settings.idleTtlMin must be >= 5");
  if (s.minFreeDiskGiB < 0) throw new Error("settings.minFreeDiskGiB must be >= 0");
  return s;
}

export async function loadSettings(dir: string): Promise<Settings> {
  let raw: string;
  try { raw = await readFile(join(dir, "settings.json"), "utf8"); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return { ...DEFAULT_SETTINGS }; throw e; }
  return validateSettings(JSON.parse(raw));
}

export async function saveSettings(dir: string, s: Settings): Promise<void> {
  const v = validateSettings(s);
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `settings.json.${process.pid}.${Date.now()}.tmp`);
  await writeFile(tmp, JSON.stringify(v, null, 2));
  await rename(tmp, join(dir, "settings.json"));
}
