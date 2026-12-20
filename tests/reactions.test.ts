import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  REACTION_DONE,
  REACTION_FAILED,
  REACTION_RECEIVED,
  REACTION_WORKING,
  ReactionTracker,
} from "../src/feishu/reactions.js";

describe("ReactionTracker", () => {
  it("serializes Get -> OnIt -> remove OnIt -> DONE per messageId", async () => {
    const ops: string[] = [];
    const tracker = new ReactionTracker({
      async addReaction(messageId, emoji) {
        if (emoji === REACTION_WORKING) await delay(15);
        ops.push(`add:${messageId}:${emoji}`);
        return `rid_${emoji}`;
      },
      async removeReaction(messageId, reactionId) {
        ops.push(`rm:${messageId}:${reactionId}`);
      },
    });

    const msgId = "om_msg100";
    await tracker.received(msgId);
    const workingPromise = tracker.working(msgId);
    // Let working() start its in-flight addReaction before finished() is called.
    await delay(5);
    await tracker.finished(msgId, "completed");
    await workingPromise;
    // Late call after terminal state is ignored.
    await tracker.working(msgId);

    assert.deepEqual(ops, [
      `add:${msgId}:${REACTION_RECEIVED}`,
      `add:${msgId}:${REACTION_WORKING}`,
      `rm:${msgId}:rid_${REACTION_WORKING}`,
      `add:${msgId}:${REACTION_DONE}`,
    ]);
  });

  it("skips queued working/received reactions when finished() arrives first", async () => {
    const ops: string[] = [];
    let releaseReceived!: () => void;
    const receivedGate = new Promise<void>(resolve => {
      releaseReceived = resolve;
    });
    const tracker = new ReactionTracker({
      async addReaction(messageId, emoji) {
        ops.push(`add:${messageId}:${emoji}`);
        if (emoji === REACTION_RECEIVED) await receivedGate;
        return `rid_${emoji}`;
      },
      async removeReaction(messageId, reactionId) {
        ops.push(`rm:${messageId}:${reactionId}`);
      },
    });

    const msgId = "om_msg101";
    const r = tracker.received(msgId);
    const w = tracker.working(msgId);
    // Let received() enter addReaction while working() is still queued behind it.
    await delay(5);
    const f = tracker.finished(msgId, "completed");
    releaseReceived();
    await Promise.all([r, w, f]);
    await tracker.waitForIdle();

    assert.deepEqual(ops, [
      `add:${msgId}:${REACTION_RECEIVED}`,
      `add:${msgId}:${REACTION_DONE}`,
    ]);
  });

  it("adds CrossMark on failure and remains resilient to gateway errors", async () => {
    const ops: string[] = [];
    const logs: string[] = [];
    const tracker = new ReactionTracker(
      {
        async addReaction(_msgId, emoji) {
          ops.push(`add:${emoji}`);
          if (emoji === REACTION_RECEIVED) throw new Error("network");
          return `rid_${emoji}`;
        },
        async removeReaction(_msgId, reactionId) {
          ops.push(`rm:${reactionId}`);
        },
      },
      msg => logs.push(msg),
    );

    const msgId = "om_msg200";
    await tracker.received(msgId);
    await tracker.working(msgId);
    await tracker.finished(msgId, "failed");

    assert.deepEqual(ops, [
      `add:${REACTION_RECEIVED}`,
      `add:${REACTION_WORKING}`,
      `rm:rid_${REACTION_WORKING}`,
      `add:${REACTION_FAILED}`,
    ]);
    assert.equal(logs.length, 1);
  });
});
