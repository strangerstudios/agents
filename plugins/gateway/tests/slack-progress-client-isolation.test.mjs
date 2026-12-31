import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { webApi } from "@slack/bolt";
import { PROGRESS_CLIENT_OPTIONS } from "../src/platforms/slack/progress-updater.js";

// A fake Slack API: chat.update is always rate limited, everything else is ok.
function fakeSlack() {
  const hits = { "chat.update": 0, "chat.postMessage": 0 };
  const server = http.createServer((req, res) => {
    const method = req.url.replace(/^\/api\//, "").split("?")[0];
    hits[method] = (hits[method] || 0) + 1;
    req.resume();
    req.on("end", () => {
      if (method === "chat.update") {
        res.writeHead(429, { "Retry-After": "10", "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "ratelimited" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, ts: "1.000001" }));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    resolve({ server, hits, url: `http://127.0.0.1:${server.address().port}/api/` });
  }));
}

const quietLogger = { debug() {}, info() {}, warn() {}, error() {}, setLevel() {}, getLevel() {}, setName() {} };

test("a rate-limited progress client does not delay replies on the main client", async () => {
  const { server, hits, url } = await fakeSlack();
  try {
    const main = new webApi.WebClient("xoxb-test", { slackApiUrl: url, logger: quietLogger });
    const progress = new webApi.WebClient("xoxb-test", {
      slackApiUrl: url,
      logger: quietLogger,
      ...PROGRESS_CLIENT_OPTIONS,
    });

    // A burst of progress edits, all rate limited.
    const edits = Array.from({ length: 20 }, () =>
      progress.chat.update({ channel: "C_TEST_001", ts: "1.000001", text: "working" }).then(() => "ok", () => "rejected"));
    let deadline;
    const results = await Promise.race([
      Promise.all(edits),
      new Promise((resolve) => { deadline = setTimeout(resolve, 5000, ["still waiting for the retry-after"]); }),
    ]);
    clearTimeout(deadline);
    assert.ok(results.every((r) => r === "rejected"), "rate-limited edits fail fast instead of retrying");

    const started = Date.now();
    const reply = await main.chat.postMessage({ channel: "C_TEST_001", text: "the answer" });
    assert.equal(reply.ok, true);
    assert.ok(Date.now() - started < 2000, "the reply is not held behind the 10 s retry-after");
    assert.equal(hits["chat.update"], 20, "no retries of the rejected edits");
  } finally {
    server.close();
  }
});
