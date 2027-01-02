/**
 * Text generation through the Antigravity CLI (`agy`) in print mode, so a job
 * runs on the CLI's own login (a Gemini subscription) instead of an API key.
 * Model ids look like `agy:gemini-4-neon-high`.
 *
 * agy is an agent with tools, and the prompt carries feed text. Its own
 * `--sandbox` and settings don't stop its file, shell, or network tools, so
 * here it gets only an empty temp cwd and an allowlisted env; filesystem
 * isolation is the install's job (point STRANGER_AGENTS_AGY_BIN at a sandbox
 * wrapper, see docs/digest-posts.md). agy reports no finish reason, so
 * truncated output is not detectable here.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const AGY_MODEL_PREFIX = "agy:";
// agy cuts stdin messages off near 190KB without failing the turn.
export const AGY_MAX_INPUT_BYTES = 150_000;
// Under the digest job's 10-minute scheduler deadline.
export const AGY_TIMEOUT_MS = 8 * 60_000;
const AGY_MAX_OUTPUT_CHARS = 4 * 1024 * 1024;
const KILL_GRACE_MS = 5_000;
const ENV_ALLOW = /^(HOME|PATH|USER|LOGNAME|SHELL|LANG|LANGUAGE|TZ|TMPDIR|LC_\w+|XDG_\w+)$/;

/** The agy model name for an `agy:` model id, else null. */
export function agyModelName(model: string): string | null {
  if (!model.startsWith(AGY_MODEL_PREFIX)) return null;
  return model.slice(AGY_MODEL_PREFIX.length) || null;
}

/** Only the env agy needs to find its login (a file under HOME) and run. */
export function agyEnv(env: Record<string, string | undefined> = process.env): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(env).filter(([k]) => ENV_ALLOW.test(k)));
}

type AgyResult = { status?: string; response?: string; error?: string };

/** Final `result` event from agy's stream-json output. */
export function parseAgyStream(stdout: string): AgyResult | null {
  let result: AgyResult | null = null;
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const event = JSON.parse(line) as { event?: string; result?: AgyResult };
      if (event.event === "result" && event.result) result = event.result;
    } catch {
      // agy interleaves plain-text warnings with events
    }
  }
  return result;
}

/** One print-mode turn; the prompt goes over stdin, run from an empty sandboxed dir. */
export async function generateWithAgy(
  prompt: string,
  model: string,
  opts: { bin?: string; timeoutMs?: number; killGraceMs?: number; signal?: AbortSignal } = {},
): Promise<string> {
  const payload = JSON.stringify({ event: "user", message: { role: "user", content: prompt } }) + "\n";
  const bytes = Buffer.byteLength(payload);
  if (bytes > AGY_MAX_INPUT_BYTES) {
    throw new Error(`agy prompt is ${bytes} bytes (max ${AGY_MAX_INPUT_BYTES})`);
  }
  opts.signal?.throwIfAborted();
  const bin = opts.bin ?? process.env.STRANGER_AGENTS_AGY_BIN ?? "agy";
  const timeoutMs = opts.timeoutMs ?? AGY_TIMEOUT_MS;
  const killGraceMs =
    typeof opts.killGraceMs === "number" && Number.isFinite(opts.killGraceMs) && opts.killGraceMs >= 0
      ? opts.killGraceMs
      : KILL_GRACE_MS;
  const args = [
    "--model",
    model,
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--disable-slash-commands",
    "--sandbox",
    "-p",
    "",
  ];
  const cwd = mkdtempSync(join(tmpdir(), "agy-gen-"));
  try {
    const run = await new Promise<{ stdout: string; stderr: string; code: number | null; stopped: string | null }>(
      (resolve, reject) => {
        const child = spawn(bin, args, {
          cwd,
          env: agyEnv() as NodeJS.ProcessEnv,
          stdio: ["pipe", "pipe", "pipe"],
          detached: true,
        });
        let stdout = "";
        let stderr = "";
        let stopped: string | null = null;
        let killTimer: NodeJS.Timeout | undefined;
        // Signal the whole process group so helpers holding our pipes die too.
        const signal = (sig: NodeJS.Signals) => {
          try {
            if (child.pid) process.kill(-child.pid, sig);
          } catch {
            child.kill(sig);
          }
        };
        const stop = (reason: string) => {
          if (stopped) return;
          stopped = reason;
          signal("SIGTERM");
          killTimer = setTimeout(() => signal("SIGKILL"), killGraceMs);
        };
        const timer = setTimeout(() => stop(`timed out after ${timeoutMs}ms`), timeoutMs);
        const onAbort = () => stop("aborted");
        opts.signal?.addEventListener("abort", onAbort, { once: true });
        const cleanup = () => {
          clearTimeout(timer);
          clearTimeout(killTimer);
          opts.signal?.removeEventListener("abort", onAbort);
        };
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (d: string) => {
          stdout += d;
          if (stdout.length > AGY_MAX_OUTPUT_CHARS) stop("output too large");
        });
        child.stderr.on("data", (d: string) => {
          stderr += d;
          if (stderr.length > AGY_MAX_OUTPUT_CHARS) stop("output too large");
        });
        child.on("error", (err) => {
          cleanup();
          reject(new Error(`agy failed to start (${bin}): ${err.message}`));
        });
        child.on("close", (code) => {
          cleanup();
          resolve({ stdout, stderr, code, stopped });
        });
        child.stdin.on("error", () => {});
        child.stdin.end(payload);
      },
    );
    if (run.stopped) throw new Error(`agy ${model} ${run.stopped}`);
    const result = parseAgyStream(run.stdout);
    if (result?.status === "SUCCESS" && result.response?.trim()) return result.response;
    const detail = result?.error || run.stderr.trim().split("\n").pop() || `exit ${run.code}`;
    throw new Error(`agy ${model} failed: ${detail}`);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
