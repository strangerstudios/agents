export type ColorSchemeOption = {
  id: string;
  label: string;
  description: string;
  colors: string[];
};

export type CustomColorScheme = ColorSchemeOption & {
  /** CSS custom property overrides (`--fg-*`) for light mode. */
  light?: Record<string, string>;
  /** CSS custom property overrides (`--fg-*`) for dark mode. */
  dark?: Record<string, string>;
};

export type Branding = {
  appName: string;
  assistantName: string;
  assistantLabel: string;
  inputPlaceholder: string;
  welcomeHeading: string;
  welcomeSubheading: string;
  description?: string;
  /**
   * Favicon. Two value shapes:
   *   - `"emoji:🤖"` — render the character as a data-URI SVG (no asset needed).
   *     Color emoji rendering depends on the OS having a color emoji font.
   *   - `"/path/to/icon.svg"` — any URL/path served by the app (drop into public/).
   */
  favicon?: string;
  /** Home-screen label for installed apps. Defaults to appName. */
  shortName?: string;
  /**
   * Directory (URL path) holding the installed-app icons: icon-192.png, icon-512.png,
   * icon-192-maskable.png, icon-512-maskable.png, apple-touch-icon.png.
   * Instance overrides go in public/branding/ (gitignored), e.g. "/branding/icons".
   */
  iconDir?: string;
  /** Default color scheme id for visitors without a saved preference. Defaults to "mocha". */
  defaultScheme?: string;
  /** Default light/dark mode for visitors without a saved preference. Defaults to "dark". */
  defaultTheme?: "light" | "dark";
  /** Instance-defined color schemes injected alongside the built-in schemes. */
  customSchemes?: CustomColorScheme[];
};

export const BUILT_IN_COLOR_SCHEMES: readonly ColorSchemeOption[] = [
  { id: "mocha", label: "Mocha", description: "Warm cream & brown", colors: ["#F7F5F2", "#916036", "#A67548", "#F0C06E", "#1A1510"] },
  { id: "liftoff", label: "Lift Off", description: "Cool blues & indigo", colors: ["#F5F7FB", "#4066D1", "#2295ff", "#8AA8F5", "#0D1117"] },
  { id: "cashmoney", label: "Cash Money", description: "Teal, green & orange", colors: ["#F5F8FA", "#547905", "#0C3D54", "#DE6D09", "#0A1820"] },
  { id: "sendit", label: "Send It", description: "Bold blue & blaze orange", colors: ["#F9FAFC", "#0B328E", "#1B2E43", "#E55B10", "#0E1A2A"] },
  { id: "mostmac", label: "Most Mac", description: "Night swim, coral glow", colors: ["#0B141D", "#1F7A78", "#7AD6D2", "#FF8F73", "#EFF5F6"] },
  { id: "fineprint", label: "Fine Print", description: "Ink on paper, no color", colors: ["#F6F5F1", "#DEDCD6", "#5F5E5A", "#111111", "#171717"] },
];

const BUILT_IN_PAGE_BG: Record<string, { light: string; dark: string }> = {
  mocha: { light: "#F7F5F2", dark: "#1A1510" },
  liftoff: { light: "#F5F7FB", dark: "#0D1117" },
  cashmoney: { light: "#F5F8FA", dark: "#0A1820" },
  sendit: { light: "#F9FAFC", dark: "#0E1A2A" },
  mostmac: { light: "#EFF5F6", dark: "#0B141D" },
  fineprint: { light: "#F6F5F1", dark: "#171717" },
};

