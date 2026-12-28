import { test } from "node:test";
import assert from "node:assert/strict";

import {
  SALUTE,
  createThreadGuardState,
  decideResponse,
  isSaluteOnly,
  markClosed,
  recordInbound,
} from "../src/platforms/walkie/loop-guard.js";

import { WalkieChannelClient } from "../src/platforms/walkie/channel-client.js";

test("salute-only message is a hard close", () => {
  const state = createThreadGuardState();
  const d = decideResponse(state, { incomingText: SALUTE });
  assert.equal(d.action, "ignore");
  assert.equal(d.reason, "received_salute");
});

test("salute with short trailing text still counts as salute-only", () => {
  assert.equal(isSaluteOnly(`ok ${SALUTE}`), true);
  assert.equal(isSaluteOnly(`${SALUTE} thanks`), true);
});

test("substantive message ending in a salute gets a brief reply + close, not a drop", () => {
  const state = createThreadGuardState();
  const text = `Botley — I have no memory of that incident. If you can point me to where you saw it, I can investigate. ${SALUTE}`;
  const d = decideResponse(state, { incomingText: text });
  assert.equal(d.action, "respond_brief");
  assert.equal(d.reason, "salute_with_content");
  assert.equal(d.closeAfter, true);
});

test("closed thread still ignores everything", () => {
  const state = createThreadGuardState();
  markClosed(state);
  recordInbound(state, { fromId: "peer", text: "hello", ts: Date.now() });
  const d = decideResponse(state, { incomingText: "hello again" });
  assert.equal(d.action, "ignore");
  assert.equal(d.reason, "thread_already_closed");
});

// Echo dedup is pure state on the client — exercise the prototype methods
// against a minimal receiver instead of booting a full deployment.
function bareClient() {
  return {
    walkieId: "botley",
    pendingSelfEchoes: [],
    noteSelfSend: WalkieChannelClient.prototype.noteSelfSend,
    consumeSelfSendEcho: WalkieChannelClient.prototype.consumeSelfSendEcho,
  };
}

test("external-vessel send is not mistaken for an echo", () => {
  const c = bareClient();
  c.noteSelfSend("gateway reply text");
  assert.equal(c.consumeSelfSendEcho("a CLI-sent message the gateway never sent"), false);
  assert.equal(c.pendingSelfEchoes.length, 1);
});
