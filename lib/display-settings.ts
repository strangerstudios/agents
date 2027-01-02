import { userGet, userSet } from "./user-storage";

/** User-scoped localStorage key for dimming >2h Recent inbox rows (kept for backward compatibility). */
export const BLUR_OLDER_RECENT_KEY = "agents-blur-older-recent";

/** Root attribute on <html> activating the opt-in stale-row dim and grayscale-avatar CSS rules. */
export const BLUR_OLDER_RECENT_ATTR = "data-blur-older-recent";

/** Read the persisted preference (defaults to false / off). */
export function readBlurOlderRecent(): boolean {
  if (typeof localStorage === "undefined") return false;
  try {
    return userGet(BLUR_OLDER_RECENT_KEY) === "true";
  } catch {
    return false;
  }
}

/** Sync the root HTML attribute so stale-row dim and grayscale-avatar rules apply only when opted in. */
export function applyBlurOlderRecent(
  enabled: boolean,
  root: HTMLElement | null = typeof document !== "undefined" ? document.documentElement : null,
): void {
  if (!root) return;
  if (enabled) {
    root.setAttribute(BLUR_OLDER_RECENT_ATTR, "true");
  } else {
    root.removeAttribute(BLUR_OLDER_RECENT_ATTR);
  }
}

/** Persist the preference and apply it immediately to the document root. */
export function writeBlurOlderRecent(enabled: boolean): boolean {
  applyBlurOlderRecent(enabled);
  if (typeof localStorage === "undefined") return false;
  try {
    return userSet(BLUR_OLDER_RECENT_KEY, String(enabled));
  } catch {
    return false;
  }
}
