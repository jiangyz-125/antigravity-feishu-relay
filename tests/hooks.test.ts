import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { startControlServer, type ControlServerHandle } from "../src/control.js";
import { hashLastUserInput } from "../src/hooks/common.js";
import { runAskQuestionHook } from "../src/hooks/ask-question.js";
import { runPreInvocationHook } from "../src/hooks/pre-invocation.js";
import { runStopHook } from "../src/hooks/stop.js";
import { StateStore } from "../src/state.js";

function runHookProcess(scriptPath: string, stdinData: string, configDir: string): Promise<{ stdout: string; code: number }> {
  return new Promise((resolvePromise, reject) => {
    const child = execFile(
      process.execPath,
      [scriptPath],
      { env: { ...process.env, AGY_LARK_RELAY_CONFIG_DIR: configDir }, timeout: 5000 },
      (error, stdout) => {
        if (error && typeof error.code === "number") {
          resolvePromise({ stdout, code: error.code });
        } else if (error) {
          reject(error);
        } else {
          resolvePromise({ stdout, code: 0 });
        }
      },
    );
    child.stdin?.end(stdinData);
  });
}

describe("hooks and localhost control server", () => {
  let dir = "";
  let server: ControlServerHandle;
  const receivedPreInvocations: unknown[] = [];
  const receivedStops: unknown[] = [];
  const receivedQuestions: unknown[] = [];

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "agy-lark-relay-hooks-"));
    server = await startControlServer(join(dir, "runtime.json"), "2.0.0", {
      getStatus: () => ({ ok: true }),
      handover: async () => ({ active: true }),
      handback: async () => ({ active: false }),
      summonDirectory: async () => ({ directoryCardMessageId: "om_dir1" }),
      reset: async () => ({ active: true, clearedMappings: 3, createdCards: 2, patchedCards: 0, pinnedCount: 2, totalCount: 4, directoryAction: "created", conversations: [] }),
      reload: async () => ({ ok: true }),
      onPreInvocationHook: async payload => {
        receivedPreInvocations.push(payload);
        return { updated: true };
      },
      onStopHook: async payload => {
        receivedStops.push(payload);
        return { pushed: true };
      },
      onAskQuestionHook: async payload => {
        receivedQuestions.push(payload);
        return { pushed: true };
      },
    });
  });

  after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("rejects unauthorized requests on localhost control server", async () => {
    const res = await fetch(`http://127.0.0.1:${server.port}/status`, {
      headers: { Authorization: "Bearer wrong-token" },
    });
    assert.equal(res.status, 401);
  });

  it("handles POST /control/reset with valid bearer token", async () => {
    const res = await fetch(`http://127.0.0.1:${server.port}/control/reset`, {
      method: "POST",
      headers: { Authorization: `Bearer ${server.token}` },
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { active: boolean; clearedMappings: number; directoryAction: string };
    assert.equal(body.active, true);
    assert.equal(body.clearedMappings, 3);
    assert.equal(body.directoryAction, "created");
  });

  it("exits silently when inactive, dedupes running PreInvocation, and forwards active hooks", async () => {
    const store = new StateStore(join(dir, "state.json"));
    await store.upsertMapping({
      conversationId: "conv-mapped",
      threadRootId: "om_root1",
      chatId: "oc_chat1",
      title: "Mapped",
      status: "idle",
      hasLiveCard: true,
    });

    // Inactive -> zero HTTP calls across all 3 hooks.
    await runPreInvocationHook(JSON.stringify({ conversationId: "conv-mapped" }), dir);
    await runStopHook(JSON.stringify({ conversationId: "conv-mapped", fullyIdle: true }), dir);
    await runAskQuestionHook(
      JSON.stringify({ conversationId: "conv-mapped", toolInput: { questions: [{ question: "Q?", options: ["A"] }] } }),
      dir,
    );
    assert.equal(receivedPreInvocations.length, 0);
    assert.equal(receivedStops.length, 0);
    assert.equal(receivedQuestions.length, 0);

    // Active -> PreInvocation forwards when status is idle or unmapped, skips when already running.
    await store.setActive(true);
    await runPreInvocationHook(JSON.stringify({ conversationId: "conv-mapped" }), dir);
    assert.equal(receivedPreInvocations.length, 1);

    await store.updateConversationMeta("conv-mapped", {
      status: "running",
      lastSeenUserHash: hashLastUserInput("turn 1 prompt"),
    });
    // Running + no lastUserInput -> skipped.
    await runPreInvocationHook(JSON.stringify({ conversationId: "conv-mapped" }), dir);
    assert.equal(receivedPreInvocations.length, 1);

    // Running + same lastUserInput (multi-tool loop inside same turn) -> skipped.
    await runPreInvocationHook(
      JSON.stringify({ conversationId: "conv-mapped", lastUserInput: "turn 1 prompt" }),
      dir,
    );
    assert.equal(receivedPreInvocations.length, 1);

    // Running + NEW lastUserInput (rapid desktop follow-up / consecutive turn) -> forwarded with modelName!
    await runPreInvocationHook(
      JSON.stringify({
        conversationId: "conv-mapped",
        lastUserInput: "turn 2 prompt",
        modelName: "gemini-4-neon-xhigh",
      }),
      dir,
    );
    assert.equal(receivedPreInvocations.length, 2);
    assert.equal(
      (receivedPreInvocations[1] as { modelName?: string }).modelName,
      "gemini-4-neon-xhigh",
    );

    // Active -> Stop forwards even unmapped conversations so pinned ones auto-open on reply, including modelName.
    await runStopHook(
      JSON.stringify({
        conversationId: "conv-other",
        fullyIdle: true,
        modelName: "claude-opus-5-5-high",
      }),
      dir,
    );
    await runStopHook(JSON.stringify({ conversationId: "conv-mapped", fullyIdle: true }), dir);
    await runAskQuestionHook(
      JSON.stringify({
        conversationId: "conv-mapped",
        toolInput: { questions: [{ question: "Proceed?", options: ["Yes", "No"] }] },
      }),
      dir,
    );
    assert.equal(receivedStops.length, 2);
    assert.equal(
      (receivedStops[0] as { modelName?: string }).modelName,
      "claude-opus-5-5-high",
    );
    assert.equal(receivedQuestions.length, 1);
  });

  it("compiled hook entrypoints always emit {} to stdout and exit 0", async () => {
    const preScript = resolve("dist/hooks/pre-invocation.js");
    const stopScript = resolve("dist/hooks/stop.js");
    const askScript = resolve("dist/hooks/ask-question.js");

    const r0 = await runHookProcess(preScript, JSON.stringify({ conversationId: "unmapped" }), dir);
    assert.equal(r0.code, 0);
    assert.equal(r0.stdout.trim(), "{}");

    const r1 = await runHookProcess(stopScript, JSON.stringify({ conversationId: "unmapped" }), dir);
    assert.equal(r1.code, 0);
    assert.equal(r1.stdout.trim(), "{}");

    const r2 = await runHookProcess(askScript, "invalid json", dir);
    assert.equal(r2.code, 0);
    assert.equal(r2.stdout.trim(), "{}");
  });

  it("v2.6 returns HTTP 202 Accepted immediately (< 50ms) for slow async hooks while ?sync=1 awaits completion", async () => {
    const asyncDir = await mkdtemp(join(tmpdir(), "agy-lark-relay-async-hooks-"));
    const loggedErrors: string[] = [];
    let stopFinished = false;
    let preFinished = false;
    let askFinished = false;

    const slowServer = await startControlServer(join(asyncDir, "runtime.json"), "2.6.0", {
      getStatus: () => ({ ok: true }),
      handover: async () => ({ active: true }),
      handback: async () => ({ active: false }),
      reload: async () => ({ ok: true }),
      log: msg => loggedErrors.push(msg),
      onPreInvocationHook: async () => {
        await new Promise(resolve => setTimeout(resolve, 250));
        preFinished = true;
        return { updated: true };
      },
      onStopHook: async payload => {
        if (payload.conversationId === "conv-fail") {
          await new Promise(resolve => setTimeout(resolve, 20));
          throw new Error("simulated async failure");
        }
        await new Promise(resolve => setTimeout(resolve, 250));
        stopFinished = true;
        return { pushed: true };
      },
      onAskQuestionHook: async () => {
        await new Promise(resolve => setTimeout(resolve, 250));
        askFinished = true;
        return { pushed: true };
      },
    });

    try {
      const headers = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${slowServer.token}`,
      };

      const t0 = performance.now();
      const [resPre, resStop, resAsk] = await Promise.all([
        fetch(`http://127.0.0.1:${slowServer.port}/hook/pre-invocation`, {
          method: "POST",
          headers,
          body: JSON.stringify({ conversationId: "conv-slow" }),
        }),
        fetch(`http://127.0.0.1:${slowServer.port}/hook/stop`, {
          method: "POST",
          headers,
          body: JSON.stringify({ conversationId: "conv-slow" }),
        }),
        fetch(`http://127.0.0.1:${slowServer.port}/hook/ask-question`, {
          method: "POST",
          headers,
          body: JSON.stringify({ conversationId: "conv-slow", questions: [{ question: "Q?", options: ["A"] }] }),
        }),
      ]);
      const elapsedMs = performance.now() - t0;

      assert.equal(resPre.status, 202);
      assert.equal(resStop.status, 202);
      assert.equal(resAsk.status, 202);
      assert.deepEqual(await resPre.json(), { accepted: true });
      assert.deepEqual(await resStop.json(), { accepted: true });
      assert.deepEqual(await resAsk.json(), { accepted: true });
      assert.ok(elapsedMs < 100, `expected immediate 202 response, took ${elapsedMs.toFixed(1)}ms`);
      assert.equal(stopFinished, false);

      // Failed async hook still returns 202 and logs error cleanly without unhandled rejection.
      const resFail = await fetch(`http://127.0.0.1:${slowServer.port}/hook/stop`, {
        method: "POST",
        headers,
        body: JSON.stringify({ conversationId: "conv-fail" }),
      });
      assert.equal(resFail.status, 202);

      // Wait for async work to finish.
      await new Promise(resolve => setTimeout(resolve, 320));
      assert.equal(preFinished, true);
      assert.equal(stopFinished, true);
      assert.equal(askFinished, true);
      assert.ok(loggedErrors.some(msg => msg.includes("simulated async failure")));

      // ?sync=1 awaits handler and returns HTTP 200 with payload.
      const syncRes = await fetch(`http://127.0.0.1:${slowServer.port}/hook/pre-invocation?sync=1`, {
        method: "POST",
        headers,
        body: JSON.stringify({ conversationId: "conv-sync" }),
      });
      assert.equal(syncRes.status, 200);
      assert.deepEqual(await syncRes.json(), { updated: true });
    } finally {
      await slowServer.close();
      await rm(asyncDir, { recursive: true, force: true });
    }
  });
});
