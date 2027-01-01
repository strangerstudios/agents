// Unit tests for Live Voice `show_in_workspace` tool exposure (lib/voice-realtime.ts)
// and browser-side LiveToolDispatcher execution (lib/voice-live-tools.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import type * as VoiceRealtimeModule from "../lib/voice-realtime";
import type * as VoiceLiveToolsModule from "../lib/voice-live-tools";
import type * as VoiceGptLiveModule from "../lib/voice-gpt-live";
import type { WorkspaceUiActionEvent } from "../lib/workspace-ui-events";

register("./fixtures/tsx-loader.mjs", import.meta.url);

const rt: typeof VoiceRealtimeModule = await import("../lib/voice-realtime" + ".ts");
const tools: typeof VoiceLiveToolsModule = await import("../lib/voice-live-tools" + ".ts");
const gptLive: typeof VoiceGptLiveModule = await import("../lib/voice-gpt-live" + ".ts");

test("voice-realtime: exposes show_in_workspace tool and instructions ONLY when hasWorkspaceFiles is true", () => {
  const withoutWs = rt.buildLiveSessionTools({ hasOrchestratorTools: false, hasWorkspaceFiles: false });
  assert.deepEqual(
    withoutWs.map((t) => t.name),
    ["send_to_brain", "stop_work", "adjust_voice_settings", "read_message_aloud"],
  );
  assert.equal(rt.buildLiveSessionInstructions({ agentName: "Flint", hasWorkspaceFiles: false }).includes("show_in_workspace"), false);

  const withWs = rt.buildLiveSessionTools({ hasOrchestratorTools: true, hasWorkspaceFiles: true });
  assert.deepEqual(
    withWs.map((t) => t.name),
    ["send_to_brain", "stop_work", "adjust_voice_settings", "read_message_aloud", "show_in_workspace", "check_work_status", "list_decisions", "resolve_decision"],
  );
  const schema = withWs.find((t) => t.name === "show_in_workspace") as {
    parameters: {
      properties: {
        action: { enum: string[] };
        path: { maxLength: number };
        view: { enum: string[] };
        fullscreen: { type: string };
      };
    };
  };
  assert.deepEqual(schema.parameters.properties.action.enum, ["open_file", "show_view", "set_fullscreen"]);
  assert.equal(schema.parameters.properties.path.maxLength, 512);
  assert.deepEqual(schema.parameters.properties.view.enum, ["files", "artifacts", "changed", "decisions", "browser"]);
  assert.equal(schema.parameters.properties.fullscreen.type, "boolean");
  const instructions = rt.buildLiveSessionInstructions({ agentName: "Flint", hasWorkspaceFiles: true });
  assert.match(instructions, /show_in_workspace/);
  assert.match(instructions, /'browser'/);
  assert.match(instructions, /set_fullscreen/);
  assert.match(instructions, /full screen/i);
});

