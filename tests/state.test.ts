import assert from "node:assert/strict";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { loadStateSync, StateStore } from "../src/state.js";

describe("StateStore", () => {
  let dir = "";

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "agy-lark-relay-state-"));
  });

  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("persists v2 state atomically with 0600 permissions and resolves new + superseded threads", async () => {
    const statePath = join(dir, "state.json");
    const store = new StateStore(statePath);
    assert.equal(store.isActive(), false);

    await store.setActive(true);
    await store.setDirectoryCard("oc_chat1", "om_dir1");
    await store.upsertMapping({
      conversationId: "conv-1",
      threadRootId: "om_root1",
      threadId: "omt_thread1",
      chatId: "oc_chat1",
      title: "Pinned Conv 1",
      pinned: true,
      hasLiveCard: true,
      status: "idle",
    });
    await store.recordPendingMessage("conv-1", "om_user1");
    await store.markPushed("conv-1", 12, "hash12");

    // Rebinding to a newer live card keeps old root/thread resolvable.
    await store.rebindLiveCard("conv-1", "oc_chat1", "om_root2", "omt_thread2", {
      status: "running",
      hasLiveCard: true,
    });

    assert.equal((await stat(statePath)).mode & 0o777, 0o600);

    const reloaded = loadStateSync(statePath);
    assert.equal(reloaded.version, 2);
    assert.equal(reloaded.active, true);
    assert.equal(reloaded.directoryCardMessageId, "om_dir1");
    assert.equal(reloaded.mappings["conv-1"]?.lastPushedStep, 12);
    assert.equal(reloaded.mappings["conv-1"]?.threadRootId, "om_root2");
    assert.deepEqual(reloaded.mappings["conv-1"]?.previousThreadRootIds, ["om_root1"]);

    assert.equal(store.findByThread("oc_chat1", "om_root2")?.conversationId, "conv-1");
    assert.equal(store.findByThread("oc_chat1", "om_root1")?.conversationId, "conv-1");
    assert.equal(store.findByThread("oc_chat1", "om_unknown", "omt_thread1")?.conversationId, "conv-1");
    assert.equal(store.findByThread("oc_chat1", "om_unknown", "omt_thread2")?.conversationId, "conv-1");

    const consumed = await store.consumePendingMessages("conv-1");
    assert.deepEqual(consumed, ["om_user1"]);
    assert.deepEqual(await store.consumePendingMessages("conv-1"), []);
  });

  it("migrates v1 state.json cleanly to v2", async () => {
    const v1Path = join(dir, "v1-state.json");
    await writeFile(
      v1Path,
      JSON.stringify({
        version: 1,
        active: true,
        updatedAt: "2026-12-16T00:00:00.000Z",
        mappings: {
          c1: {
            conversationId: "c1",
            threadRootId: "om_old",
            chatId: "oc_old",
            title: "Old Conv",
            updatedAt: "2026-12-16T00:00:00.000Z",
          },
        },
      }),
      "utf8",
    );

    const loaded = loadStateSync(v1Path);
    assert.equal(loaded.version, 2);
    assert.equal(loaded.active, true);
    assert.equal(loaded.mappings.c1?.threadRootId, "om_old");
  });

  it("returns default inactive state when state file does not exist", () => {
    const missing = loadStateSync(join(dir, "does-not-exist.json"));
    assert.equal(missing.version, 2);
    assert.equal(missing.active, false);
    assert.deepEqual(missing.mappings, {});
  });

  it("migrates v2.0 lastPushedStep to lastSyncedStep and persists bounded Feishu fingerprints", async () => {
    const v20Path = join(dir, "v20-state.json");
    await writeFile(
      v20Path,
      JSON.stringify({
        version: 2,
        active: true,
        updatedAt: "2026-12-16T00:00:00.000Z",
        mappings: {
          c20: {
            conversationId: "c20",
            threadRootId: "om_r20",
            chatId: "oc_c20",
            title: "V2.0 Conv",
            lastPushedStep: 9,
            lastPushedHash: "h9",
            updatedAt: "2026-12-16T00:00:00.000Z",
          },
        },
      }),
      "utf8",
    );

    const store = new StateStore(v20Path);
    const migrated = store.findByConversationId("c20");
    assert.equal(migrated?.lastSyncedStep, 9);
    assert.equal(migrated?.lastPushedStep, 9);

    // Record 30 fingerprints -> capped to last 25.
    const fps = Array.from({ length: 30 }, (_, i) => `fp_${i}`);
    await store.recordFeishuUserFingerprints("c20", fps);
    await store.updateConversationMeta("c20", { lastSeenUserHash: "user_hash_1" });
    await store.markSynced("c20", 14, "h14");

    const reloaded = loadStateSync(v20Path);
    assert.equal(reloaded.mappings.c20?.feishuUserFingerprints?.length, 25);
    assert.equal(reloaded.mappings.c20?.feishuUserFingerprints?.[0], "fp_5");
    assert.equal(reloaded.mappings.c20?.feishuUserFingerprints?.at(-1), "fp_29");
    assert.equal(reloaded.mappings.c20?.lastSeenUserHash, "user_hash_1");
    assert.equal(reloaded.mappings.c20?.lastSyncedStep, 14);
    assert.equal(reloaded.mappings.c20?.lastPushedStep, 14);

    // Consuming a recorded fingerprint succeeds once and fails on replay.
    assert.equal(await store.consumeFeishuUserFingerprint("c20", ["fp_29"]), true);
    assert.equal(await store.consumeFeishuUserFingerprint("c20", ["fp_29"]), false);
    assert.equal(await store.consumeFeishuUserFingerprint("c20", ["fp_0"]), false);

    // Backward-compatible feishuPinned and modelName default to undefined and persist cleanly when updated.
    assert.equal(reloaded.mappings.c20?.feishuPinned, undefined);
    assert.equal(reloaded.mappings.c20?.modelName, undefined);
    await store.updateConversationMeta("c20", { feishuPinned: true, modelName: "gemini-4-neon-high" });
    assert.equal(loadStateSync(v20Path).mappings.c20?.feishuPinned, true);
    assert.equal(loadStateSync(v20Path).mappings.c20?.modelName, "gemini-4-neon-high");
    await store.updateConversationMeta("c20", { feishuPinned: false });
    assert.equal(loadStateSync(v20Path).mappings.c20?.feishuPinned, false);
    assert.equal(loadStateSync(v20Path).mappings.c20?.modelName, "gemini-4-neon-high");

    // v2.6.2 fields persist and reload cleanly.
    await store.updateConversationMeta("c20", {
      waitingForDependents: true,
      activeSubagentCount: 3,
      lastRenderedCardHash: "sha256_card_hash_1",
      lastErrorDetail: "transient failure",
    });
    const reloadedV262 = loadStateSync(v20Path).mappings.c20;
    assert.equal(reloadedV262?.waitingForDependents, true);
    assert.equal(reloadedV262?.activeSubagentCount, 3);
    assert.equal(reloadedV262?.lastRenderedCardHash, "sha256_card_hash_1");
    assert.equal(reloadedV262?.lastErrorDetail, "transient failure");
  });
});
