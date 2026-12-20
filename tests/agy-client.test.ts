import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createAgyClient, isConversationRunning } from "../src/agy-client.js";

describe("AgyClient", () => {
  it("v2.6.2: isConversationRunning treats WAITING_FOR_DEPENDENTS as running and WAITING_FOR_USER/IDLE as not running", () => {
    assert.equal(isConversationRunning("RUN_STATE_RUNNING"), true);
    assert.equal(isConversationRunning("RUN_STATE_WAITING_FOR_DEPENDENTS"), true);
    assert.equal(isConversationRunning("waiting_for_dependents"), true);
    assert.equal(isConversationRunning("RUN_STATE_WAITING_FOR_USER"), false);
    assert.equal(isConversationRunning("RUN_STATE_IDLE"), false);
    assert.equal(isConversationRunning("RUN_STATE_COMPLETED"), false);
    assert.equal(isConversationRunning(""), false);
    assert.equal(isConversationRunning(undefined), false);
  });

  it("v2.6.2: countActiveChildConversations queries ListConversations with parentConversationId and counts only running non-archived children", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const client = createAgyClient({
      lsAddress: "127.0.0.1:43210",
      csrfToken: "csrf_test_token",
      fetchImpl: (async (url: string | URL, init?: RequestInit) => {
        const parsedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        calls.push({ url: String(url), body: parsedBody });
        return new Response(
          JSON.stringify({
            conversations: [
              { id: "child-run-1", state: { runState: "RUN_STATE_RUNNING" } },
              { id: "child-run-2", state: { runState: "RUN_STATE_WAITING_FOR_DEPENDENTS" } },
              { id: "child-run-1", state: { runState: "RUN_STATE_RUNNING" } }, // duplicate
              { id: "child-idle", state: { runState: "RUN_STATE_IDLE" } },
              { id: "child-wait-user", state: { runState: "RUN_STATE_WAITING_FOR_USER" } },
              { id: "child-archived", annotations: { archived: true }, state: { runState: "RUN_STATE_RUNNING" } },
              { id: "parent-conv", state: { runState: "RUN_STATE_RUNNING" } }, // self-echo guard
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch,
    });

    const count = await client.countActiveChildConversations!("parent-conv");
    assert.equal(count, 2);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "http://127.0.0.1:43210/product.v1.ConversationService/ListConversations");
    assert.deepEqual(calls[0].body, {
      pageSize: 20,
      includeArchived: false,
      parentConversationId: "parent-conv",
    });
  });
});