test("LiveToolDispatcher show_in_workspace: enforces pinned-thread guard, hasWorkspaceFiles gate, browser threadId, spoken 404, and direct callback", async () => {
  let pinnedActive = true;
  let hasWs = true;
  const applied: WorkspaceUiActionEvent[] = [];
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];

  const dispatcher = new tools.LiveToolDispatcher({
    getThreadId: () => "thread_pinned_1",
    isPinnedThreadActive: () => pinnedActive,
    hasWorkspaceFiles: () => hasWs,
    onSubmitMessage: () => {},
    onWorkspaceUiAction: (ev) => applied.push(ev),
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      calls.push({ url, body });
      if (body.path === "missing.md") {
        return Response.json({ error: "File not found in workspace." }, { status: 404 });
      }
      if (body.path === ".env") {
        return Response.json({ error: "Sensitive or hidden paths cannot be opened." }, { status: 403 });
      }
      return Response.json({
        ok: true,
        id: "srv-ev-42",
        threadId: "thread_pinned_1",
        action: body.action,
        ...(body.path ? { path: "src/index.ts" } : {}),
        ...(body.view ? { view: body.view } : {}),
        ...(typeof body.fullscreen === "boolean" ? { fullscreen: body.fullscreen } : {}),
        delivered: 1,
      });
    }) as typeof fetch,
  });

  // 1. Paused away refuses execution without calling server
  pinnedActive = false;
  const pausedRes = await dispatcher.dispatchToolCall(
    "call_paused",
    "show_in_workspace",
    JSON.stringify({ action: "open_file", path: "src/index.ts" }),
  );
  assert.equal(pausedRes.ok, false);
  assert.equal(pausedRes.error, "paused_away");
  assert.equal(calls.length, 0);
  pinnedActive = true;

  // 2. hasWorkspaceFiles=false refuses without calling server
  hasWs = false;
  const noWsRes = await dispatcher.dispatchToolCall(
    "call_nows",
    "show_in_workspace",
    JSON.stringify({ action: "show_view", view: "changed" }),
  );
  assert.equal(noWsRes.ok, false);
  assert.equal(noWsRes.error, "workspace_ui_unavailable");
  assert.equal(calls.length, 0);
  hasWs = true;

  // 3. Valid open_file uses browser threadId (ignoring attacker threadId in args), invokes direct callback with server event id
  const okRes = await dispatcher.dispatchToolCall(
    "call_open_1",
    "show_in_workspace",
    JSON.stringify({ action: "open_file", path: "./src/index.ts", threadId: "attacker_thread" }),
  );
  assert.equal(okRes.ok, true);
  assert.equal(okRes.id, "srv-ev-42");
  assert.equal(okRes.path, "src/index.ts");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/api/threads/thread_pinned_1/ui-action");
  assert.deepEqual(calls[0].body, { action: "open_file", path: "./src/index.ts", source: "voice" });
  assert.equal(applied.length, 1);
  assert.equal(applied[0].id, "srv-ev-42");
  assert.equal(applied[0].path, "src/index.ts");
  assert.equal(applied[0].source, "voice");

  // 4. Duplicate call_id does not re-fire
  const dupRes = await dispatcher.dispatchToolCall(
    "call_open_1",
    "show_in_workspace",
    JSON.stringify({ action: "open_file", path: "src/index.ts" }),
  );
  assert.equal(dupRes.deduplicated, true);
  assert.equal(calls.length, 1);
  assert.equal(applied.length, 1);

  // 5. 404 returns concise spoken-friendly message and does NOT invoke onWorkspaceUiAction
  const notFoundRes = await dispatcher.dispatchToolCall(
    "call_404",
    "show_in_workspace",
    JSON.stringify({ action: "open_file", path: "missing.md" }),
  );
  assert.equal(notFoundRes.ok, false);
  assert.equal(notFoundRes.status, 404);
  assert.equal(notFoundRes.message, "I couldn't find that file in the workspace.");
  assert.equal(applied.length, 1);

  // 6. 403 returns concise spoken-friendly refusal
  const forbiddenRes = await dispatcher.dispatchToolCall(
    "call_403",
    "show_in_workspace",
    JSON.stringify({ action: "open_file", path: ".env" }),
  );
  assert.equal(forbiddenRes.ok, false);
  assert.equal(forbiddenRes.status, 403);
  assert.equal(forbiddenRes.message, "I can't open that path in the workspace.");
  assert.equal(applied.length, 1);

  // 7. show_view works for changed and browser, and invokes callback
  const viewRes = await dispatcher.dispatchToolCall(
    "call_view_1",
    "show_in_workspace",
    JSON.stringify({ action: "show_view", view: "changed" }),
  );
  assert.equal(viewRes.ok, true);
  assert.equal(viewRes.view, "changed");
  assert.equal(applied.length, 2);
  assert.equal(applied[1].action, "show_view");
  assert.equal(applied[1].view, "changed");

  const browserViewRes = await dispatcher.dispatchToolCall(
    "call_view_browser",
    "show_in_workspace",
    JSON.stringify({ action: "show_view", view: "browser" }),
  );
  assert.equal(browserViewRes.ok, true);
  assert.equal(browserViewRes.view, "browser");
  assert.equal(applied.length, 3);
  assert.equal(applied[2].action, "show_view");
  assert.equal(applied[2].view, "browser");

  // 8. UI-only views (terminal, voice-debug) are rejected client-side without hitting server
  const callsBeforeRejected = calls.length;
  for (const disallowed of ["terminal", "voice-debug"]) {
    const badViewRes = await dispatcher.dispatchToolCall(
      `call_bad_${disallowed}`,
      "show_in_workspace",
      JSON.stringify({ action: "show_view", view: disallowed }),
    );
    assert.equal(badViewRes.ok, false);
    assert.equal(badViewRes.error, "invalid_view");
  }
  assert.equal(calls.length, callsBeforeRejected, "disallowed views must not hit server");

  // 9. open_file + fullscreen: true forwards fullscreen and emits it to onWorkspaceUiAction
  const openFsRes = await dispatcher.dispatchToolCall(
    "call_open_fs",
    "show_in_workspace",
    JSON.stringify({ action: "open_file", path: "src/index.ts", fullscreen: true }),
  );
  assert.equal(openFsRes.ok, true);
  assert.equal(openFsRes.action, "open_file");
  assert.equal(openFsRes.fullscreen, true);
  assert.deepEqual(calls[calls.length - 1].body, {
    action: "open_file",
    path: "src/index.ts",
    fullscreen: true,
    source: "voice",
  });
  assert.equal(applied[applied.length - 1].fullscreen, true);

  // 10. set_fullscreen enter (with and without view) and exit
  const fsEnterRes = await dispatcher.dispatchToolCall(
    "call_fs_enter",
    "show_in_workspace",
    JSON.stringify({ action: "set_fullscreen", fullscreen: true, view: "artifacts" }),
  );
  assert.equal(fsEnterRes.ok, true);
  assert.equal(fsEnterRes.action, "set_fullscreen");
  assert.equal(fsEnterRes.view, "artifacts");
  assert.equal(fsEnterRes.fullscreen, true);
  assert.deepEqual(calls[calls.length - 1].body, {
    action: "set_fullscreen",
    fullscreen: true,
    view: "artifacts",
    source: "voice",
  });
  assert.equal(applied[applied.length - 1].action, "set_fullscreen");
  assert.equal(applied[applied.length - 1].view, "artifacts");
  assert.equal(applied[applied.length - 1].fullscreen, true);

  const fsExitRes = await dispatcher.dispatchToolCall(
    "call_fs_exit",
    "show_in_workspace",
    JSON.stringify({ action: "set_fullscreen", fullscreen: false }),
  );
  assert.equal(fsExitRes.ok, true);
  assert.equal(fsExitRes.action, "set_fullscreen");
  assert.equal(fsExitRes.fullscreen, false);
  assert.equal(applied[applied.length - 1].action, "set_fullscreen");
  assert.equal(applied[applied.length - 1].fullscreen, false);

  // 11. Invalid fullscreen values rejected client-side without hitting server
  const callsBeforeBadFs = calls.length;
  for (const [id, badArgs] of [
    ["call_fs_missing", { action: "set_fullscreen" }],
    ["call_fs_str", { action: "set_fullscreen", fullscreen: "yes" }],
    ["call_fs_bad_view", { action: "set_fullscreen", fullscreen: true, view: "terminal" }],
    ["call_open_bad_fs", { action: "open_file", path: "src/index.ts", fullscreen: "true" }],
  ] as const) {
    const res = await dispatcher.dispatchToolCall(id, "show_in_workspace", JSON.stringify(badArgs));
    assert.equal(res.ok, false);
  }
  assert.equal(calls.length, callsBeforeBadFs, "invalid fullscreen args must not hit server");
});

