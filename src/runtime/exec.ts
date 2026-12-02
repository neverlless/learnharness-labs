import { spawn } from "node:child_process";
import type { Exec, ExecResult } from "../types.ts";

const DEFAULT_MAX_OUTPUT = 65536;

/** The only place that spawns processes. Env is baseEnv + opts.env, never process.env. */
export function createExec(baseEnv: { PATH: string; HOME: string; LANG?: string }): Exec {
  return (bin, argv, opts) =>
    new Promise<ExecResult>((resolve) => {
      const max = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
      const env: Record<string, string> = { ...baseEnv, ...opts.env };
      for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
      const out = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
      const size = { stdout: 0, stderr: 0 };
      let truncated = false;
      let timedOut = false;
      let spawnError: string | undefined;

      if (opts.signal?.aborted) return resolve({ code: null, stdout: "", stderr: "aborted", timedOut: false, truncated: false });

      const child = spawn(bin, [...argv], { detached: true, shell: false, env, stdio: ["pipe", "pipe", "pipe"] });

      const kill = () => {
        if (child.pid === undefined) return;
        try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
        // An escaped descendant could hold the pipes open forever; release ours.
        child.stdout.destroy();
        child.stderr.destroy();
      };
      const timer = setTimeout(() => { timedOut = true; kill(); }, opts.timeoutMs);
      const onAbort = () => kill();
      opts.signal?.addEventListener("abort", onAbort, { once: true });

      for (const name of ["stdout", "stderr"] as const) {
        child[name].on("data", (chunk: Buffer) => {
          const room = max - size[name];
          if (chunk.length > room) { truncated = true; chunk = chunk.subarray(0, Math.max(room, 0)); }
          size[name] += chunk.length;
          out[name].push(chunk);
        });
      }

      child.stdin.on("error", () => {}); // EPIPE when the child exits before reading stdin
      child.stdin.end(opts.stdin);

      child.on("error", (e) => { spawnError = e.message; });
      child.on("close", (code) => {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
        // Cap is in bytes; a cut mid-codepoint decodes to U+FFFD, still <= max chars.
        const stderr = Buffer.concat(out.stderr).toString("utf8");
        resolve({
          code: spawnError !== undefined ? null : code,
          stdout: Buffer.concat(out.stdout).toString("utf8"),
          stderr: spawnError !== undefined && !stderr ? spawnError : stderr,
          timedOut,
          truncated,
        });
      });
    });
}
