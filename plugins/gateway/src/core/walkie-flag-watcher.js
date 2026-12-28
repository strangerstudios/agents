import { watch, existsSync, mkdirSync } from "node:fs";
import path from "node:path";

const DEFAULT_FLAG = path.join(process.cwd(), "data", "walkie.disabled");
const POLL_MS = 10_000;
const DEBOUNCE_MS = 250;

/**
 * Soft kill-switch for walkie using a flag file: present = off, absent = on. Detection is
 * fs.watch on the parent dir (fires on create/unlink) plus a poll fallback,
 * since fs.watch misses events on some filesystems/editors. Every observed
 * state change calls onDesiredChange(enabled). The control core also gates on
 * config, so this can only disable a configured platform, never enable one the
 * config turned off.
 */
export function createWalkieFlagWatcher({ onDesiredChange, logger = console } = {}) {
  const flagPath = process.env.WALKIE_DISABLE_FLAG || DEFAULT_FLAG;
  const dir = path.dirname(flagPath);
  const flagName = path.basename(flagPath);
  let lastDisabled = null;
  let fsWatcher = null;
  let pollTimer = null;
  let debounceTimer = null;

  function flagPresent() {
    try { return existsSync(flagPath); } catch { return false; }
  }

  function evaluate() {
    const disabled = flagPresent();
    if (disabled === lastDisabled) return;
    lastDisabled = disabled;
    logger.log?.(`[gateway][walkie] disable flag ${disabled ? "present -> stopping" : "absent -> starting"} (${flagPath})`);
    onDesiredChange?.(!disabled);
  }

  function scheduleEvaluate() {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(evaluate, DEBOUNCE_MS);
  }

  function start() {
    try { if (!existsSync(dir)) mkdirSync(dir, { recursive: true }); } catch {}
    evaluate(); // initial sync so boot honors the flag immediately
    try {
      fsWatcher = watch(dir, (_event, filename) => {
        if (!filename || filename.toString() === flagName) scheduleEvaluate();
      });
    } catch (err) {
      logger.warn?.(`[gateway][walkie] fs.watch unavailable, relying on poll: ${err.message}`);
    }
    pollTimer = setInterval(evaluate, POLL_MS);
    if (pollTimer.unref) pollTimer.unref();
  }

  function stop() {
    if (debounceTimer) clearTimeout(debounceTimer);
    if (pollTimer) clearInterval(pollTimer);
    try { fsWatcher?.close(); } catch {}
    fsWatcher = null;
    pollTimer = null;
    debounceTimer = null;
  }

  return { start, stop };
}
