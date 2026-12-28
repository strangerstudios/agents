import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  defaultBranding,
  resolveDefaultScheme,
  resolveDefaultTheme,
  sanitizeCustomSchemes,
  type Branding,
} from "./branding";

let cachedBranding: Branding | null = null;

export function getBranding(): Branding {
  if (cachedBranding) return cachedBranding;

  try {
    const path = join(process.cwd(), "config", "branding.json");
    if (!existsSync(path)) {
      cachedBranding = defaultBranding;
      return cachedBranding;
    }

    const parsed = JSON.parse(readFileSync(path, "utf-8")) as Partial<Branding>;
    const customSchemes = sanitizeCustomSchemes(parsed.customSchemes);
    const merged: Branding = {
      ...defaultBranding,
      ...parsed,
      ...(customSchemes.length > 0 ? { customSchemes } : { customSchemes: undefined }),
    };
    merged.defaultTheme = resolveDefaultTheme(merged);
    merged.defaultScheme = resolveDefaultScheme(merged);
    cachedBranding = merged;
    return cachedBranding;
  } catch {
    cachedBranding = defaultBranding;
    return cachedBranding;
  }
}
