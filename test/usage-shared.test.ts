// Formatters and the in-app usage table shared by the admin and member usage views, plus the shared temperature rule.
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

register("./fixtures/tsx-loader.mjs", import.meta.url);
const u = await import("../components/usage-shared" + ".tsx");
const { shouldSendTemperature } = await import("../lib/models" + ".ts");

test("usage formatters cover their edge cases", () => {
  assert.deepEqual([NaN, 0, 999, 1500, 2_500_000, 3e9].map(u.compactTokens), ["0", "0", "999", "1.5k", "2.5M", "3.00B"]);
  assert.deepEqual([null, 59, 60, 85, 86].map((p) => u.meterColor(p)), ["#10b981", "#10b981", "#f59e0b", "#f59e0b", "#ef4444"]);
  assert.equal(u.formatReset(null).text, "resets —");
  assert.equal(u.formatReset(new Date(Date.now() - 1000).toISOString()).text, "resets soon");
  assert.equal(u.formatReset(new Date(Date.now() + 90_030_000).toISOString()).text, "resets in 1d 1h");
  assert.equal(u.relativeAge(new Date(Date.now() - 125 * 60_000).toISOString()), "2h ago");
  assert.equal(u.shortDayLabel("not-a-day", false), "-day");
});

test("AppUsageTable shows totals, per-model rows, and an empty state", () => {
  const row = { model: "acme-1", calls: 2, inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 40 };
  const html = (rows: unknown[]) => renderToStaticMarkup(createElement(u.AppUsageTable, { totals: { ...row, model: "all" }, rows }));
  assert.equal(html([row]).match(/>100</g)?.length, 2);
  assert.match(html([row]), /acme-1/);
  assert.match(html([]), /No in-app model usage recorded/);
});

test("shouldSendTemperature skips Anthropic and Moonshot fixed-sampling models", () => {
  assert.equal(shouldSendTemperature("any", "anthropic"), false);
  assert.equal(shouldSendTemperature("moonshotai/Kimi-K3", "openrouter"), false);
  assert.equal(shouldSendTemperature("moonshotai/kimi-k2.7-code", "openrouter"), false);
  assert.equal(shouldSendTemperature("moonshotai/kimi-k30", "openrouter"), true);
});