const SCHEME_ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const CSS_VAR_NAME_RE = /^--fg-[a-z0-9-]+$/;
const SAFE_CSS_VALUE_RE = /^[#A-Za-z0-9(),.%\s/_-]+$/;
const UNSAFE_CSS_VALUE_RE = /(url\s*\(|@import|expression\s*\(|<\/|javascript:)/i;
const SAFE_SWATCH_RE = /^(#[0-9a-fA-F]{3,8}|rgba?\([^;{}<>]+\)|hsla?\([^;{}<>]+\)|oklch\([^;{}<>]+\))$/;

export function isValidSchemeId(id: unknown): id is string {
  return typeof id === "string" && SCHEME_ID_RE.test(id);
}

function isSafeCssValue(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 160) return false;
  if (!SAFE_CSS_VALUE_RE.test(trimmed)) return false;
  if (UNSAFE_CSS_VALUE_RE.test(trimmed)) return false;
  return true;
}

function sanitizeTokenMap(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!CSS_VAR_NAME_RE.test(k)) continue;
    if (!isSafeCssValue(v)) continue;
    out[k] = v.trim();
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function sanitizeCustomSchemes(raw: unknown): CustomColorScheme[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: CustomColorScheme[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    if (!isValidSchemeId(item.id) || seen.has(item.id)) continue;
    const label = typeof item.label === "string" && item.label.trim() ? item.label.trim().slice(0, 60) : item.id;
    const description = typeof item.description === "string" ? item.description.trim().slice(0, 120) : "";
    const light = sanitizeTokenMap(item.light);
    const dark = sanitizeTokenMap(item.dark);
    if (!light && !dark) continue;
    const colors = Array.isArray(item.colors)
      ? item.colors.filter((c): c is string => typeof c === "string" && SAFE_SWATCH_RE.test(c.trim())).map((c) => c.trim()).slice(0, 5)
      : [];
    const fallbackSwatches = [
      light?.["--fg-page-bg"],
      light?.["--fg-accent"],
      dark?.["--fg-accent"],
      dark?.["--fg-page-bg"],
    ].filter((c): c is string => typeof c === "string" && SAFE_SWATCH_RE.test(c));
    seen.add(item.id);
    result.push({
      id: item.id,
      label,
      description,
      colors: colors.length > 0 ? colors : fallbackSwatches,
      ...(light ? { light } : {}),
      ...(dark ? { dark } : {}),
    });
  }
  return result;
}

export function resolveDefaultTheme(branding: Pick<Branding, "defaultTheme">): "light" | "dark" {
  return branding.defaultTheme === "light" ? "light" : "dark";
}

export function resolveDefaultScheme(branding: Pick<Branding, "defaultScheme" | "customSchemes">): string {
  const candidate = branding.defaultScheme;
  if (!isValidSchemeId(candidate)) return "mocha";
  if (BUILT_IN_COLOR_SCHEMES.some((s) => s.id === candidate)) return candidate;
  if ((branding.customSchemes ?? []).some((s) => s.id === candidate)) return candidate;
  return "mocha";
}

export function getAllColorSchemes(branding: Pick<Branding, "customSchemes">): ColorSchemeOption[] {
  const custom = (branding.customSchemes ?? []).map(({ id, label, description, colors }) => ({
    id,
    label,
    description,
    colors,
  }));
  const customIds = new Set(custom.map((s) => s.id));
  return [...custom, ...BUILT_IN_COLOR_SCHEMES.filter((s) => !customIds.has(s.id))];
}

/** Generate high-specificity CSS rules for custom schemes so they override globals.css regardless of load order. */
export function buildCustomSchemesCss(schemes: CustomColorScheme[] | undefined): string {
  if (!schemes || schemes.length === 0) return "";
  const blocks: string[] = [];
  for (const scheme of schemes) {
    if (!isValidSchemeId(scheme.id)) continue;
    for (const mode of ["light", "dark"] as const) {
      const tokens = scheme[mode];
      if (!tokens || Object.keys(tokens).length === 0) continue;
      const decls: string[] = [];
      for (const [key, val] of Object.entries(tokens)) {
        if (!CSS_VAR_NAME_RE.test(key) || !isSafeCssValue(val)) continue;
        decls.push(`  ${key}: ${val.trim()};`);
      }
      if (decls.length === 0) continue;
      decls.push(`  color-scheme: ${mode};`);
      blocks.push(`html[data-scheme="${scheme.id}"][data-theme="${mode}"] {\n${decls.join("\n")}\n}`);
    }
  }
  return blocks.join("\n");
}

export function resolveThemeColors(branding: Pick<Branding, "defaultScheme" | "customSchemes">): { light: string; dark: string } {
  const schemeId = resolveDefaultScheme(branding);
  const custom = (branding.customSchemes ?? []).find((s) => s.id === schemeId);
  const builtIn = BUILT_IN_PAGE_BG[schemeId] ?? BUILT_IN_PAGE_BG.mocha;
  return {
    light: custom?.light?.["--fg-page-bg"] ?? builtIn.light,
    dark: custom?.dark?.["--fg-page-bg"] ?? builtIn.dark,
  };
}

/** Strip raw CSS token maps from client-serialized branding while keeping picker metadata. */
export function toClientBranding(branding: Branding): Branding {
  if (!branding.customSchemes?.length) return branding;
  return {
    ...branding,
    customSchemes: branding.customSchemes.map(({ id, label, description, colors }) => ({
      id,
      label,
      description,
      colors,
    })),
  };
}

/**
 * Default branding used when config/branding.json doesn't exist.
 * Instances can override these values by creating that file.
 */
export const defaultBranding: Branding = {
  appName: "Stranger Agents",
  assistantName: "Stranger Agents",
  assistantLabel: "STRANGER AGENTS",
  inputPlaceholder: "Ask something. Enter sends, Shift+Enter for new line.",
  welcomeHeading: "Ready to chat.",
  welcomeSubheading: "Pick a model and start a conversation.",
  description: "Local-first AI chat workspace with collaborative artifacts.",
  favicon: "/favicon.svg",
  iconDir: "/icons",
  defaultScheme: "mocha",
  defaultTheme: "dark",
};
