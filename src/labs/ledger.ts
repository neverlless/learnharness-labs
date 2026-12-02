import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { LabRecord } from "../types.ts";

interface LedgerFile { version: 1; labs: LabRecord[]; pulledImages: string[] }

/** In-memory ledger mirrored to <labsDir>/ledger.json; every save is temp file + rename. */
export class Ledger {
  labs: LabRecord[] = [];
  private images: string[] = [];

  constructor(private path: string) {
    let raw: string;
    try { raw = readFileSync(path, "utf8"); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return; throw e; }
    const f = JSON.parse(raw) as Partial<LedgerFile>;
    if (typeof f.version !== "number" || f.version > 1) throw new Error(`unsupported ledger version ${String(f.version)} in ${path}`);
    this.labs = Array.isArray(f.labs) ? f.labs : [];
    this.images = Array.isArray(f.pulledImages) ? f.pulledImages : [];
  }

  save(): void {
    const dir = dirname(this.path);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, `.ledger.${process.pid}.${Date.now()}.tmp`);
    const data: LedgerFile = { version: 1, labs: this.labs, pulledImages: this.images };
    writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    renameSync(tmp, this.path);
  }

  addPulledImages(refs: string[]): void {
    this.images = [...new Set([...this.images, ...refs])];
    this.save();
  }

  removePulledImages(refs: string[]): void {
    this.images = this.images.filter((r) => !refs.includes(r));
    this.save();
  }

  pulledImages(): string[] { return [...this.images]; }
}
