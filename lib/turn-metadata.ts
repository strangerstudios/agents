import { stripSpokenCommentMarkers } from "./voice";

export type TurnMetadata = {
  model?: string | null;
  reasoningLevel?: string | null;
  durationMs?: number | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  totalTokens?: number | null;
  costUsd?: number | null;
};

/** Shorten a provider/date-qualified model identifier for compact turn display. */
export function formatTurnModel(model?: string | null): string | null {
  if (typeof model !== "string") return null;
  const trimmed = model.trim();
  const lower = trimmed.toLowerCase();
  if (!trimmed || lower === "auto" || lower === "<synthetic>") return null;
  const withoutProvider = trimmed.includes("/") ? trimmed.slice(trimmed.lastIndexOf("/") + 1) : trimmed;
  const withoutTag = withoutProvider.replace(/:(free|nitro|floor|online|exacto)$/i, "");
  const withoutDate = withoutTag.replace(/-20\d{6}$/, "");
  return withoutDate.trim() || null;
}

/** Format a non-default reasoning/effort level, omitting off/none/default. */
export function formatTurnReasoning(level?: string | null): string | null {
  if (typeof level !== "string") return null;
  const normalized = level.trim().toLowerCase();
  if (!normalized || normalized === "off" || normalized === "none" || normalized === "default") {
    return null;
  }
  return normalized;
}

/** Format a positive turn duration in milliseconds into a compact human string. */
export function formatTurnDuration(durationMs?: number | null): string | null {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs <= 0) {
    return null;
  }
  if (durationMs < 1000) {
    return `${Math.round(durationMs)}ms`;
  }
  if (durationMs < 60_000) {
    return `${(durationMs / 1000).toFixed(1)}s`;
  }
  const totalSeconds = Math.round(durationMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}

export function resolveTurnTotalTokens(
  meta?: Pick<TurnMetadata, "inputTokens" | "outputTokens" | "totalTokens"> | null,
): number | null {
  if (!meta) return null;
  if (typeof meta.totalTokens === "number" && Number.isFinite(meta.totalTokens) && meta.totalTokens > 0) {
    return Math.round(meta.totalTokens);
  }
  const hasInput = typeof meta.inputTokens === "number" && Number.isFinite(meta.inputTokens) && meta.inputTokens >= 0;
  const hasOutput = typeof meta.outputTokens === "number" && Number.isFinite(meta.outputTokens) && meta.outputTokens >= 0;
  if (!hasInput && !hasOutput) return null;
  const sum = (hasInput ? meta.inputTokens! : 0) + (hasOutput ? meta.outputTokens! : 0);
  return sum > 0 ? Math.round(sum) : null;
}

/** Format turn token totals compactly (e.g. `850 tok`, `1.8k tok`, `1.25M tok`). */
export function formatTurnTokens(
  meta?: Pick<TurnMetadata, "inputTokens" | "outputTokens" | "totalTokens"> | null,
): string | null {
  const total = resolveTurnTotalTokens(meta);
  if (total == null) return null;
  if (total < 1000) {
    return `${total} tok`;
  }
  if (total < 1_000_000) {
    const value = total >= 100_000
      ? String(Math.round(total / 1000))
      : (total / 1000).toFixed(1).replace(/\.0$/, "");
    return `${value}k tok`;
  }
  const millions = (total / 1_000_000).toFixed(2).replace(/\.?0+$/, "");
  return `${millions}M tok`;
}

/** Build an optional tooltip breakdown when input and output tokens are both present. */
export function formatTurnTokenDetail(
  meta?: Pick<TurnMetadata, "inputTokens" | "outputTokens" | "totalTokens"> | null,
): string | undefined {
  if (!meta) return undefined;
  const hasInput = typeof meta.inputTokens === "number" && Number.isFinite(meta.inputTokens) && meta.inputTokens >= 0;
  const hasOutput = typeof meta.outputTokens === "number" && Number.isFinite(meta.outputTokens) && meta.outputTokens >= 0;
  if (!hasInput || !hasOutput) return undefined;
  if (meta.inputTokens! + meta.outputTokens! <= 0) return undefined;
  return `${Math.round(meta.inputTokens!).toLocaleString("en-US")} in · ${Math.round(meta.outputTokens!).toLocaleString("en-US")} out`;
}

