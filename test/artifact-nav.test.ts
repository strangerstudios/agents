import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isSameOriginArtifactUrl,
  openArtifactUrl,
  shouldKeepArtifactInApp,
} from "../lib/artifact-nav.ts";

const ORIGIN = "https://agents.example.com";

test("isSameOriginArtifactUrl matches only same-origin /artifacts/<code> paths", () => {
  assert.equal(isSameOriginArtifactUrl("/artifacts/abc123", ORIGIN), true);
  assert.equal(isSameOriginArtifactUrl("/artifacts/abc123/index.html", ORIGIN), true);
  assert.equal(isSameOriginArtifactUrl("/artifacts/abc123?x=1#y", ORIGIN), true);
  assert.equal(isSameOriginArtifactUrl(`${ORIGIN}/artifacts/abc123`, ORIGIN), true);

  assert.equal(isSameOriginArtifactUrl("https://other.example.com/artifacts/abc123", ORIGIN), false);
  assert.equal(isSameOriginArtifactUrl("//evil.example.com/artifacts/abc123", ORIGIN), false);
  assert.equal(isSameOriginArtifactUrl("/artifacts/", ORIGIN), false);
  assert.equal(isSameOriginArtifactUrl("/artifacts", ORIGIN), false);
  assert.equal(isSameOriginArtifactUrl("/api/published-artifacts/abc123", ORIGIN), false);
  assert.equal(isSameOriginArtifactUrl("/#artifacts", ORIGIN), false);
  assert.equal(isSameOriginArtifactUrl("javascript:alert(1)", ORIGIN), false);
  assert.equal(isSameOriginArtifactUrl("", ORIGIN), false);
  assert.equal(isSameOriginArtifactUrl(null, ORIGIN), false);
  assert.equal(isSameOriginArtifactUrl(undefined, ORIGIN), false);
});

test("shouldKeepArtifactInApp matches only coarse-pointer standalone PWAs", () => {
  const mm = (matched: string[]) => (q: string) => ({ matches: matched.includes(q) });
  assert.equal(shouldKeepArtifactInApp(mm(["(display-mode: standalone)", "(pointer: coarse)"])), true);
  assert.equal(shouldKeepArtifactInApp(mm(["(display-mode: standalone)"])), false);
  assert.equal(shouldKeepArtifactInApp(mm(["(pointer: coarse)"])), false);
  assert.equal(shouldKeepArtifactInApp(mm([])), false);
});

test("openArtifactUrl uses location.assign when keepInApp for same-origin artifacts and window.open otherwise", () => {
  const assigned: string[] = [];
  const opened: Array<[string, string, string]> = [];
  const win = {
    location: { origin: ORIGIN, assign: (url: string) => { assigned.push(url); } },
    open: (url: string, target: string, features: string) => { opened.push([url, target, features]); return null; },
  } as unknown as Pick<Window, "location" | "open">;

  openArtifactUrl("/artifacts/abc123", { keepInApp: true, win });
  assert.deepEqual(assigned, ["/artifacts/abc123"]);
  assert.deepEqual(opened, []);

  openArtifactUrl("/artifacts/abc123", { keepInApp: false, win });
  assert.deepEqual(assigned, ["/artifacts/abc123"]);
  assert.deepEqual(opened, [["/artifacts/abc123", "_blank", "noopener,noreferrer"]]);

  openArtifactUrl("https://other.example.com/artifacts/abc123", { keepInApp: true, win });
  assert.deepEqual(opened, [
    ["/artifacts/abc123", "_blank", "noopener,noreferrer"],
    ["https://other.example.com/artifacts/abc123", "_blank", "noopener,noreferrer"],
  ]);
});