test("voice-gpt-live: matchVoiceFullscreenCommand matches enter/exit full screen phrases and passes file/mixed requests to brain", () => {
  // Enter full screen (artifact, generic, specific panel views)
  assert.deepEqual(gptLive.matchVoiceFullscreenCommand("Can you make that artifact full screen?"), {
    matched: true,
    fullscreen: true,
    view: "artifacts",
  });
  assert.deepEqual(gptLive.matchVoiceFullscreenCommand("make that full screen"), {
    matched: true,
    fullscreen: true,
  });
  assert.deepEqual(gptLive.matchVoiceFullscreenCommand("Go full screen please."), {
    matched: true,
    fullscreen: true,
  });
  assert.deepEqual(gptLive.matchVoiceFullscreenCommand("full screen"), {
    matched: true,
    fullscreen: true,
  });
  assert.deepEqual(gptLive.matchVoiceFullscreenCommand("Could you make the browser full screen?"), {
    matched: true,
    fullscreen: true,
    view: "browser",
  });
  assert.deepEqual(gptLive.matchVoiceFullscreenCommand("show the files panel in full screen"), {
    matched: true,
    fullscreen: true,
    view: "files",
  });
  assert.deepEqual(gptLive.matchVoiceFullscreenCommand("full screen decisions"), {
    matched: true,
    fullscreen: true,
    view: "decisions",
  });
  assert.deepEqual(gptLive.matchVoiceFullscreenCommand("make changed files full screen"), {
    matched: true,
    fullscreen: true,
    view: "changed",
  });

  // Exit full screen
  for (const phrase of [
    "exit full screen",
    "Can you exit fullscreen please?",
    "leave full screen",
    "close full screen",
    "unfullscreen",
    "back to normal view",
  ]) {
    assert.deepEqual(
      gptLive.matchVoiceFullscreenCommand(phrase),
      { matched: true, fullscreen: false },
      `expected exit fullscreen for: ${phrase}`,
    );
  }

  // Must NOT match file-specific or compound requests (those go to smart brain)
  for (const nonMatch of [
    "",
    "open artifacts/report.html full screen",
    "open README.md in full screen",
    "make that artifact full screen and update the chart",
    "why did full screen stop working?",
    "exit full screen and run tests",
    "open the browser",
  ]) {
    assert.deepEqual(
      gptLive.matchVoiceFullscreenCommand(nonMatch),
      { matched: false },
      `expected non-match for: ${nonMatch}`,
    );
  }
});