/** Format a positive USD cost compactly (e.g. `$0.0014`, `$0.014`, `$1.25`). */
export function formatTurnCost(costUsd?: number | null): string | null {
  if (typeof costUsd !== "number" || !Number.isFinite(costUsd) || costUsd <= 0) {
    return null;
  }
  if (costUsd < 0.0001) return "<$0.0001";
  if (costUsd < 0.01) return `$${costUsd.toFixed(4)}`;
  if (costUsd < 1) return `$${costUsd.toFixed(3)}`;
  return `$${costUsd.toFixed(2)}`;
}

export type FormatTurnMetadataOptions = {
  /** Whether to include USD dollar cost (admin-only; defaults to false). */
  showCost?: boolean;
};

/** Return ordered non-empty metadata pills for an assistant turn footer. */
export function formatTurnMetadataParts(
  meta?: TurnMetadata | null,
  options?: FormatTurnMetadataOptions,
): string[] {
  if (!meta) return [];
  const parts: string[] = [];
  const model = formatTurnModel(meta.model);
  if (model) parts.push(model);

  const reasoning = formatTurnReasoning(meta.reasoningLevel);
  if (reasoning && !(model && model.toLowerCase().endsWith(`-${reasoning}`))) {
    parts.push(reasoning);
  }

  const duration = formatTurnDuration(meta.durationMs);
  if (duration) parts.push(duration);

  const tokens = formatTurnTokens(meta);
  if (tokens) parts.push(tokens);

  if (options?.showCost) {
    const cost = formatTurnCost(meta.costUsd);
    if (cost) parts.push(cost);
  }

  return parts;
}

/** Dot-separated summary of available turn metadata, or empty string if none. */
export function formatTurnMetadataSummary(
  meta?: TurnMetadata | null,
  options?: FormatTurnMetadataOptions,
): string {
  return formatTurnMetadataParts(meta, options).join(" · ");
}

function readSingleProviderCost(providerMetadata: unknown): number | null {
  if (!providerMetadata || typeof providerMetadata !== "object") return null;
  const meta = providerMetadata as Record<string, unknown>;
  const openrouter = meta.openrouter as { usage?: { cost?: unknown }; cost?: unknown } | undefined;
  const candidates = [
    openrouter?.usage?.cost,
    openrouter?.cost,
    (meta.openai as { cost?: unknown } | undefined)?.cost,
    (meta.anthropic as { cost?: unknown } | undefined)?.cost,
  ];
  for (const c of candidates) {
    if (typeof c === "number" && Number.isFinite(c) && c > 0) return c;
  }
  return null;
}

/** Extract provider-reported USD cost across steps when available; never estimates. */
export function extractProviderCostUsd(
  steps?: ReadonlyArray<{ providerMetadata?: unknown }> | null,
  providerMetadata?: unknown,
): number | null {
  if (Array.isArray(steps) && steps.length > 0) {
    let total = 0;
    let found = false;
    for (const step of steps) {
      const c = readSingleProviderCost(step?.providerMetadata);
      if (c != null) {
        total += c;
        found = true;
      }
    }
    if (found && total > 0) return total;
  }
  return readSingleProviderCost(providerMetadata);
}

/** Strip voice-only `<!-- spoken: ... -->` HTML comment markers before copying. */
export function cleanReplyTextForCopy(raw: string): string {
  return stripSpokenCommentMarkers(raw).trim();
}

/** Copy text using the Clipboard API with an offscreen textarea fallback. */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to legacy textarea copy when Clipboard API is blocked.
    }
  }
  if (typeof document === "undefined" || !document.body) return false;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  textarea.style.pointerEvents = "none";
  document.body.appendChild(textarea);
  textarea.focus({ preventScroll: true });
  textarea.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  } finally {
    document.body.removeChild(textarea);
  }
  return ok;
}
