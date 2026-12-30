/** Compact model·effort labels for orchestrator tree nodes ("opus·med", "fable·low", "neon·high"). Pure, so the web panel can use it. */

const FAMILIES = ["fable", "opus", "sonnet", "haiku", "neon", "helium", "hydrogen", "astra", "sol", "luna", "terra"];
const EFFORT_SHORT: Record<string, string> = { low: "low", medium: "med", high: "high", xhigh: "xhigh", max: "max" };
const SUFFIX = /-(low|medium|high|xhigh|max)$/;

/** A model id's short name: its known family word, else its last word (version numbers and effort suffix dropped). */
export function shortModelName(model: string | null | undefined): string | null {
  const id = String(model ?? "").trim().toLowerCase().replace(SUFFIX, "");
  if (!id) return null;
  const words = id.split(/[^a-z0-9.]+/).filter(Boolean);
  const known = FAMILIES.find((f) => words.includes(f));
  if (known) return known;
  const word = [...words].reverse().find((w) => /[a-z]/.test(w) && !/^\d/.test(w));
  return (word ?? words[words.length - 1] ?? id).slice(0, 12);
}

/** "opus·med" for a pinned pair, "opus" with no known effort, null with no model. Antigravity ids carry their effort. */
export function modelEffortBadge(model: string | null | undefined, effort: string | null | undefined): string | null {
  const name = shortModelName(model);
  if (!name) return null;
  const e = effort || SUFFIX.exec(String(model ?? "").trim().toLowerCase())?.[1] || null;
  return e ? `${name}·${EFFORT_SHORT[e] ?? e}` : name;
}
