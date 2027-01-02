/**
 * Diagnostic timeline & failure-artifact recorder for Voice UX E2E scenarios.
 *
 * Watches live DOM/orb-state transitions via MutationObserver plus console/page
 * errors, and saves a failure screenshot + structured JSON timeline when any
 * scenario fails (or when explicitly invoked for diagnostics verification).
 */

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright-core";

export type OrbTimelineEntry = {
  tMs: number;
  relMs: number;
  orbMode: string | null;
  orbVisual: string | null;
  heading: string;
  caption: string;
  wakePresent: boolean;
  wakeBusy: boolean;
  queuedBadge: string | null;
};

export type ConsoleLogEntry = {
  tMs: number;
  relMs: number;
  type: string;
  text: string;
};

export type StepMarker = {
  tMs: number;
  relMs: number;
  label: string;
  details?: Record<string, unknown>;
};

export type DiagnosticArtifactResult = {
  dir: string;
  screenshotPath: string;
  timelinePath: string;
  timeline: {
    scenario: string;
    capturedAt: string;
    error: string | null;
    transitions: OrbTimelineEntry[];
    markers: StepMarker[];
    consoleErrors: ConsoleLogEntry[];
    pageErrors: string[];
    failedRequests: Array<{ url: string; status: number }>;
  };
};

const DOM_OBSERVER_SCRIPT = `(() => {
  if (window.__voiceE2eDiag) return;
  const startedAt = Date.now();
  const entries = [];
  let lastSig = "";

  function snapshot() {
    const region = document.querySelector('[role="region"][aria-label="Voice chat"]');
    const orb = region ? region.querySelector('[data-orb-mode]') : document.querySelector('[data-orb-mode]');
    const visual = orb ? orb.querySelector('[data-orb-visual]') : null;
    const headingEl = region ? region.querySelector('span.truncate.text-xs.font-semibold') : null;
    const captionEl = region ? region.querySelector('p.mt-0\\\\.5') : null;
    const wakeBtn = region ? region.querySelector('button[aria-label^="Wake "]') : null;
    const queuedEl = region ? region.querySelector('span[aria-label*="update"]') : null;

    return {
      tMs: Date.now(),
      relMs: Date.now() - startedAt,
      orbMode: orb ? orb.getAttribute('data-orb-mode') : null,
      orbVisual: visual ? visual.getAttribute('data-orb-visual') : null,
      heading: headingEl ? (headingEl.textContent || '').trim() : '',
      caption: captionEl ? (captionEl.textContent || '').trim() : '',
      wakePresent: Boolean(wakeBtn),
      wakeBusy: wakeBtn ? wakeBtn.getAttribute('data-wake-busy') === 'true' : false,
      queuedBadge: queuedEl ? (queuedEl.textContent || '').trim() : null,
    };
  }

  function record() {
    const snap = snapshot();
    const sig = JSON.stringify([
      snap.orbMode,
      snap.orbVisual,
      snap.heading,
      snap.wakePresent,
      snap.wakeBusy,
      snap.queuedBadge,
    ]);
    if (sig !== lastSig) {
      lastSig = sig;
      entries.push(snap);
    }
  }

  const observer = new MutationObserver(() => record());
  const attach = () => {
    if (!document.body) return;
    record();
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['data-orb-mode', 'data-orb-visual', 'data-wake-busy', 'aria-label'],
    });
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', attach, { once: true });
  } else {
    attach();
  }

  window.__voiceE2eDiag = {
    record,
    snapshot,
    getEntries: () => entries.slice(),
  };
})();`;

function slugify(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 64) || "scenario";
}

export class VoiceDiagnosticTracer {
  private readonly page: Page;
  private readonly scenario: string;
  private readonly startedAt = Date.now();
  private readonly consoleErrors: ConsoleLogEntry[] = [];
  private readonly pageErrors: string[] = [];
  private readonly failedRequests: Array<{ url: string; status: number }> = [];
  private readonly markers: StepMarker[] = [];

  constructor(page: Page, scenario: string) {
    this.page = page;
    this.scenario = scenario;

    page.on("console", (msg) => {
      if (msg.type() === "error") {
        const text = msg.text();
        // Ignore expected offline 501 stub noise from streaming STT fallback.
        if (text.includes("status of 501")) return;
        this.consoleErrors.push({
          tMs: Date.now(),
          relMs: Date.now() - this.startedAt,
          type: msg.type(),
          text,
        });
      }
    });

    page.on("pageerror", (err) => {
      this.pageErrors.push(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
    });

    page.on("response", (res) => {
      const status = res.status();
      if (status >= 400 && status !== 501) {
        this.failedRequests.push({ url: res.url(), status });
      }
    });
  }

  /** Must be called on the browser context before navigating so DOM transitions are captured from frame 0. */
  static get initScript(): string {
    return DOM_OBSERVER_SCRIPT;
  }

  mark(label: string, details?: Record<string, unknown>): void {
    this.markers.push({
      tMs: Date.now(),
      relMs: Date.now() - this.startedAt,
      label,
      ...(details ? { details } : {}),
    });
  }

  async getTransitions(): Promise<OrbTimelineEntry[]> {
    return await this.page.evaluate(() => {
      const api = (window as unknown as {
        __voiceE2eDiag?: { record: () => void; getEntries: () => OrbTimelineEntry[] };
      }).__voiceE2eDiag;
      if (!api) return [];
      api.record();
      return api.getEntries();
    });
  }

  getPageErrors(): string[] {
    return [...this.pageErrors];
  }

  getConsoleErrors(): ConsoleLogEntry[] {
    return [...this.consoleErrors];
  }

  /** Save failure screenshot + JSON timeline to a temp diagnostics dir (or explicit `targetDir`). */
  async captureFailureArtifacts(error?: unknown, targetDir?: string): Promise<DiagnosticArtifactResult> {
    const dir = targetDir
      ? (mkdirSync(targetDir, { recursive: true }), targetDir)
      : process.env.VOICE_E2E_DIAG_DIR
        ? (mkdirSync(process.env.VOICE_E2E_DIAG_DIR, { recursive: true }), process.env.VOICE_E2E_DIAG_DIR)
        : mkdtempSync(join(tmpdir(), "agents-voice-e2e-diag-"));

    const slug = slugify(this.scenario);
    const screenshotPath = join(dir, `${slug}-failure.png`);
    const timelinePath = join(dir, `${slug}-timeline.json`);

    let transitions: OrbTimelineEntry[] = [];
    try {
      transitions = await this.getTransitions();
    } catch {
      // Page may already be closed on catastrophic crash.
    }

    try {
      await this.page.screenshot({ path: screenshotPath, fullPage: false });
    } catch {
      writeFileSync(screenshotPath, Buffer.alloc(0));
    }

    const timeline = {
      scenario: this.scenario,
      capturedAt: new Date().toISOString(),
      error: error instanceof Error ? error.stack || error.message : error ? String(error) : null,
      transitions,
      markers: this.markers,
      consoleErrors: this.consoleErrors,
      pageErrors: this.pageErrors,
      failedRequests: this.failedRequests,
    };

    writeFileSync(timelinePath, JSON.stringify(timeline, null, 2), "utf8");
    return { dir, screenshotPath, timelinePath, timeline };
  }
}
