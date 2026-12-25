import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { AgyClient, CreateConversationOptions } from "../src/agy-client.js";
import { loadConfigSync } from "../src/config.js";
import { createFeishuGateway, FeishuApiError } from "../src/feishu/gateway.js";
import {
  RelayEngine,
  isFeishuContentAuditError,
  maskSensitiveForFeishuAudit,
} from "../src/relay.js";
import { StateStore } from "../src/state.js";
import type {
  AgyConversation,
  ChatInfo,
  FeishuGateway,
  ImageAttachment,
  IncomingMessage,
} from "../src/types.js";

function createFakeGateway(chatInfos: Record<string, ChatInfo> = {}) {
  let msgSeq = 1;
  const sentMessages: Array<{ chatId: string; text: string; messageId: string }> = [];
  const sentCards: Array<{ chatId: string; card: Record<string, unknown>; messageId: string }> = [];
  const patchedCards: Array<{ messageId: string; card: Record<string, unknown> }> = [];
  const replies: Array<{ rootId: string; text: string; key?: string }> = [];
  const cardReplies: Array<{ rootId: string; card: Record<string, unknown>; key?: string; messageId: string }> = [];
  const pins: string[] = [];
  const unpins: string[] = [];
  const reactions: Array<{ op: "add" | "rm"; messageId: string; value: string }> = [];
  const uploadedFiles: string[] = [];
  let downloadResult: ImageAttachment | undefined;
  let sendCardHook: ((chatId: string, card: Record<string, unknown>) => void | Promise<void>) | undefined;
  let patchCardHook: ((messageId: string, card: Record<string, unknown>) => void | Promise<void>) | undefined;
  let replyCardHook: ((rootId: string, card: Record<string, unknown>, key?: string) => void | Promise<void>) | undefined;
  let addReactionHook: ((messageId: string, emojiType: string) => void | Promise<void>) | undefined;
  let uploadImageHandler: ((filePath: string) => Promise<string | undefined>) | undefined;

  const gateway: FeishuGateway = {
    async start() {},
    close() {},
    isConnected: () => true,
    async sendMessage(chatId, text) {
      const messageId = `om_msg${msgSeq++}`;
      sentMessages.push({ chatId, text, messageId });
      return { messageId, threadId: `omt_thread${msgSeq}` };
    },
    async sendCard(chatId, card) {
      if (sendCardHook) await sendCardHook(chatId, card);
      const messageId = `om_card${msgSeq++}`;
      sentCards.push({ chatId, card, messageId });
      return { messageId, threadId: `omt_card${msgSeq}` };
    },
    async patchCard(messageId, card) {
      if (patchCardHook) await patchCardHook(messageId, card);
      patchedCards.push({ messageId, card });
    },
    async replyInThread(rootId, text, key) {
      replies.push({ rootId, text, key });
      return { messageId: `om_reply${msgSeq++}`, threadId: `omt_for_${rootId}` };
    },
    async replyCardInThread(rootId, card, key) {
      if (replyCardHook) await replyCardHook(rootId, card, key);
      const messageId = `om_cardreply${msgSeq++}`;
      cardReplies.push({ rootId, card, key, messageId });
      return { messageId, threadId: `omt_for_${rootId}` };
    },
    async pinMessage(messageId) {
      pins.push(messageId);
    },
    async unpinMessage(messageId) {
      unpins.push(messageId);
    },
    async addReaction(messageId, emojiType) {
      if (addReactionHook) await addReactionHook(messageId, emojiType);
      reactions.push({ op: "add", messageId, value: emojiType });
      return `rid_${messageId}_${emojiType}`;
    },
    async removeReaction(messageId, reactionId) {
      reactions.push({ op: "rm", messageId, value: reactionId });
    },
    async downloadImage() {
      return downloadResult;
    },
    async uploadImage(filePath) {
      uploadedFiles.push(filePath);
      if (uploadImageHandler) return uploadImageHandler(filePath);
      return `img_v3_mock_${uploadedFiles.length}`;
    },
    async getChatInfo(chatId) {
      return chatInfos[chatId];
    },
    async verifyCredentials() {
      return { botOpenId: "ou_bot001", appName: "Test Relay" };
    },
  };

  return {
    gateway,
    sentMessages,
    sentCards,
    patchedCards,
    lastPatched(messageId: string) {
      return patchedCards.filter(p => p.messageId === messageId).at(-1);
    },
    replies,
    cardReplies,
    pins,
    unpins,
    reactions,
    uploadedFiles,
    setDownloadResult(res: ImageAttachment | undefined) {
      downloadResult = res;
    },
    setSendCardHook(fn?: (chatId: string, card: Record<string, unknown>) => void | Promise<void>) {
      sendCardHook = fn;
    },
    setPatchCardHook(fn?: (messageId: string, card: Record<string, unknown>) => void | Promise<void>) {
      patchCardHook = fn;
    },
    setReplyCardHook(fn?: (rootId: string, card: Record<string, unknown>, key?: string) => void | Promise<void>) {
      replyCardHook = fn;
    },
    setAddReactionHook(fn?: (messageId: string, emojiType: string) => void | Promise<void>) {
      addReactionHook = fn;
    },
    setUploadImageHandler(fn?: (filePath: string) => Promise<string | undefined>) {
      uploadImageHandler = fn;
    },
  };
}

describe("RelayEngine v2 Model C", () => {
  let rootDir = "";
  let dataDir = "";

  before(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "agy-lark-relay-v2-"));
    dataDir = join(rootDir, "agy-data");
    await mkdir(dataDir, { recursive: true });
  });

  after(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  async function writeTranscript(convId: string, entries: unknown[]) {
    const dir = join(dataDir, "brain", convId, ".system_generated", "logs");
    await mkdir(dir, { recursive: true });
    const file = join(dir, "transcript.jsonl");
    await writeFile(file, `${entries.map(e => JSON.stringify(e)).join("\n")}\n`, "utf8");
    return file;
  }

  it("auto-pairs 1v1 P2P on first /ls without RELAY_CHAT_ID and pins directory card", async () => {
    const envDir = join(rootDir, "pair-p2p");
    await mkdir(envDir, { recursive: true });
    const config = {
      ...loadConfigSync(envDir),
      appId: "cli_test001",
      appSecret: "secret_test",
      domain: "feishu" as const,
      allowedOpenIds: [],
      relayChatId: undefined,
    };

    const convs: AgyConversation[] = [
      {
        conversationId: "conv-pin1",
        title: "Pinned Alpha",
        running: false,
        updateTime: "2026-12-16T10:00:00Z",
        pinned: true,
        archived: false,
      },
      {
        conversationId: "conv-rec1",
        title: "Recent Beta",
        running: true,
        updateTime: "2026-12-16T09:50:00Z",
        pinned: false,
        archived: false,
      },
    ];
    const agyClient: AgyClient = {
      listConversations: async () => convs,
      listPinnedConversations: async () => convs.filter(c => c.pinned),
      getConversation: async id => convs.find(c => c.conversationId === id),
      createConversation: async () => {
        throw new Error("should not create");
      },
      sendUserMessage: async () => {},
    };
    const fake = createFakeGateway();
    const stateStore = new StateStore(config.statePath);
    const engine = new RelayEngine({
      config,
      stateStore,
      gateway: fake.gateway,
      agyClient,
      dataDir,
      log: () => {},
    });

    await engine.handleIncomingMessage({
      eventId: "evt_p2p_ls",
      messageId: "om_ls1",
      rootId: "om_ls1",
      openId: "ou_owner1",
      chatId: "oc_p2p_chat",
      text: "/ls",
      group: false,
      mentionedBot: false,
      mentionedOther: false,
    });

    assert.equal(engine.isPaired(), true);
    assert.equal(engine.getConfig().relayChatId, "oc_p2p_chat");
    assert.deepEqual(engine.getConfig().allowedOpenIds, ["ou_owner1"]);
    assert.equal(fake.sentCards.length, 1);
    assert.deepEqual(fake.pins, [fake.sentCards[0].messageId]);
    assert.match(JSON.stringify(fake.sentCards[0].card), /Pinned Alpha/);
    assert.match(JSON.stringify(fake.sentCards[0].card), /Recent Beta/);

    // Summoning /ls again unpins old directory card and pins the new one.
    await engine.handleIncomingMessage({
      eventId: "evt_p2p_ls2",
      messageId: "om_ls2",
      rootId: "om_ls2",
      openId: "ou_owner1",
      chatId: "oc_p2p_chat",
      text: "/ls",
      group: false,
      mentionedBot: false,
      mentionedOther: false,
    });
    assert.equal(fake.sentCards.length, 2);
    assert.deepEqual(fake.unpins, [fake.sentCards[0].messageId]);
    assert.deepEqual(fake.pins, [fake.sentCards[0].messageId, fake.sentCards[1].messageId]);
  });

  it("supports optional 1-user+1-bot group compatibility while rejecting multi-user groups", async () => {
    const envDir = join(rootDir, "pair-group");
    await mkdir(envDir, { recursive: true });
    const config = {
      ...loadConfigSync(envDir),
      appId: "cli_test001",
      appSecret: "secret_test",
      domain: "feishu" as const,
      allowedOpenIds: [],
      relayChatId: undefined,
    };
    const fake = createFakeGateway({
      oc_multi: { chat_type: "private", user_count: "3", bot_count: "1" },
      oc_solo: { chat_type: "private", user_count: "1", bot_count: "1" },
    });
    const agyClient: AgyClient = {
      listConversations: async () => [],
      listPinnedConversations: async () => [],
      getConversation: async () => undefined,
      createConversation: async () => {
        throw new Error("not used");
      },
      sendUserMessage: async () => {},
    };
    const engine = new RelayEngine({
      config,
      stateStore: new StateStore(config.statePath),
      gateway: fake.gateway,
      agyClient,
      dataDir,
      log: () => {},
    });

    await engine.handleIncomingMessage({
      eventId: "evt_multi",
      messageId: "om_m1",
      rootId: "om_m1",
      openId: "ou_owner1",
      chatId: "oc_multi",
      text: "/ls",
      group: true,
      mentionedBot: false,
      mentionedOther: false,
    });
    assert.equal(engine.isPaired(), false);

    await engine.handleIncomingMessage({
      eventId: "evt_solo",
      messageId: "om_m2",
      rootId: "om_m2",
      openId: "ou_owner1",
      chatId: "oc_solo",
      text: "/ls",
      group: true,
      mentionedBot: false,
      mentionedOther: false,
    });
    assert.equal(engine.isPaired(), true);
    assert.equal(engine.getConfig().relayChatId, "oc_solo");
  });

  it("executes full Model C flow: open_conv -> zero Thread spam -> live Blue/Green/Orange/Grey patching -> headless Markdown -> auto-wakeup -> main-box new conversation", async () => {
    const envDir = join(rootDir, "full-flow");
    await mkdir(envDir, { recursive: true });

    const convs: AgyConversation[] = [
      {
        conversationId: "conv-alpha",
        title: "Alpha Task",
        running: false,
        updateTime: "2026-12-16T10:00:00Z",
        pinned: true,
        archived: false,
      },
      {
        conversationId: "conv-pin-auto",
        title: "Pinned Background",
        running: false,
        updateTime: "2026-12-16T09:30:00Z",
        pinned: true,
        archived: false,
      },
    ];
    const transcriptAlpha = await writeTranscript("conv-alpha", [
      { step_index: 1, type: "PLANNER_RESPONSE", content: "Initial summary from desktop." },
    ]);
    const transcriptPinAuto = await writeTranscript("conv-pin-auto", [
      { step_index: 1, type: "PLANNER_RESPONSE", content: "Auto-opened **pinned** reply!" },
    ]);

    const injected: Array<{ conversationId: string; content: string }> = [];
    const createdCalls: CreateConversationOptions[] = [];
    let createdCounter = 1;

    const agyClient: AgyClient = {
      listConversations: async () => convs,
      listPinnedConversations: async () => convs.filter(c => c.pinned),
      getConversation: async id => convs.find(c => c.conversationId === id),
      createConversation: async opts => {
        createdCalls.push(opts);
        const conv: AgyConversation = {
          conversationId: `conv-new-${createdCounter++}`,
          title: "New Chat",
          running: true,
          updateTime: new Date().toISOString(),
          pinned: false,
          archived: false,
        };
        convs.push(conv);
        return conv;
      },
      sendUserMessage: async (conversationId, content) => {
        injected.push({ conversationId, content });
      },
    };

    const fake = createFakeGateway();
    const config = {
      ...loadConfigSync(envDir),
      appId: "cli_test001",
      appSecret: "secret_test",
      domain: "feishu" as const,
      allowedOpenIds: ["ou_owner1"],
      relayChatId: "oc_p2p",
    };
    const stateStore = new StateStore(config.statePath);
    const engine = new RelayEngine({
      config,
      stateStore,
      gateway: fake.gateway,
      agyClient,
      dataDir,
      log: () => {},
    });

    // 1. /ls summons 1 directory card (even while active is false).
    await engine.handleIncomingMessage({
      eventId: "evt_ls",
      messageId: "om_ls",
      rootId: "om_ls",
      openId: "ou_owner1",
      chatId: "oc_p2p",
      text: "/ls",
      group: false,
      mentionedBot: false,
      mentionedOther: false,
    });
    const dirCardId = stateStore.getDirectoryCard()!.messageId;
    assert.ok(dirCardId);
    assert.equal(fake.cardReplies.length, 0);

    // 2. Unauthorized card click MUST be rejected with owner-only toast.
    const unauthClick = await engine.handleCardAction({
      kind: "open_conv",
      conversationId: "conv-alpha",
      eventId: "evt_unauth_click",
      messageId: dirCardId,
      chatId: "oc_p2p",
      openId: "ou_intruder",
    });
    assert.match(unauthClick.toast?.content ?? "", /仅限主人/);
    assert.equal(stateStore.isActive(), false);

    // 3. Owner clicks [打开] on conv-alpha -> auto-wakes relay ON, sends live status card at bottom, lazily backfills step 1!
    const openRes = await engine.handleCardAction({
      kind: "open_conv",
      conversationId: "conv-alpha",
      eventId: "evt_open_1",
      messageId: dirCardId,
      chatId: "oc_p2p",
      openId: "ou_owner1",
    });
    assert.equal(openRes.toast?.type, "success");
    assert.equal(stateStore.isActive(), true);
    assert.equal(fake.cardReplies.length, 1);
    assert.equal(
      (fake.cardReplies[0].card as { body: { elements: Array<{ content: string }> } }).body.elements[0].content,
      "Initial summary from desktop.",
    );
    assert.equal(fake.replies.length, 0);
    const liveCard1 = fake.sentCards.at(-1)!;
    assert.equal((liveCard1.card as { header: { template: string } }).header.template, "green");

    // 4. Thread message with image -> Get -> OnIt -> Blue card patch -> sendUserMessage.
    fake.setDownloadResult({ path: "/tmp/om_u1_0.png", mimeType: "image/png", imageKey: "img_1" });
    await engine.handleIncomingMessage({
      eventId: "evt_thread_u1",
      messageId: "om_u1",
      rootId: liveCard1.messageId,
      openId: "ou_owner1",
      chatId: "oc_p2p",
      text: "Inspect this **screenshot**",
      imageKeys: ["img_1"],
      group: false,
      mentionedBot: false,
      mentionedOther: false,
    });
    assert.equal(injected.length, 1);
    assert.match(injected[0].content, /read_file/);
    assert.match(injected[0].content, /\/tmp\/om_u1_0\.png/);
    assert.deepEqual(fake.reactions.slice(2, 4), [
      { op: "add", messageId: "om_u1", value: "Get" },
      { op: "add", messageId: "om_u1", value: "OnIt" },
    ]);
    assert.equal(
      (fake.lastPatched(liveCard1.messageId)?.card as { header: { template: string } }).header.template,
      "blue",
    );

    // 5. Intermediate Stop (fullyIdle: false) STILL pushes deduplicated reply as headless Markdown card.
    await writeTranscript("conv-alpha", [
      { step_index: 1, type: "PLANNER_RESPONSE", content: "Initial summary from desktop." },
      { step_index: 2, type: "PLANNER_RESPONSE", content: "Working on **step 2** with `code`." },
    ]);
    const stopInter = await engine.handleStopHook({
      conversationId: "conv-alpha",
      fullyIdle: false,
      transcriptPath: transcriptAlpha,
    });
    assert.equal(stopInter.pushed, true);
    const replyCard1 = fake.cardReplies.at(-1)!;
    assert.equal("header" in replyCard1.card, false);
    assert.equal(
      (replyCard1.card as { body: { elements: Array<{ content: string }> } }).body.elements[0].content,
      "Working on **step 2** with `code`.",
    );

    // 6. AskQuestion turns live card Orange & forwards headless Markdown question card.
    const askRes = await engine.handleAskQuestionHook({
      conversationId: "conv-alpha",
      questions: [{ question: "Proceed?", options: ["Yes", "No"] }],
    });
    assert.equal(askRes.pushed, true);
    assert.equal(
      (fake.lastPatched(liveCard1.messageId)?.card as { header: { template: string } }).header.template,
      "orange",
    );

    // 7. Final Stop pushes latest reply, patches live card Green, removes OnIt & adds DONE.
    await writeTranscript("conv-alpha", [
      { step_index: 1, type: "PLANNER_RESPONSE", content: "Initial summary from desktop." },
      { step_index: 2, type: "PLANNER_RESPONSE", content: "Working on **step 2** with `code`." },
      { step_index: 3, type: "PLANNER_RESPONSE", content: "All **done** cleanly!" },
    ]);
    const stopFinal = await engine.handleStopHook({
      conversationId: "conv-alpha",
      fullyIdle: true,
      transcriptPath: transcriptAlpha,
    });
    assert.equal(stopFinal.pushed, true);
    assert.equal(
      (fake.lastPatched(liveCard1.messageId)?.card as { header: { template: string } }).header.template,
      "green",
    );
    assert.deepEqual(fake.reactions.slice(-2), [
      { op: "rm", messageId: "om_u1", value: "rid_om_u1_OnIt" },
      { op: "add", messageId: "om_u1", value: "DONE" },
    ]);

    // 8. PreInvocation turns idle live card Blue when desktop starts a new turn.
    const preRes = await engine.handlePreInvocationHook({ conversationId: "conv-alpha" });
    assert.equal(preRes.updated, true);
    assert.equal(
      (fake.lastPatched(liveCard1.messageId)?.card as { header: { template: string } }).header.template,
      "blue",
    );

    // 9. Unmapped pinned conversation producing a reply auto-opens its live card + pushes headless Markdown card.
    const autoPinStop = await engine.handleStopHook({
      conversationId: "conv-pin-auto",
      fullyIdle: true,
      transcriptPath: transcriptPinAuto,
    });
    assert.equal(autoPinStop.pushed, true);
    const autoPinMapping = stateStore.findByConversationId("conv-pin-auto")!;
    assert.equal(autoPinMapping.hasLiveCard, true);
    assert.equal(autoPinMapping.feishuPinned, true);
    assert.ok(fake.pins.includes(autoPinMapping.threadRootId));

    // 10. Clicking [刷新] (open_conv) on conv-alpha again reuses liveCard1 in place (ZERO clone, ZERO superseded grey card, ZERO duplicate backfill)!
    const repliesBeforeReopen = fake.cardReplies.length;
    const sentCardsBeforeReopen = fake.sentCards.length;
    const openAgain = await engine.handleCardAction({
      kind: "open_conv",
      conversationId: "conv-alpha",
      eventId: "evt_open_2",
      messageId: dirCardId,
      chatId: "oc_p2p",
      openId: "ou_owner1",
    });
    assert.equal(openAgain.toast?.type, "success");
    assert.match(openAgain.toast?.content ?? "", /已刷新「Alpha Task」，可从右上角 Pin 列表直达/);
    assert.equal(fake.cardReplies.length, repliesBeforeReopen);
    assert.equal(fake.sentCards.length, sentCardsBeforeReopen); // ZERO cloned live card!
    const refreshedPatch = fake.lastPatched(liveCard1.messageId)!;
    assert.equal((refreshedPatch.card as { header: { template: string } }).header.template, "green");
    assert.doesNotMatch((refreshedPatch.card as { header: { title: { content: string } } }).header.title.content, /已归档/);
    assert.equal(stateStore.findByConversationId("conv-alpha")?.threadRootId, liveCard1.messageId);

    // Reply to liveCard1 thread continues routing cleanly.
    await engine.handleIncomingMessage({
      eventId: "evt_old_thread",
      messageId: "om_uOld1",
      rootId: liveCard1.messageId,
      openId: "ou_owner1",
      chatId: "oc_p2p",
      text: "Follow up on existing thread",
      group: false,
      mentionedBot: false,
      mentionedOther: false,
    });
    assert.equal(injected.at(-1)?.conversationId, "conv-alpha");

    // 11. /handback patches directory card + live cards Grey in place, ZERO Thread spam, silences hooks.
    const repliesBeforeOff = fake.cardReplies.length + fake.replies.length;
    await engine.handback();
    assert.equal(stateStore.isActive(), false);
    assert.equal(fake.cardReplies.length + fake.replies.length, repliesBeforeOff);
    assert.equal(
      (fake.lastPatched(dirCardId)?.card as { header: { template: string } }).header.template,
      "grey",
    );
    assert.equal(
      (fake.lastPatched(liveCard1.messageId)?.card as { header: { template: string } }).header.template,
      "grey",
    );

    const silentStop = await engine.handleStopHook({
      conversationId: "conv-alpha",
      fullyIdle: true,
      transcriptPath: transcriptAlpha,
    });
    assert.equal(silentStop.pushed, false);
    assert.equal(silentStop.reason, "inactive");

    // 12. Main chatbox direct message while OFF -> auto-wakes ON, creates new default-model unpinned conversation, streams reply into its Thread!
    const topMsg: IncomingMessage = {
      eventId: "evt_main_new",
      messageId: "om_mainU1",
      rootId: "om_mainU1",
      openId: "ou_owner1",
      chatId: "oc_p2p",
      text: "Reply with E2E_OK",
      group: false,
      mentionedBot: false,
      mentionedOther: false,
    };
    await engine.handleIncomingMessage(topMsg);
    assert.equal(stateStore.isActive(), true);
    assert.equal(createdCalls.length, 1);
    assert.equal(createdCalls[0].model, undefined); // omitted by default!
    const newMapping = stateStore.findByConversationId("conv-new-1");
    assert.ok(newMapping);
    assert.equal(newMapping.threadRootId, "om_mainU1");
    assert.equal(newMapping.hasLiveCard, false);

    const newTranscript = await writeTranscript("conv-new-1", [
      { step_index: 1, type: "PLANNER_RESPONSE", content: "**E2E_OK**" },
    ]);
    const patchCountBeforeNewStop = fake.patchedCards.length;
    const stopNew = await engine.handleStopHook({
      conversationId: "conv-new-1",
      fullyIdle: true,
      transcriptPath: newTranscript,
    });
    assert.equal(stopNew.pushed, true);
    assert.equal(fake.cardReplies.at(-1)?.rootId, "om_mainU1");
    // Must NEVER patch user's own message om_mainU1 as a card!
    assert.equal(
      fake.patchedCards.slice(patchCountBeforeNewStop).some(p => p.messageId === "om_mainU1"),
      false,
    );
    assert.equal(fake.reactions.at(-1)?.messageId, "om_mainU1");
    assert.equal(fake.reactions.at(-1)?.value, "DONE");
  });

  it("passes DEFAULT_MODEL when explicitly configured", async () => {
    const envDir = join(rootDir, "default-model");
    await mkdir(envDir, { recursive: true });
    const createdCalls: CreateConversationOptions[] = [];
    const agyClient: AgyClient = {
      listConversations: async () => [],
      listPinnedConversations: async () => [],
      getConversation: async () => undefined,
      createConversation: async opts => {
        createdCalls.push(opts);
        return {
          conversationId: "conv-custom-model",
          title: "Custom",
          running: true,
          pinned: false,
          archived: false,
        };
      },
      sendUserMessage: async () => {},
    };
    const fake = createFakeGateway();
    const config = {
      ...loadConfigSync(envDir),
      appId: "cli_test001",
      appSecret: "secret_test",
      domain: "feishu" as const,
      allowedOpenIds: ["ou_owner1"],
      relayChatId: "oc_p2p",
      defaultModel: "pro",
    };
    const engine = new RelayEngine({
      config,
      stateStore: new StateStore(config.statePath),
      gateway: fake.gateway,
      agyClient,
      dataDir,
      log: () => {},
    });

    await engine.handleIncomingMessage({
      eventId: "evt_dm_model",
      messageId: "om_dm1",
      rootId: "om_dm1",
      openId: "ou_owner1",
      chatId: "oc_p2p",
      text: "Hello with pro",
      group: false,
      mentionedBot: false,
      mentionedOther: false,
    });
    assert.equal(createdCalls[0]?.model, "pro");
  });

  it("handles refresh_dir and toggle_relay card actions in place", async () => {
    const envDir = join(rootDir, "card-actions");
    await mkdir(envDir, { recursive: true });
    const convs: AgyConversation[] = [
      {
        conversationId: "conv-1",
        title: "First Conv",
        running: false,
        updateTime: "2026-12-16T10:00:00Z",
        pinned: true,
        archived: false,
      },
    ];
    const agyClient: AgyClient = {
      listConversations: async () => convs,
      listPinnedConversations: async () => convs,
      getConversation: async id => convs.find(c => c.conversationId === id),
      createConversation: async () => {
        throw new Error("not used");
      },
      sendUserMessage: async () => {},
    };
    const fake = createFakeGateway();
    const config = {
      ...loadConfigSync(envDir),
      appId: "cli_test001",
      appSecret: "secret_test",
      domain: "feishu" as const,
      allowedOpenIds: ["ou_owner1"],
      relayChatId: "oc_p2p",
    };
    const stateStore = new StateStore(config.statePath);
    const engine = new RelayEngine({
      config,
      stateStore,
      gateway: fake.gateway,
      agyClient,
      dataDir,
      log: () => {},
    });

    const summoned = await engine.summonDirectoryCard();
    const dirId = summoned.directoryCardMessageId;

    // toggle_relay turns OFF -> ON and returns green directory card directly.
    const toggleOn = await engine.handleCardAction({
      kind: "toggle_relay",
      eventId: "evt_tog_on",
      messageId: dirId,
      chatId: "oc_p2p",
      openId: "ou_owner1",
    });
    assert.equal(stateStore.isActive(), true);
    assert.equal((toggleOn.card as { header: { template: string } }).header.template, "green");

    // refresh_dir updates conversation list cleanly.
    convs.push({
      conversationId: "conv-2",
      title: "Second Conv",
      running: true,
      updateTime: "2026-12-16T10:05:00Z",
      pinned: false,
      archived: false,
    });
    const refreshed = await engine.handleCardAction({
      kind: "refresh_dir",
      eventId: "evt_ref_1",
      messageId: dirId,
      chatId: "oc_p2p",
      openId: "ou_owner1",
    });
    assert.match(JSON.stringify(refreshed.card), /Second Conv/);

    // toggle_relay turns ON -> OFF and returns grey directory card directly.
    const toggleOff = await engine.handleCardAction({
      kind: "toggle_relay",
      eventId: "evt_tog_off",
      messageId: dirId,
      chatId: "oc_p2p",
      openId: "ou_owner1",
    });
    assert.equal(stateStore.isActive(), false);
    assert.equal((toggleOff.card as { header: { template: string } }).header.template, "grey");
  });

  it("v2.1: zero spam on /handover, lazy >5-round backfill with omission notice, real-time PreInvocation desktop mirror, and Feishu-origin dedup", async () => {
    const envDir = join(rootDir, "v21-sync");
    await mkdir(envDir, { recursive: true });

    const convs: AgyConversation[] = Array.from({ length: 9 }, (_, idx) => ({
      conversationId: `conv-pin-${idx + 1}`,
      title: `Pinned ${idx + 1}`,
      running: false,
      updateTime: `2026-12-17T0${idx}:00:00Z`,
      pinned: true,
      archived: false,
    }));

    // conv-pin-1 has 7 historical rounds (> 5)
    const longEntries: unknown[] = [];
    for (let r = 1; r <= 7; r++) {
      longEntries.push({
        step_index: (r - 1) * 2,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: `<ADDITIONAL_METADATA>workspace: /tmp</ADDITIONAL_METADATA><USER_REQUEST>Desktop Q${r}</USER_REQUEST>`,
      });
      longEntries.push({
        step_index: (r - 1) * 2 + 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: `AI A${r}`,
      });
    }
    const transcript1 = await writeTranscript("conv-pin-1", longEntries);

    // conv-pin-2 is unmapped pinned, receives real-time desktop turn via PreInvocation then Stop
    const transcript2 = await writeTranscript("conv-pin-2", [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content:
          "<ADDITIONAL_METADATA>The user has uploaded /tmp/.user_uploaded/a.png</ADDITIONAL_METADATA><USER_REQUEST>Analyze this chart</USER_REQUEST>",
      },
    ]);

    const injected: Array<{ conversationId: string; content: string }> = [];
    const agyClient: AgyClient = {
      listConversations: async () => convs,
      listPinnedConversations: async () => convs.filter(c => c.pinned),
      getConversation: async id => convs.find(c => c.conversationId === id),
      createConversation: async () => ({
        conversationId: "conv-new-v21",
        title: "New V21",
        running: true,
        pinned: false,
        archived: false,
      }),
      sendUserMessage: async (conversationId, content) => {
        injected.push({ conversationId, content });
      },
    };

    const fake = createFakeGateway();
    const config = {
      ...loadConfigSync(envDir),
      appId: "cli_test001",
      appSecret: "secret_test",
      domain: "feishu" as const,
      allowedOpenIds: ["ou_owner1"],
      relayChatId: "oc_p2p",
    };
    const stateStore = new StateStore(config.statePath);
    const engine = new RelayEngine({
      config,
      stateStore,
      gateway: fake.gateway,
      agyClient,
      dataDir,
      log: () => {},
    });

    // 1. /handover across 9 pinned conversations auto-opens & auto-pins all 9 live cards + 1 directory card, with ZERO Thread spam!
    const handoverSummary = await engine.handover();
    assert.equal(stateStore.isActive(), true);
    assert.equal(handoverSummary.createdCards, 9);
    assert.equal(fake.sentCards.length, 10); // 9 pinned live cards + 1 directory card!
    assert.equal(fake.cardReplies.length, 0); // ZERO Thread spam!
    assert.equal(fake.replies.length, 0);
    const dirCardId = stateStore.getDirectoryCard()!.messageId;
    for (let i = 1; i <= 9; i++) {
      const m = stateStore.findByConversationId(`conv-pin-${i}`)!;
      assert.equal(m.hasLiveCard, true);
      assert.equal(m.feishuPinned, true);
      assert.ok(fake.pins.includes(m.threadRootId));
    }

    // 2. Triggering open_conv on conv-pin-1 (>5 rounds) reuses its auto-opened live card and emits omission notice (4 omitted) + last 3 rounds (6 cards).
    await engine.handleCardAction({
      kind: "open_conv",
      conversationId: "conv-pin-1",
      eventId: "evt_open_p1_first",
      messageId: dirCardId,
      chatId: "oc_p2p",
      openId: "ou_owner1",
    });
    const p1Mapping = stateStore.findByConversationId("conv-pin-1")!;
    assert.equal(p1Mapping.lastSyncedStep, 13);
    const p1Replies = fake.cardReplies.filter(r => r.rootId === p1Mapping.threadRootId);
    assert.equal(p1Replies.length, 7); // 1 omission notice + 3*(user+assistant)
    const p1Elements = p1Replies.map(
      r => (r.card as { body: { elements: Array<{ tag: string; content?: string }> } }).body.elements,
    );
    assert.match(p1Elements[0][0].content ?? "", /已省略更早的 4 轮桌面记录，以下为最近 3 轮/);
    assert.equal(p1Elements[1][0].content, "💻 **你在桌面端**");
    assert.equal(p1Elements[1][1].content, "Desktop Q5");
    assert.equal(p1Elements[2][0].content, "AI A5");
    assert.equal(p1Elements[3][0].content, "💻 **你在桌面端**");
    assert.equal(p1Elements[3][1].content, "Desktop Q6");
    assert.equal(p1Elements[4][0].content, "AI A6");
    assert.equal(p1Elements[5][0].content, "💻 **你在桌面端**");
    assert.equal(p1Elements[5][1].content, "Desktop Q7");
    assert.equal(p1Elements[6][0].content, "AI A7");

    // Repeated open_conv with no new entries -> ZERO duplicate backfill cards!
    const countBeforeReopen = fake.cardReplies.length;
    await engine.handleCardAction({
      kind: "open_conv",
      conversationId: "conv-pin-1",
      eventId: "evt_open_p1_second",
      messageId: dirCardId,
      chatId: "oc_p2p",
      openId: "ou_owner1",
    });
    assert.equal(fake.cardReplies.length, countBeforeReopen);

    // 3. Feishu-originated Thread reply (with image prompt) is NEVER echoed back as 💻 你在桌面端!
    const p1NewRoot = stateStore.findByConversationId("conv-pin-1")!.threadRootId;
    fake.setDownloadResult({ path: "/tmp/feishu_img.png", mimeType: "image/png", imageKey: "img_f1" });
    await engine.handleIncomingMessage({
      eventId: "evt_feishu_turn",
      messageId: "om_feishu_u1",
      rootId: p1NewRoot,
      openId: "ou_owner1",
      chatId: "oc_p2p",
      text: "From Feishu mobile",
      imageKeys: ["img_f1"],
      group: false,
      mentionedBot: false,
      mentionedOther: false,
    });
    assert.equal(injected.length, 1);

    // Antigravity writes that Feishu-originated prompt to transcript.jsonl + AI reply.
    longEntries.push(
      {
        step_index: 14,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: `<USER_REQUEST>${injected[0].content}</USER_REQUEST>`,
      },
      {
        step_index: 15,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: "Handled your mobile screenshot!",
      },
    );
    await writeTranscript("conv-pin-1", longEntries);

    const beforeFeishuStop = fake.cardReplies.length;
    await engine.handleStopHook({
      conversationId: "conv-pin-1",
      fullyIdle: true,
      transcriptPath: transcript1,
    });
    const afterFeishuReplies = fake.cardReplies.slice(beforeFeishuStop);
    assert.equal(afterFeishuReplies.length, 1); // ONLY assistant reply, ZERO 💻 你在桌面端 echo!
    assert.equal(
      (afterFeishuReplies[0].card as { body: { elements: Array<{ content: string }> } }).body.elements[0].content,
      "Handled your mobile screenshot!",
    );
    assert.equal(stateStore.findByConversationId("conv-pin-1")?.lastSyncedStep, 15);

    // 4. Real-time desktop turn on a newly pinned (not yet mapped) conversation conv-pin-new:
    // PreInvocation auto-opens Blue live card + mirrors 💻 你在桌面端 (with image hint), then Stop posts AI reply with ZERO duplicate user card!
    convs.push({
      conversationId: "conv-pin-new",
      title: "Pinned Late",
      running: false,
      updateTime: "2026-12-17T11:00:00Z",
      pinned: true,
      archived: false,
    });
    const transcriptNewPin = await writeTranscript("conv-pin-new", [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content:
          "<ADDITIONAL_METADATA>The user has uploaded /tmp/.user_uploaded/a.png</ADDITIONAL_METADATA><USER_REQUEST>Analyze this chart</USER_REQUEST>",
      },
    ]);
    const pre2 = await engine.handlePreInvocationHook({
      conversationId: "conv-pin-new",
      transcriptPath: transcriptNewPin,
      lastUserInput: "Analyze this chart",
    });
    assert.equal(pre2.updated, true);
    const p2Mapping = stateStore.findByConversationId("conv-pin-new")!;
    assert.equal(p2Mapping.hasLiveCard, true);
    assert.equal(p2Mapping.feishuPinned, true);
    assert.ok(fake.pins.includes(p2Mapping.threadRootId));
    assert.equal(p2Mapping.status, "running");
    assert.equal(p2Mapping.lastSyncedStep, 0);

    const p2RepliesAfterPre = fake.cardReplies.filter(r => r.rootId === p2Mapping.threadRootId);
    assert.equal(p2RepliesAfterPre.length, 1);
    const userMirrorElements = (
      p2RepliesAfterPre[0].card as { body: { elements: Array<{ tag: string; content?: string }> } }
    ).body.elements;
    assert.equal(userMirrorElements[0].content, "💻 **你在桌面端**");
    assert.equal(userMirrorElements[1].content, "Analyze this chart");
    assert.equal(userMirrorElements[2].content, "📎 _（桌面端附带图片）_");
    assert.doesNotMatch(JSON.stringify(userMirrorElements), /<USER_REQUEST>|<ADDITIONAL_METADATA>/);

    // Now Antigravity completes turn and writes PLANNER_RESPONSE at step 1, firing Stop.
    await writeTranscript("conv-pin-new", [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content:
          "<ADDITIONAL_METADATA>The user has uploaded /tmp/.user_uploaded/a.png</ADDITIONAL_METADATA><USER_REQUEST>Analyze this chart</USER_REQUEST>",
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: "Chart shows +25% growth.",
      },
    ]);
    const stop2 = await engine.handleStopHook({
      conversationId: "conv-pin-new",
      fullyIdle: true,
      transcriptPath: transcriptNewPin,
    });
    assert.equal(stop2.pushed, true);
    const p2AllReplies = fake.cardReplies.filter(r => r.rootId === p2Mapping.threadRootId);
    assert.equal(p2AllReplies.length, 2); // 1 desktop user card + 1 assistant reply, ZERO duplicate!
    assert.equal(
      (p2AllReplies[1].card as { body: { elements: Array<{ content: string }> } }).body.elements[0].content,
      "Chart shows +25% growth.",
    );
    assert.equal(stateStore.findByConversationId("conv-pin-new")?.lastSyncedStep, 1);
    assert.equal(
      (fake.lastPatched(p2Mapping.threadRootId)?.card as { header: { template: string } }).header.template,
      "green",
    );
    assert.ok(transcript2.endsWith("transcript.jsonl"));

    // 5. Main chatbox CreateConversation is also deduplicated (never echoed as 💻 你在桌面端).
    fake.setDownloadResult(undefined);
    await engine.handleIncomingMessage({
      eventId: "evt_main_v21",
      messageId: "om_main_v21",
      rootId: "om_main_v21",
      openId: "ou_owner1",
      chatId: "oc_p2p",
      text: "Hello   from   Feishu   main",
      group: false,
      mentionedBot: false,
      mentionedOther: false,
    });
    const newConvTranscript = await writeTranscript("conv-new-v21", [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>Hello from Feishu main</USER_REQUEST>",
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: "Hi back!",
      },
    ]);
    await engine.handleStopHook({
      conversationId: "conv-new-v21",
      fullyIdle: true,
      transcriptPath: newConvTranscript,
    });
    const mainReplies = fake.cardReplies.filter(r => r.rootId === "om_main_v21");
    assert.equal(mainReplies.length, 1); // ONLY AI reply, ZERO echo!
    assert.equal(
      (mainReplies[0].card as { body: { elements: Array<{ content: string }> } }).body.elements[0].content,
      "Hi back!",
    );

    // 6. Lazy <=5 rounds backfill on [打开] (no omission notice) + missed-PreInvocation Stop fallback + rapid running PreInvocation.
    const transcript3 = await writeTranscript("conv-pin-3", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>Short Q1</USER_REQUEST>" },
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "Short A1" },
      { step_index: 2, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>Short Q2</USER_REQUEST>" },
      { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", content: "Short A2" },
    ]);
    await engine.handleCardAction({
      kind: "open_conv",
      conversationId: "conv-pin-3",
      eventId: "evt_open_p3",
      messageId: dirCardId,
      chatId: "oc_p2p",
      openId: "ou_owner1",
    });
    const p3Root = stateStore.findByConversationId("conv-pin-3")!.threadRootId;
    const p3Initial = fake.cardReplies.filter(r => r.rootId === p3Root);
    assert.equal(p3Initial.length, 4); // 2 user + 2 assistant, NO omission notice!
    assert.doesNotMatch(JSON.stringify(p3Initial), /已省略/);

    // Missed PreInvocation: Stop sees both step 4 USER_INPUT and step 5 PLANNER_RESPONSE in exact order.
    await writeTranscript("conv-pin-3", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>Short Q1</USER_REQUEST>" },
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "Short A1" },
      { step_index: 2, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>Short Q2</USER_REQUEST>" },
      { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", content: "Short A2" },
      { step_index: 4, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>Missed Pre Q3</USER_REQUEST>" },
      { step_index: 5, source: "MODEL", type: "PLANNER_RESPONSE", content: "Missed Pre A3" },
    ]);
    await engine.handleStopHook({
      conversationId: "conv-pin-3",
      fullyIdle: true,
      transcriptPath: transcript3,
    });
    const p3AfterStop = fake.cardReplies.filter(r => r.rootId === p3Root);
    assert.equal(p3AfterStop.length, 6);
    const p3MissedUserElements = (
      p3AfterStop[4].card as { body: { elements: Array<{ content?: string }> } }
    ).body.elements;
    assert.equal(p3MissedUserElements[0].content, "💻 **你在桌面端**");
    assert.equal(p3MissedUserElements[1].content, "Missed Pre Q3");
    assert.equal(
      (p3AfterStop[5].card as { body: { elements: Array<{ content: string }> } }).body.elements[0].content,
      "Missed Pre A3",
    );

    // Rapid consecutive desktop user input while already running.
    await writeTranscript("conv-pin-3", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>Short Q1</USER_REQUEST>" },
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "Short A1" },
      { step_index: 2, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>Short Q2</USER_REQUEST>" },
      { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", content: "Short A2" },
      { step_index: 4, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>Missed Pre Q3</USER_REQUEST>" },
      { step_index: 5, source: "MODEL", type: "PLANNER_RESPONSE", content: "Missed Pre A3" },
      { step_index: 6, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>Rapid Q4</USER_REQUEST>" },
    ]);
    await engine.handlePreInvocationHook({
      conversationId: "conv-pin-3",
      transcriptPath: transcript3,
      lastUserInput: "Rapid Q4",
    });
    await writeTranscript("conv-pin-3", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>Short Q1</USER_REQUEST>" },
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "Short A1" },
      { step_index: 2, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>Short Q2</USER_REQUEST>" },
      { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", content: "Short A2" },
      { step_index: 4, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>Missed Pre Q3</USER_REQUEST>" },
      { step_index: 5, source: "MODEL", type: "PLANNER_RESPONSE", content: "Missed Pre A3" },
      { step_index: 6, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>Rapid Q4</USER_REQUEST>" },
      { step_index: 7, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>Rapid Q5</USER_REQUEST>" },
    ]);
    const rapidPre = await engine.handlePreInvocationHook({
      conversationId: "conv-pin-3",
      transcriptPath: transcript3,
      lastUserInput: "Rapid Q5",
    });
    assert.equal(rapidPre.updated, true);
    const p3AfterRapid = fake.cardReplies.filter(r => r.rootId === p3Root);
    assert.equal(p3AfterRapid.length, 8);
    const rapidQ4Elements = (p3AfterRapid[6].card as { body: { elements: Array<{ content?: string }> } }).body.elements;
    assert.equal(rapidQ4Elements[0].content, "💻 **你在桌面端**");
    assert.equal(rapidQ4Elements[1].content, "Rapid Q4");
    const rapidQ5Elements = (p3AfterRapid[7].card as { body: { elements: Array<{ content?: string }> } }).body.elements;
    assert.equal(rapidQ5Elements[0].content, "💻 **你在桌面端**");
    assert.equal(rapidQ5Elements[1].content, "Rapid Q5");
  });

  it("v2.3: handover auto-opens & auto-pins all pinned convs, pulls non-pinned via 拉入聊天 without Pin drawer pollution, reuses cards in place, and unpins on desktop unpin/archive", async () => {
    const envDir = join(rootDir, "v23-pin-and-pull");
    await mkdir(envDir, { recursive: true });

    const convs: AgyConversation[] = [
      {
        conversationId: "conv-v23-pin1",
        title: "Pinned One",
        running: false,
        updateTime: "2026-12-17T10:00:00Z",
        pinned: true,
        archived: false,
      },
      {
        conversationId: "conv-v23-legacy",
        title: "Legacy Open",
        running: false,
        updateTime: "2026-12-17T09:50:00Z",
        pinned: true,
        archived: false,
      },
      {
        conversationId: "conv-v23-recent",
        title: "Recent Non-Pinned",
        running: false,
        updateTime: "2026-12-17T09:40:00Z",
        pinned: false,
        archived: false,
      },
    ];

    const transcriptPin1 = await writeTranscript("conv-v23-pin1", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>Pin Q</USER_REQUEST>" },
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "Latest pinned excerpt" },
    ]);
    const transcriptRecent = await writeTranscript("conv-v23-recent", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>Recent Q</USER_REQUEST>" },
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "Recent A" },
    ]);

    const agyClient: AgyClient = {
      listConversations: async () => convs,
      listPinnedConversations: async () => convs.filter(c => c.pinned),
      getConversation: async id => convs.find(c => c.conversationId === id),
      createConversation: async () => {
        throw new Error("not used");
      },
      sendUserMessage: async () => {},
    };

    const fake = createFakeGateway();
    const config = {
      ...loadConfigSync(envDir),
      appId: "cli_test001",
      appSecret: "secret_test",
      domain: "feishu" as const,
      allowedOpenIds: ["ou_owner1"],
      relayChatId: "oc_p2p",
    };
    const stateStore = new StateStore(config.statePath);
    // Seed a legacy live card that does not yet have feishuPinned set.
    await stateStore.upsertMapping({
      conversationId: "conv-v23-legacy",
      threadRootId: "om_legacy_card",
      chatId: "oc_p2p",
      title: "Legacy Open",
      pinned: true,
      hasLiveCard: true,
      status: "idle",
    });

    const engine = new RelayEngine({
      config,
      stateStore,
      gateway: fake.gateway,
      agyClient,
      dataDir,
      log: () => {},
    });

    // Helper to read row button label/type from a directory card.
    const getDirButton = (card: Record<string, unknown>, convId: string) => {
      const elements = (card as { body: { elements: Array<{ tag: string; columns?: Array<{ elements?: Array<Record<string, unknown>> }> }> } }).body.elements;
      for (const el of elements) {
        if (el.tag !== "column_set" || !el.columns) continue;
        for (const col of el.columns) {
          for (const inner of col.elements ?? []) {
            const behaviors = inner.behaviors as Array<{ value?: { conversationId?: string } }> | undefined;
            if (inner.tag === "button" && behaviors?.[0]?.value?.conversationId === convId) {
              return {
                label: (inner.text as { content?: string })?.content,
                type: inner.type as string,
              };
            }
          }
        }
      }
      return undefined;
    };

    // 1. Handover auto-opens & pins conv-v23-pin1 (with excerpt, 0 Thread messages!), reuses & pins om_legacy_card, and sends ultra-clean directory card!
    const summary = await engine.handover();
    assert.equal(summary.createdCards, 1);
    assert.equal(summary.patchedCards, 1);
    assert.equal(fake.cardReplies.length, 0); // 0 Thread spam during auto-open!

    const dirCardId = stateStore.getDirectoryCard()!.messageId;
    const pin1Mapping = stateStore.findByConversationId("conv-v23-pin1")!;
    assert.equal(pin1Mapping.hasLiveCard, true);
    assert.equal(pin1Mapping.feishuPinned, true);
    assert.match(pin1Mapping.lastExcerpt ?? "", /Latest pinned excerpt/);
    assert.ok(fake.pins.includes(pin1Mapping.threadRootId));
    assert.ok(fake.pins.includes("om_legacy_card"));
    assert.equal(stateStore.findByConversationId("conv-v23-legacy")?.feishuPinned, true);
    // Non-pinned conv-v23-recent is NOT auto-opened!
    assert.equal(stateStore.findByConversationId("conv-v23-recent"), undefined);

    const initialDirCard = fake.sentCards.find(c => c.messageId === dirCardId)!.card;
    assert.equal(getDirButton(initialDirCard, "conv-v23-pin1"), undefined);
    assert.equal(getDirButton(initialDirCard, "conv-v23-legacy"), undefined);
    assert.deepEqual(getDirButton(initialDirCard, "conv-v23-recent"), { label: "拉入聊天", type: "primary" });

    // 2. Clicking 拉入聊天 (open_conv) on unopened non-pinned conv-v23-recent sends 1 live card, does NOT pin it in Feishu Pin drawer, syncs transcript, removes button -> 已在聊天中, returns 拉入聊天 toast!
    const pinsBeforePull = fake.pins.length;
    const pullRes = await engine.handleCardAction({
      kind: "open_conv",
      conversationId: "conv-v23-recent",
      eventId: "evt_v23_pull1",
      messageId: dirCardId,
      chatId: "oc_p2p",
      openId: "ou_owner1",
    });
    assert.equal(pullRes.toast?.type, "success");
    assert.equal(pullRes.toast?.content, "已拉入聊天：「Recent Non-Pinn…」");
    assert.equal(fake.pins.length, pinsBeforePull); // Pin drawer stays strictly 1-to-1 with Desktop Pinned!
    const recentMapping = stateStore.findByConversationId("conv-v23-recent")!;
    assert.equal(recentMapping.hasLiveCard, true);
    assert.equal(recentMapping.feishuPinned, false);

    // Lazy cursor sync emitted the 2 transcript entries into its Thread.
    const recentReplies = fake.cardReplies.filter(r => r.rootId === recentMapping.threadRootId);
    assert.equal(recentReplies.length, 2);

    // Directory card refreshed: 拉入聊天 button disappeared and replaced with · 已在聊天中!
    const dirAfterPull = fake.lastPatched(dirCardId)!.card;
    assert.equal(getDirButton(dirAfterPull, "conv-v23-recent"), undefined);
    assert.match(JSON.stringify(dirAfterPull), /Recent Non-Pinned[^"]*· 已在聊天中/);

    // 3. Unpinning conv-v23-pin1 triggers unpinMessage on backward-compat refresh_dir without recalling/deleting!
    convs[0].pinned = false;
    const unpinsBefore = fake.unpins.length;
    await engine.handleCardAction({
      kind: "refresh_dir",
      eventId: "evt_v23_ref_unpin",
      messageId: dirCardId,
      chatId: "oc_p2p",
      openId: "ou_owner1",
    });
    assert.equal(fake.unpins.length, unpinsBefore + 1);
    assert.equal(fake.unpins.at(-1), pin1Mapping.threadRootId);
    assert.equal(stateStore.findByConversationId("conv-v23-pin1")?.feishuPinned, false);

    // 4. Archiving conv-v23-legacy triggers unpinMessage on handover!
    convs[1].archived = true;
    const unpinsBeforeHandover = fake.unpins.length;
    await engine.handover();
    assert.equal(fake.unpins.length, unpinsBeforeHandover + 1);
    assert.equal(fake.unpins.at(-1), "om_legacy_card");
    assert.equal(stateStore.findByConversationId("conv-v23-legacy")?.feishuPinned, false);

    assert.ok(transcriptPin1.endsWith("transcript.jsonl"));
    assert.ok(transcriptRecent.endsWith("transcript.jsonl"));
  });

  it("v2.3: syncPinnedAndDirectoryIfChanged() is zero-cost when inactive, skips unchanged directory patches, and syncs new pins, unpins, and title/status changes", async () => {
    const envDir = join(rootDir, "v23-periodic-sync");
    await mkdir(envDir, { recursive: true });

    const convs: AgyConversation[] = [
      {
        conversationId: "sync-p1",
        title: "Sync Pinned 1",
        running: false,
        updateTime: "2026-12-17T10:00:00Z",
        pinned: true,
        archived: false,
      },
      {
        conversationId: "sync-r1",
        title: "Sync Recent 1",
        running: false,
        updateTime: "2026-12-17T09:00:00Z",
        pinned: false,
        archived: false,
      },
    ];

    let listCalls = 0;
    let releaseSlowList: (() => void) | undefined;
    let slowNextList = false;

    const agyClient: AgyClient = {
      listConversations: async () => {
        listCalls++;
        if (slowNextList) {
          slowNextList = false;
          await new Promise<void>(resolve => {
            releaseSlowList = resolve;
          });
        }
        return convs.map(c => ({ ...c }));
      },
      listPinnedConversations: async () => convs.filter(c => c.pinned),
      getConversation: async id => convs.find(c => c.conversationId === id),
      createConversation: async () => {
        throw new Error("not used");
      },
      sendUserMessage: async () => {},
    };

    const fake = createFakeGateway();
    const config = {
      ...loadConfigSync(envDir),
      appId: "cli_test001",
      appSecret: "secret_test",
      domain: "feishu" as const,
      allowedOpenIds: ["ou_owner1"],
      relayChatId: "oc_p2p",
    };
    const stateStore = new StateStore(config.statePath);
    const engine = new RelayEngine({
      config,
      stateStore,
      gateway: fake.gateway,
      agyClient,
      dataDir,
      log: () => {},
    });

    // 1. Inactive -> 0 RPC calls, 0 Feishu calls!
    const inactiveRes = await engine.syncPinnedAndDirectoryIfChanged();
    assert.equal(inactiveRes.skipped, "inactive");
    assert.equal(listCalls, 0);
    assert.equal(fake.sentCards.length, 0);
    assert.equal(fake.patchedCards.length, 0);

    // 2. Activate via handover -> creates live card for sync-p1 + creates directory card.
    await engine.handover();
    const dirCardId = stateStore.getDirectoryCard()!.messageId;
    const p1CardId = stateStore.findByConversationId("sync-p1")!.threadRootId;
    assert.equal(stateStore.findByConversationId("sync-p1")?.feishuPinned, true);

    // 3. Unchanged tick -> ZERO Feishu patch calls, ZERO sent cards!
    const sentBeforeUnchanged = fake.sentCards.length;
    const patchedBeforeUnchanged = fake.patchedCards.length;
    const unchangedRes = await engine.syncPinnedAndDirectoryIfChanged();
    assert.equal(unchangedRes.skipped, undefined);
    assert.equal(unchangedRes.openedPinned, 0);
    assert.equal(unchangedRes.patchedCards, 0);
    assert.equal(unchangedRes.directoryPatched, false);
    assert.equal(fake.sentCards.length, sentBeforeUnchanged);
    assert.equal(fake.patchedCards.length, patchedBeforeUnchanged);

    // 4. User pins sync-r1 in Antigravity -> 60s tick auto-opens its live card (0 Thread messages) + pins it + patches directory card!
    convs[1].pinned = true;
    const newPinRes = await engine.syncPinnedAndDirectoryIfChanged();
    assert.equal(newPinRes.openedPinned, 1);
    assert.equal(newPinRes.pinnedCount, 1);
    assert.equal(newPinRes.directoryPatched, true);
    assert.equal(fake.cardReplies.length, 0);
    const r1Mapping = stateStore.findByConversationId("sync-r1")!;
    assert.equal(r1Mapping.hasLiveCard, true);
    assert.equal(r1Mapping.feishuPinned, true);
    assert.ok(fake.pins.includes(r1Mapping.threadRootId));

    // Next unchanged tick again -> 0 patches!
    const patchedAfterPin = fake.patchedCards.length;
    const steadyRes = await engine.syncPinnedAndDirectoryIfChanged();
    assert.equal(steadyRes.directoryPatched, false);
    assert.equal(fake.patchedCards.length, patchedAfterPin);

    // 5. Title + running change on sync-p1 & unpin on sync-r1 -> patches both live cards, unpins sync-r1, patches directory card!
    convs[0].title = "Sync Pinned 1 Renamed";
    convs[0].running = true;
    convs[1].pinned = false;
    const deltaRes = await engine.syncPinnedAndDirectoryIfChanged();
    assert.equal(deltaRes.patchedCards, 2);
    assert.equal(deltaRes.unpinnedCount, 1);
    assert.equal(deltaRes.directoryPatched, true);
    assert.equal(fake.unpins.at(-1), r1Mapping.threadRootId);
    assert.equal(stateStore.findByConversationId("sync-r1")?.feishuPinned, false);
    const p1Patch = fake.lastPatched(p1CardId)!.card as { header: { template: string; title: { content: string } } };
    assert.equal(p1Patch.header.template, "blue");
    assert.match(p1Patch.header.title.content, /Sync Pinned 1 Renamed/);
    const dirPatch = fake.lastPatched(dirCardId)!.card;
    assert.match(JSON.stringify(dirPatch), /Sync Pinned 1 Renamed/);
    assert.match(JSON.stringify(dirPatch), /Sync Recent 1[^"]*· 已在聊天中/);

    // 6. Non-overlapping guard prevents concurrent ticks from piling up.
    slowNextList = true;
    const firstTick = engine.syncPinnedAndDirectoryIfChanged();
    const overlappingTick = await engine.syncPinnedAndDirectoryIfChanged();
    assert.equal(overlappingTick.skipped, "busy");
    releaseSlowList!();
    await firstTick;
  });

  it("v2.4: uploads local images in AI replies to Feishu { tag: 'img' } blocks and degrades gracefully on failure or missing files", async () => {
    const cfgDir = join(rootDir, "v24-img");
    const imgDir = join(rootDir, "v24-img-assets");
    await mkdir(imgDir, { recursive: true });
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

    const img1 = join(imgDir, "shot1.png");
    const img2 = join(imgDir, "shot2.png");
    const imgFail = join(imgDir, "fail.png");
    const imgCode = join(imgDir, "in-code.png");
    const notImage = join(imgDir, "notes.txt");
    await writeFile(img1, pngBytes);
    await writeFile(img2, pngBytes);
    await writeFile(imgFail, pngBytes);
    await writeFile(imgCode, pngBytes);
    await writeFile(notImage, "plain text, not an image");

    const fake = createFakeGateway();
    fake.setUploadImageHandler(async filePath => {
      if (filePath === img1) return "img_v3_uploaded_1";
      if (filePath === img2) return "img_v3_uploaded_2";
      if (filePath === imgFail) return undefined;
      return "img_v3_unexpected";
    });

    const convs: AgyConversation[] = [
      {
        conversationId: "img-conv-1",
        title: "Image Reply Test",
        running: false,
        updateTime: "2026-12-17T11:00:00Z",
        pinned: true,
        archived: false,
      },
    ];
    const agyClient: AgyClient = {
      listConversations: async () => convs,
      listPinnedConversations: async () => convs.filter(c => c.pinned && !c.archived),
      getConversation: async id => convs.find(c => c.conversationId === id),
      createConversation: async () => ({
        conversationId: "new",
        title: "new",
        running: false,
        pinned: false,
        archived: false,
      }),
      sendUserMessage: async () => {},
    };

    const config = {
      ...loadConfigSync(cfgDir),
      appId: "cli_test001",
      appSecret: "secret",
      allowedOpenIds: ["ou_owner1"],
      relayChatId: "oc_p2p_img",
    };
    const stateStore = new StateStore(config.statePath);
    const engine = new RelayEngine({
      config,
      stateStore,
      gateway: fake.gateway,
      agyClient,
      dataDir,
      log: () => {},
    });

    await engine.handover();

    const replyMarkdown = [
      "图片回传测试：",
      `![本地截图1](${img1})`,
      `![文件URI图2](file://${img2})`,
      `![上传失败图](${imgFail})`,
      `![不存在的图](${join(imgDir, "missing.png")})`,
      `![非图片文件](${notImage})`,
      "```markdown",
      `![代码块里的图](${imgCode})`,
      "```",
    ].join("\n");

    const transcriptPath = await writeTranscript("img-conv-1", [
      { step_index: 1, type: "PLANNER_RESPONSE", content: replyMarkdown },
    ]);

    const res = await engine.handleStopHook({
      conversationId: "img-conv-1",
      fullyIdle: true,
      transcriptPath,
    });
    assert.equal(res.pushed, true);

    // Only img1, img2, imgFail were passed to uploadImage (not missing.png, not notes.txt, not imgCode inside fenced code).
    assert.deepEqual(fake.uploadedFiles, [img1, img2, imgFail]);

    assert.equal(fake.cardReplies.length, 1);
    const replyCard = fake.cardReplies[0].card as {
      body: {
        elements: Array<{ tag: string; content?: string; img_key?: string; preview?: boolean; alt?: { content: string } }>;
      };
    };
    const imgBlocks = replyCard.body.elements.filter(el => el.tag === "img");
    assert.equal(imgBlocks.length, 2);
    assert.equal(imgBlocks[0].img_key, "img_v3_uploaded_1");
    assert.equal(imgBlocks[0].preview, true);
    assert.equal(imgBlocks[0].alt?.content, "本地截图1");
    assert.equal(imgBlocks[1].img_key, "img_v3_uploaded_2");
    assert.equal(imgBlocks[1].alt?.content, "文件URI图2");

    // Fallback text for failed/missing/non-image/codeblock images — zero raw local paths inside ![...]().
    const serialized = JSON.stringify(replyCard);
    assert.doesNotMatch(serialized, /!\[[^\]]*\]\(\//);
    assert.doesNotMatch(serialized, /!\[[^\]]*\]\(file:\/\//);
    assert.match(serialized, /\[图片: 上传失败图\]/);
    assert.match(serialized, /\[图片: 不存在的图\]/);
    assert.match(serialized, /\[图片: 非图片文件\]/);
    assert.match(serialized, /\[图片: 代码块里的图\]/);
  });

  it("v2.4: per-card error resilience in handover() — one failed live card never aborts other pinned cards or directory card", async () => {
    const cfgDir = join(rootDir, "v24-resilient");
    const fake = createFakeGateway();
    fake.setSendCardHook((_chatId, card) => {
      const serialized = JSON.stringify(card);
      if (!serialized.includes("全部对话目录") && serialized.includes("Broken Pinned")) {
        throw new Error("Feishu send card failed (code 230099) (HTTP 400): simulated bad card");
      }
    });

    const convs: AgyConversation[] = [
      {
        conversationId: "res-p1",
        title: "Healthy Pinned 1",
        running: false,
        updateTime: "2026-12-17T10:00:00Z",
        pinned: true,
        archived: false,
      },
      {
        conversationId: "res-p2",
        title: "Broken Pinned",
        running: false,
        updateTime: "2026-12-17T09:50:00Z",
        pinned: true,
        archived: false,
      },
      {
        conversationId: "res-p3",
        title: "Healthy Pinned 3",
        running: false,
        updateTime: "2026-12-17T09:40:00Z",
        pinned: true,
        archived: false,
      },
    ];
    const agyClient: AgyClient = {
      listConversations: async () => convs,
      listPinnedConversations: async () => convs.filter(c => c.pinned && !c.archived),
      getConversation: async id => convs.find(c => c.conversationId === id),
      createConversation: async () => ({
        conversationId: "new",
        title: "new",
        running: false,
        pinned: false,
        archived: false,
      }),
      sendUserMessage: async () => {},
    };

    const config = {
      ...loadConfigSync(cfgDir),
      appId: "cli_test001",
      appSecret: "secret",
      allowedOpenIds: ["ou_owner1"],
      relayChatId: "oc_p2p_resilient",
    };
    const stateStore = new StateStore(config.statePath);
    const engine = new RelayEngine({
      config,
      stateStore,
      gateway: fake.gateway,
      agyClient,
      dataDir,
      log: () => {},
    });

    const summary = await engine.handover();
    assert.equal(summary.active, true);
    assert.equal(summary.pinnedCount, 3);
    assert.equal(summary.createdCards, 2);
    assert.equal(summary.failedCards, 1);
    assert.equal(summary.directoryAction, "created");
    assert.ok(summary.directoryCardMessageId);

    assert.ok(stateStore.findByConversationId("res-p1")?.hasLiveCard);
    assert.equal(stateStore.findByConversationId("res-p2"), undefined);
    assert.ok(stateStore.findByConversationId("res-p3")?.hasLiveCard);
    assert.equal(stateStore.getDirectoryCard()?.messageId, summary.directoryCardMessageId);
  });

  it("v2.4: /reset clears stale mappings & directory card, keeps pairing/active, re-emits fresh pinned live + directory cards, and reacts Get -> DONE", async () => {
    const cfgDir = join(rootDir, "v24-reset");
    const fake = createFakeGateway();
    const convs: AgyConversation[] = [
      {
        conversationId: "rst-p1",
        title: "Reset Pinned 1",
        running: false,
        updateTime: "2026-12-17T10:00:00Z",
        pinned: true,
        archived: false,
      },
      {
        conversationId: "rst-p2",
        title: "Reset Pinned 2",
        running: true,
        updateTime: "2026-12-17T09:50:00Z",
        pinned: true,
        archived: false,
      },
    ];
    const agyClient: AgyClient = {
      listConversations: async () => convs,
      listPinnedConversations: async () => convs.filter(c => c.pinned && !c.archived),
      getConversation: async id => convs.find(c => c.conversationId === id),
      createConversation: async () => ({
        conversationId: "new",
        title: "new",
        running: false,
        pinned: false,
        archived: false,
      }),
      sendUserMessage: async () => {},
    };

    const config = {
      ...loadConfigSync(cfgDir),
      appId: "cli_test001",
      appSecret: "secret",
      allowedOpenIds: ["ou_owner1"],
      relayChatId: "oc_p2p_reset",
    };
    const stateStore = new StateStore(config.statePath);
    // Pre-populate stale state from before user cleared chat history.
    await stateStore.setActive(true);
    await stateStore.setDirectoryCard("oc_p2p_reset", "om_stale_dir");
    await stateStore.rebindLiveCard("rst-p1", "oc_p2p_reset", "om_stale_p1", undefined, {
      title: "Old Title",
      pinned: true,
      feishuPinned: true,
      hasLiveCard: true,
      status: "idle",
    });
    await stateStore.rebindLiveCard("rst-old-deleted", "oc_p2p_reset", "om_stale_deleted", undefined, {
      title: "Deleted Conv",
      pinned: false,
      hasLiveCard: true,
      status: "idle",
    });

    const engine = new RelayEngine({
      config,
      stateStore,
      gateway: fake.gateway,
      agyClient,
      dataDir,
      log: () => {},
    });

    const resetMsg: IncomingMessage = {
      eventId: "evt_reset_1",
      messageId: "om_userreset1",
      rootId: "om_userreset1",
      openId: "ou_owner1",
      chatId: "oc_p2p_reset",
      text: "/reset",
      group: false,
      mentionedBot: false,
      mentionedOther: false,
    };
    await engine.handleIncomingMessage(resetMsg);
    await engine.waitForIdle();

    // Pairing & active preserved.
    assert.equal(engine.isPaired(), true);
    assert.equal(engine.getConfig().relayChatId, "oc_p2p_reset");
    assert.deepEqual(engine.getConfig().allowedOpenIds, ["ou_owner1"]);
    assert.equal(stateStore.isActive(), true);

    // Stale deleted mapping removed; fresh live cards + fresh directory card created & pinned!
    assert.equal(stateStore.findByConversationId("rst-old-deleted"), undefined);
    const p1 = stateStore.findByConversationId("rst-p1")!;
    const p2 = stateStore.findByConversationId("rst-p2")!;
    const dir = stateStore.getDirectoryCard()!;
    assert.notEqual(p1.threadRootId, "om_stale_p1");
    assert.notEqual(dir.messageId, "om_stale_dir");
    assert.equal(p1.feishuPinned, true);
    assert.equal(p2.feishuPinned, true);
    assert.ok(fake.pins.includes(p1.threadRootId));
    assert.ok(fake.pins.includes(p2.threadRootId));
    assert.ok(fake.pins.includes(dir.messageId));

    // Zero patch calls on stale deleted card IDs.
    assert.equal(fake.patchedCards.length, 0);

    // Reactions on /reset message: Get -> DONE.
    const msgReactions = fake.reactions.filter(r => r.messageId === "om_userreset1" && r.op === "add").map(r => r.value);
    assert.deepEqual(msgReactions, ["Get", "DONE"]);
  });

  it("v2.5: uploads desktop user uploaded images during syncTranscriptEntries and patches compact 1-line live cards with real model metadata", async () => {
    const cfgDir = join(rootDir, "v25-desktop-img-model");
    const uploadDir = join(rootDir, "v25-user-uploaded");
    await mkdir(uploadDir, { recursive: true });
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const desktopImg1 = join(uploadDir, "media_desktop_1.png");
    const desktopImg2 = join(uploadDir, "media_desktop_2.png");
    await writeFile(desktopImg1, pngBytes);
    await writeFile(desktopImg2, pngBytes);

    const fake = createFakeGateway();
    fake.setUploadImageHandler(async filePath => {
      if (filePath === desktopImg1) return "img_v3_desktop_u1";
      if (filePath === desktopImg2) return "img_v3_desktop_u2";
      return undefined;
    });

    const convs: AgyConversation[] = [
      {
        conversationId: "v25-conv-1",
        title: "Compact Model Card",
        running: false,
        updateTime: "2026-12-17T09:19:00Z",
        pinned: true,
        archived: false,
      },
    ];
    const agyClient: AgyClient = {
      listConversations: async () => convs,
      listPinnedConversations: async () => convs.filter(c => c.pinned && !c.archived),
      getConversation: async id => convs.find(c => c.conversationId === id),
      createConversation: async () => ({
        conversationId: "new",
        title: "new",
        running: false,
        pinned: false,
        archived: false,
      }),
      sendUserMessage: async () => {},
    };

    const config = {
      ...loadConfigSync(cfgDir),
      appId: "cli_test001",
      appSecret: "secret",
      allowedOpenIds: ["ou_owner1"],
      relayChatId: "oc_p2p_v25",
    };
    const stateStore = new StateStore(config.statePath);
    // Pre-existing live card from v2.4 (no modelName stored yet).
    await stateStore.rebindLiveCard("v25-conv-1", "oc_p2p_v25", "om_existing_v24", undefined, {
      title: "Compact Model Card",
      pinned: true,
      feishuPinned: true,
      hasLiveCard: true,
      status: "idle",
      lastSyncedStep: 1,
    });

    // Transcript already has a PLANNER_RESPONSE with model=gemini-4-neon-high at step 1.
    const transcriptPath = await writeTranscript("v25-conv-1", [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>Initial prompt</USER_REQUEST>",
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon-high",
        content: "Initial reply",
      },
    ]);

    const engine = new RelayEngine({
      config,
      stateStore,
      gateway: fake.gateway,
      agyClient,
      dataDir,
      log: () => {},
    });

    // 1. Handover patches existing live card in-place with real model extracted from transcript.jsonl (ZERO new cards!).
    const summary = await engine.handover();
    assert.equal(summary.createdCards, 0);
    assert.equal(summary.patchedCards, 1);
    assert.equal(stateStore.findByConversationId("v25-conv-1")?.modelName, "gemini-4-neon-high");

    const patchedHandover = fake.lastPatched("om_existing_v24")!.card as {
      config: { summary: { content: string } };
      header: { template: string; title: { content: string } };
      body: { elements: Array<{ tag: string; content: string }> };
    };
    assert.equal(patchedHandover.header.template, "green");
    assert.equal(patchedHandover.header.title.content, "Compact Model Card");
    assert.equal(patchedHandover.config.summary.content, "Compact Model Card · 🟢 空闲");
    assert.equal(patchedHandover.body.elements.length, 1);
    assert.match(patchedHandover.body.elements[0].content, /^🟢 空闲 · 📌 置顶 · Gemini 4 Neon \(High\) · 更新 \d{2}:\d{2}$/);
    assert.doesNotMatch(JSON.stringify(patchedHandover), /最新回复摘录|在本卡片下回复/);

    // 2. Desktop user sends a new message with 2 real uploaded images -> PreInvocation mirrors card with native { tag: 'img' } blocks!
    await writeTranscript("v25-conv-1", [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>Initial prompt</USER_REQUEST>",
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon-high",
        content: "Initial reply",
      },
      {
        step_index: 2,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: [
          "<ADDITIONAL_METADATA>",
          "The user has uploaded 2 image(s):",
          `- ${desktopImg1}`,
          `- ${desktopImg2}`,
          "</ADDITIONAL_METADATA>",
          "<USER_REQUEST>Look at both screenshots</USER_REQUEST>",
        ].join("\n"),
      },
    ]);

    await engine.handlePreInvocationHook({
      conversationId: "v25-conv-1",
      transcriptPath,
      lastUserInput: "Look at both screenshots",
      modelName: "gemini-4-neon-xhigh",
    });

    assert.equal(stateStore.findByConversationId("v25-conv-1")?.modelName, "gemini-4-neon-xhigh");
    const patchedPre = fake.lastPatched("om_existing_v24")!.card as {
      config: { summary: { content: string } };
      header: { template: string; title: { content: string } };
      body: { elements: Array<{ content: string }> };
    };
    assert.equal(patchedPre.header.template, "blue");
    assert.equal(patchedPre.header.title.content, "Compact Model Card");
    assert.equal(patchedPre.config.summary.content, "Compact Model Card · 🔵 运行中");
    assert.match(patchedPre.body.elements[0].content, /^🔵 运行中 · 📌 置顶 · Gemini 4 Neon \(XHigh\) · 更新 \d{2}:\d{2}$/);

    const threadReplies = fake.cardReplies.filter(r => r.rootId === "om_existing_v24");
    assert.equal(threadReplies.length, 1);
    const desktopUserCard = threadReplies[0].card as {
      body: {
        elements: Array<{
          tag: string;
          content?: string;
          img_key?: string;
          preview?: boolean;
          alt?: { tag: string; content: string };
        }>;
      };
    };
    assert.deepEqual(desktopUserCard.body.elements, [
      { tag: "markdown", content: "💻 **你在桌面端**" },
      { tag: "markdown", content: "Look at both screenshots" },
      {
        tag: "img",
        img_key: "img_v3_desktop_u1",
        preview: true,
        alt: { tag: "plain_text", content: "桌面端图片" },
      },
      {
        tag: "img",
        img_key: "img_v3_desktop_u2",
        preview: true,
        alt: { tag: "plain_text", content: "桌面端图片" },
      },
    ]);
    assert.deepEqual(fake.uploadedFiles, [desktopImg1, desktopImg2]);

    // 3. Stop hook with error appends concise ⚠️ error line on the red live card.
    await engine.handleStopHook({
      conversationId: "v25-conv-1",
      fullyIdle: true,
      error: "Rate limit reached",
      modelName: "gemini-4-neon-xhigh",
      transcriptPath,
    });
    const patchedError = fake.lastPatched("om_existing_v24")!.card as {
      config: { summary: { content: string } };
      header: { template: string; title: { content: string } };
      body: { elements: Array<{ content: string }> };
    };
    assert.equal(patchedError.header.template, "red");
    assert.equal(patchedError.header.title.content, "Compact Model Card");
    assert.equal(patchedError.config.summary.content, "Compact Model Card · 🔴 执行异常");
    assert.match(patchedError.body.elements[0].content, /^🔴 执行异常 · 📌 置顶 · Gemini 4 Neon \(XHigh\) · 更新 \d{2}:\d{2}\n⚠️ Rate limit reached$/);
  });

  it("v2.6: periodic sync self-heals missed turns, recovers stuck running status to idle, and completes stale pending reactions without duplication", async () => {
    const cfgDir = join(rootDir, "v26-self-heal");
    const fake = createFakeGateway();

    const convs: AgyConversation[] = [
      {
        conversationId: "heal-conv-1",
        title: "Stuck Giant Conv",
        running: false,
        updateTime: "2026-12-18T10:15:00Z",
        pinned: true,
        archived: false,
      },
      {
        conversationId: "heal-conv-main",
        title: "Main Box Conv",
        running: false,
        updateTime: "2026-12-18T10:16:00Z",
        pinned: false,
        archived: false,
      },
    ];

    const agyClient: AgyClient = {
      listConversations: async () => convs,
      listPinnedConversations: async () => convs.filter(c => c.pinned && !c.archived),
      getConversation: async id => convs.find(c => c.conversationId === id),
      createConversation: async () => ({
        conversationId: "new",
        title: "new",
        running: false,
        pinned: false,
        archived: false,
      }),
      sendUserMessage: async () => {},
    };

    const config = {
      ...loadConfigSync(cfgDir),
      appId: "cli_test001",
      appSecret: "secret",
      allowedOpenIds: ["ou_owner1"],
      relayChatId: "oc_p2p_heal",
    };
    const stateStore = new StateStore(config.statePath);
    await stateStore.setActive(true);
    await stateStore.setDirectoryCard("oc_p2p_heal", "om_dir_heal");

    // 1. Live-card conversation stuck in running with a missed reply (step 2) and a stale pendingMessageId.
    await stateStore.rebindLiveCard("heal-conv-1", "oc_p2p_heal", "om_liveheal1", undefined, {
      title: "Stuck Giant Conv",
      pinned: true,
      feishuPinned: true,
      hasLiveCard: true,
      status: "running",
      modelName: "gemini-4-neon-high",
      lastSyncedStep: 1,
      lastUpdatedAt: "2026-12-18T10:10:00Z",
    });
    await stateStore.recordPendingMessage("heal-conv-1", "om_userpending1");

    // 2. Main-chatbox conversation (hasLiveCard=false) stuck in running with a missed first reply.
    await stateStore.upsertMapping({
      conversationId: "heal-conv-main",
      threadRootId: "om_mainroot2",
      chatId: "oc_p2p_heal",
      title: "Main Box Conv",
      pinned: false,
      hasLiveCard: false,
      status: "running",
      pendingMessageIds: ["om_mainroot2"],
      lastUpdatedAt: "2026-12-18T10:10:00Z",
    });

    await writeTranscript("heal-conv-1", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>Old turn</USER_REQUEST>" },
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", content: "Old reply" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", model: "gemini-4-neon-xhigh", content: "Recovered missed reply after hook timeout!" },
    ]);
    await writeTranscript("heal-conv-main", [
      { step_index: 0, source: "MODEL", type: "PLANNER_RESPONSE", model: "claude-opus-5-5-high", content: "Recovered main-box reply!" },
    ]);

    const engine = new RelayEngine({
      config,
      stateStore,
      gateway: fake.gateway,
      agyClient,
      dataDir,
      log: () => {},
    });

    // First periodic sync tick: backfills both missed turns, heals stuck running -> idle, completes pending reactions!
    const syncRes = await engine.syncPinnedAndDirectoryIfChanged();
    await engine.waitForIdle();

    assert.equal(syncRes.skipped, undefined);
    assert.equal(syncRes.backfilledEntries, 2);
    assert.equal(syncRes.healedStuckCount, 2);
    assert.equal(syncRes.patchedCards, 1);

    // Missed replies delivered into their respective threads.
    assert.equal(fake.cardReplies.length, 2);
    const reply1 = fake.cardReplies.find(r => r.rootId === "om_liveheal1");
    const reply2 = fake.cardReplies.find(r => r.rootId === "om_mainroot2");
    assert.ok(reply1 && JSON.stringify(reply1.card).includes("Recovered missed reply after hook timeout!"));
    assert.ok(reply2 && JSON.stringify(reply2.card).includes("Recovered main-box reply!"));

    // Live card patched from running -> idle with updated model.
    const patchedLive = fake.lastPatched("om_liveheal1")!.card as {
      header: { template: string };
      body: { elements: Array<{ content: string }> };
    };
    assert.equal(patchedLive.header.template, "green");
    assert.match(patchedLive.body.elements[0].content, /Gemini 4 Neon \(XHigh\)/);

    // State updated: both idle, pendingMessageIds cleared, lastSyncedStep advanced.
    const m1 = stateStore.findByConversationId("heal-conv-1")!;
    const m2 = stateStore.findByConversationId("heal-conv-main")!;
    assert.equal(m1.status, "idle");
    assert.equal(m1.lastSyncedStep, 2);
    assert.equal(m1.pendingMessageIds, undefined);
    assert.equal(m2.status, "idle");
    assert.equal(m2.lastSyncedStep, 0);
    assert.equal(m2.pendingMessageIds, undefined);

    // Pending message reactions completed with DONE!
    assert.ok(fake.reactions.some(r => r.messageId === "om_userpending1" && r.op === "add" && r.value === "DONE"));
    assert.ok(fake.reactions.some(r => r.messageId === "om_mainroot2" && r.op === "add" && r.value === "DONE"));

    // Second tick is completely idempotent: zero duplicate messages, zero extra heals!
    const secondRes = await engine.syncPinnedAndDirectoryIfChanged();
    assert.equal(secondRes.backfilledEntries, 0);
    assert.equal(secondRes.healedStuckCount, 0);
    assert.equal(secondRes.patchedCards, 0);
    assert.equal(fake.cardReplies.length, 2);
  });

  it("v2.6.1: stalled decorative APIs (addReaction, patchCard) never block Thread follow-up or main-box conversation delivery (< 100ms)", async () => {
    const cfgDir = join(rootDir, "v261-decorative-stall");
    const fake = createFakeGateway();

    let releaseReactionStall!: () => void;
    const reactionStallGate = new Promise<void>(resolve => {
      releaseReactionStall = resolve;
    });
    let releasePatchStall!: () => void;
    const patchStallGate = new Promise<void>(resolve => {
      releasePatchStall = resolve;
    });
    fake.setAddReactionHook(async () => {
      await reactionStallGate;
    });
    fake.setPatchCardHook(async () => {
      await patchStallGate;
    });

    const sentPrompts: Array<{ conversationId: string; content: string }> = [];
    const createdPrompts: CreateConversationOptions[] = [];
    const agyClient: AgyClient = {
      listConversations: async () => [],
      listPinnedConversations: async () => [],
      getConversation: async () => undefined,
      createConversation: async opts => {
        createdPrompts.push(opts);
        return {
          conversationId: "conv-fast-main",
          title: "Fast Main Conv",
          running: true,
          pinned: false,
          archived: false,
        };
      },
      sendUserMessage: async (conversationId, content) => {
        sentPrompts.push({ conversationId, content });
      },
    };

    const config = {
      ...loadConfigSync(cfgDir),
      appId: "cli_test001",
      appSecret: "secret",
      allowedOpenIds: ["ou_owner1"],
      relayChatId: "oc_p2pstall",
    };
    const stateStore = new StateStore(config.statePath);
    await stateStore.setActive(true);
    await stateStore.setDirectoryCard("oc_p2pstall", "om_dirstall");
    await stateStore.rebindLiveCard("conv-stall-thread", "oc_p2pstall", "om_livestall", undefined, {
      title: "Stall Proof Conv",
      pinned: true,
      hasLiveCard: true,
      status: "idle",
    });

    const engine = new RelayEngine({
      config,
      stateStore,
      gateway: fake.gateway,
      agyClient,
      dataDir,
      log: () => {},
    });

    // 1. Thread follow-up must deliver to Antigravity in < 100ms even while addReaction & patchCard hang indefinitely.
    const tThread0 = performance.now();
    await engine.handleIncomingMessage({
      eventId: "evt_stall_thread",
      messageId: "om_stallu1",
      rootId: "om_livestall",
      openId: "ou_owner1",
      chatId: "oc_p2pstall",
      text: "Deliver immediately despite stalled Feishu UI",
      group: false,
      mentionedBot: false,
      mentionedOther: false,
    });
    const threadElapsedMs = performance.now() - tThread0;
    assert.ok(threadElapsedMs < 100, `Expected thread delivery < 100ms, got ${threadElapsedMs.toFixed(1)}ms`);
    assert.equal(sentPrompts.length, 1);
    assert.equal(sentPrompts[0].conversationId, "conv-stall-thread");
    assert.equal(stateStore.findByConversationId("conv-stall-thread")?.status, "running");

    // 2. Main-box new conversation must also deliver in < 100ms while reactions & directory patch hang.
    const tMain0 = performance.now();
    await engine.handleIncomingMessage({
      eventId: "evt_stall_main",
      messageId: "om_stallmain1",
      rootId: "om_stallmain1",
      openId: "ou_owner1",
      chatId: "oc_p2pstall",
      text: "Create new conversation immediately",
      group: false,
      mentionedBot: false,
      mentionedOther: false,
    });
    const mainElapsedMs = performance.now() - tMain0;
    assert.ok(mainElapsedMs < 100, `Expected main-box creation < 100ms, got ${mainElapsedMs.toFixed(1)}ms`);
    assert.equal(createdPrompts.length, 1);
    assert.equal(stateStore.findByConversationId("conv-fast-main")?.threadRootId, "om_stallmain1");

    // 3. If Stop arrives while reactions for om_stallu1 are still stalled on Get, queued OnIt is skipped!
    releasePatchStall();
    const stallTranscript = await writeTranscript("conv-stall-thread", [
      { step_index: 0, source: "MODEL", type: "PLANNER_RESPONSE", content: "Fast reply!" },
    ]);
    await engine.handleStopHook({
      conversationId: "conv-stall-thread",
      fullyIdle: true,
      transcriptPath: stallTranscript,
    });

    // Release the stalled reaction API and drain cleanly.
    releaseReactionStall();
    await engine.waitForIdle();

    const u1Added = fake.reactions.filter(r => r.messageId === "om_stallu1" && r.op === "add").map(r => r.value);
    assert.ok(u1Added.includes("DONE"), `Expected DONE reaction, got ${JSON.stringify(u1Added)}`);
    assert.equal(u1Added.includes("OnIt"), false, `Expected queued OnIt to be skipped, got ${JSON.stringify(u1Added)}`);
  });

  it("v2.6.1: patchCard timeout/failure is isolated in PreInvocation and Stop hooks without aborting transcript sync or pending reaction completion", async () => {
    const cfgDir = join(rootDir, "v261-patch-isolation");
    const fake = createFakeGateway();
    fake.setPatchCardHook(async () => {
      throw Object.assign(new Error("timeout of 5000ms exceeded"), { code: "ECONNABORTED" });
    });

    const conv: AgyConversation = {
      conversationId: "conv-patch-iso",
      title: "Patch Isolation Conv",
      running: false,
      updateTime: "2026-12-18T12:00:00Z",
      pinned: true,
      archived: false,
    };
    const agyClient: AgyClient = {
      listConversations: async () => [conv],
      listPinnedConversations: async () => [conv],
      getConversation: async id => (id === conv.conversationId ? conv : undefined),
      createConversation: async () => conv,
      sendUserMessage: async () => {},
    };

    const config = {
      ...loadConfigSync(cfgDir),
      appId: "cli_test001",
      appSecret: "secret",
      allowedOpenIds: ["ou_owner1"],
      relayChatId: "oc_p2piso",
    };
    const stateStore = new StateStore(config.statePath);
    await stateStore.setActive(true);
    await stateStore.setDirectoryCard("oc_p2piso", "om_diriso");
    await stateStore.rebindLiveCard("conv-patch-iso", "oc_p2piso", "om_liveiso", undefined, {
      title: "Patch Isolation Conv",
      pinned: true,
      hasLiveCard: true,
      status: "idle",
    });
    await stateStore.recordPendingMessage("conv-patch-iso", "om_pendingiso1");

    const logs: string[] = [];
    const engine = new RelayEngine({
      config,
      stateStore,
      gateway: fake.gateway,
      agyClient,
      dataDir,
      log: msg => logs.push(msg),
    });

    // 1. PreInvocation: patchCard fails, yet syncTranscriptEntries STILL runs and mirrors desktop user message.
    const transcriptPath = await writeTranscript("conv-patch-iso", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>Desktop prompt under patch timeout</USER_REQUEST>" },
    ]);
    const preRes = await engine.handlePreInvocationHook({
      conversationId: "conv-patch-iso",
      transcriptPath,
      lastUserInput: "Desktop prompt under patch timeout",
    });
    assert.equal(preRes.updated, true);
    assert.equal(fake.cardReplies.length, 1);
    assert.match(JSON.stringify(fake.cardReplies[0].card), /Desktop prompt under patch timeout/);
    assert.ok(logs.some(l => l.includes("PreInvocation")));

    // 2. Stop: patchCard fails, yet reply is still pushed, pendingMessageIds are consumed, and DONE reaction is added!
    await writeTranscript("conv-patch-iso", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>Desktop prompt under patch timeout</USER_REQUEST>" },
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "Reply delivered despite patchCard timeout!" },
    ]);
    const stopRes = await engine.handleStopHook({
      conversationId: "conv-patch-iso",
      fullyIdle: true,
      transcriptPath,
    });
    await engine.waitForIdle();

    assert.equal(stopRes.pushed, true);
    assert.equal(fake.cardReplies.length, 2);
    assert.match(JSON.stringify(fake.cardReplies[1].card), /Reply delivered despite patchCard timeout!/);
    assert.equal(stateStore.findByConversationId("conv-patch-iso")?.pendingMessageIds, undefined);
    assert.ok(fake.reactions.some(r => r.messageId === "om_pendingiso1" && r.op === "add" && r.value === "DONE"));
    assert.ok(logs.some(l => l.includes("in Stop")));
  });

  it("v2.6.2: parent IDLE with active subagents stays running (等子任务 (N)), preserves pendingMessageIds, and transitions cleanly to idle once subagents finish", async () => {
    const cfgDir = join(rootDir, "v262-subagents");
    const fake = createFakeGateway();

    const conv: AgyConversation = {
      conversationId: "conv-parent-sub",
      title: "auth-token-refactor",
      running: false,
      runState: "RUN_STATE_IDLE",
      updateTime: "2026-12-18T12:00:00Z",
      pinned: true,
      archived: false,
    };
    let activeChildren = 3;
    const childQueryIds: string[] = [];
    const agyClient: AgyClient = {
      listConversations: async () => [{ ...conv }],
      listPinnedConversations: async () => [{ ...conv }],
      getConversation: async id => (id === conv.conversationId ? { ...conv } : undefined),
      countActiveChildConversations: async parentId => {
        childQueryIds.push(parentId);
        return parentId === conv.conversationId ? activeChildren : 0;
      },
      createConversation: async () => ({ ...conv }),
      sendUserMessage: async () => {},
    };

    const config = {
      ...loadConfigSync(cfgDir),
      appId: "cli_test001",
      appSecret: "secret",
      allowedOpenIds: ["ou_owner1"],
      relayChatId: "oc_p2psub",
    };
    const stateStore = new StateStore(config.statePath);
    const engine = new RelayEngine({
      config,
      stateStore,
      gateway: fake.gateway,
      agyClient,
      dataDir,
      log: () => {},
    });

    // 1. Handover opens pinned card showing 🔵 等子任务 (3).
    await engine.handover();
    const mappingAfterHandover = stateStore.findByConversationId(conv.conversationId)!;
    assert.equal(mappingAfterHandover.status, "running");
    assert.equal(mappingAfterHandover.activeSubagentCount, 3);
    assert.ok(mappingAfterHandover.lastRenderedCardHash);
    const initialCard = fake.sentCards.find(c => c.messageId === mappingAfterHandover.threadRootId)!.card as {
      header: { template: string };
      body: { elements: Array<{ content: string }> };
    };
    assert.equal(initialCard.header.template, "blue");
    assert.match(initialCard.body.elements[0].content, /🔵 等子任务 \(3\)/);

    // Record a pending user message and run periodic sync while 3 subagents are still running.
    await stateStore.recordPendingMessage(conv.conversationId, "om_subpending1");
    const patchesBeforeTick1 = fake.patchedCards.length;
    const tick1 = await engine.syncPinnedAndDirectoryIfChanged();
    await engine.waitForIdle();
    assert.equal(tick1.patchedCards, 0);
    assert.equal(tick1.healedStuckCount, 0);
    assert.equal(fake.patchedCards.length, patchesBeforeTick1);
    assert.equal(stateStore.findByConversationId(conv.conversationId)?.status, "running");
    assert.deepEqual(stateStore.findByConversationId(conv.conversationId)?.pendingMessageIds, ["om_subpending1"]);
    assert.equal(fake.reactions.some(r => r.messageId === "om_subpending1" && r.value === "DONE"), false);

    // 2. Subagent count drops from 3 -> 1: live card updates to 🔵 等子任务 (1), still running & pending preserved!
    activeChildren = 1;
    const tick2 = await engine.syncPinnedAndDirectoryIfChanged();
    await engine.waitForIdle();
    assert.equal(tick2.patchedCards, 1);
    assert.equal(tick2.healedStuckCount, 0);
    const patchedOne = fake.lastPatched(mappingAfterHandover.threadRootId)!.card as {
      header: { template: string };
      body: { elements: Array<{ content: string }> };
    };
    assert.equal(patchedOne.header.template, "blue");
    assert.match(patchedOne.body.elements[0].content, /🔵 等子任务 \(1\)/);
    assert.deepEqual(stateStore.findByConversationId(conv.conversationId)?.pendingMessageIds, ["om_subpending1"]);

    // 3. All subagents finish (count -> 0): periodic sync cleanly transitions to idle and consumes pendingMessageIds!
    activeChildren = 0;
    const tick3 = await engine.syncPinnedAndDirectoryIfChanged();
    await engine.waitForIdle();
    assert.equal(tick3.patchedCards, 1);
    assert.equal(tick3.healedStuckCount, 1);
    const patchedIdle = fake.lastPatched(mappingAfterHandover.threadRootId)!.card as {
      header: { template: string };
      body: { elements: Array<{ content: string }> };
    };
    assert.equal(patchedIdle.header.template, "green");
    assert.match(patchedIdle.body.elements[0].content, /🟢 空闲/);
    assert.equal(stateStore.findByConversationId(conv.conversationId)?.status, "idle");
    assert.equal(stateStore.findByConversationId(conv.conversationId)?.activeSubagentCount, 0);
    assert.equal(stateStore.findByConversationId(conv.conversationId)?.pendingMessageIds, undefined);
    assert.ok(fake.reactions.some(r => r.messageId === "om_subpending1" && r.op === "add" && r.value === "DONE"));

    // 4. Next idle tick makes 0 Feishu card patch calls!
    const patchesAfterIdle = fake.patchedCards.length;
    const tick4 = await engine.syncPinnedAndDirectoryIfChanged();
    assert.equal(tick4.patchedCards, 0);
    assert.equal(tick4.directoryPatched, false);
    assert.equal(fake.patchedCards.length, patchesAfterIdle);
  });

  it("v2.6.2: Stop(fullyIdle: false) sets waitingForDependents and stays running across periodic syncs until Stop(fullyIdle: true) or stuck-guard", async () => {
    const cfgDir = join(rootDir, "v262-waiting-deps");
    const fake = createFakeGateway();

    const conv: AgyConversation = {
      conversationId: "conv-bg-wait",
      title: "BG Shell Wait",
      running: false,
      runState: "RUN_STATE_IDLE",
      updateTime: "2026-12-18T12:00:00Z",
      pinned: true,
      archived: false,
    };
    const agyClient: AgyClient = {
      listConversations: async () => [{ ...conv }],
      listPinnedConversations: async () => [{ ...conv }],
      getConversation: async id => (id === conv.conversationId ? { ...conv } : undefined),
      countActiveChildConversations: async () => 0,
      createConversation: async () => ({ ...conv }),
      sendUserMessage: async () => {},
    };

    const config = {
      ...loadConfigSync(cfgDir),
      appId: "cli_test001",
      appSecret: "secret",
      allowedOpenIds: ["ou_owner1"],
      relayChatId: "oc_p2pbg",
    };
    const stateStore = new StateStore(config.statePath);
    const engine = new RelayEngine({
      config,
      stateStore,
      gateway: fake.gateway,
      agyClient,
      dataDir,
      log: () => {},
    });

    await engine.handover();
    const liveCardId = stateStore.findByConversationId(conv.conversationId)!.threadRootId;
    await stateStore.recordPendingMessage(conv.conversationId, "om_bgpending1");

    const transcriptPath = await writeTranscript(conv.conversationId, [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>Run build</USER_REQUEST>" },
    ]);

    // 1. Stop(fullyIdle: false) -> waitingForDependents = true, status = running (🔵 等后台任务).
    await engine.handleStopHook({
      conversationId: conv.conversationId,
      fullyIdle: false,
      transcriptPath,
    });
    await engine.waitForIdle();

    const afterWaitStop = stateStore.findByConversationId(conv.conversationId)!;
    assert.equal(afterWaitStop.status, "running");
    assert.equal(afterWaitStop.waitingForDependents, true);
    const bgCard = fake.lastPatched(liveCardId)!.card as {
      header: { template: string };
      body: { elements: Array<{ content: string }> };
    };
    assert.equal(bgCard.header.template, "blue");
    assert.match(bgCard.body.elements[0].content, /🔵 等后台任务/);

    // 2. Periodic sync while liveConv.running=false & activeSubagents=0 keeps it running (does NOT prematurely flip to idle!).
    const patchesBeforeSync = fake.patchedCards.length;
    const syncWhileWaiting = await engine.syncPinnedAndDirectoryIfChanged();
    await engine.waitForIdle();
    assert.equal(syncWhileWaiting.patchedCards, 0);
    assert.equal(syncWhileWaiting.healedStuckCount, 0);
    assert.equal(fake.patchedCards.length, patchesBeforeSync);
    assert.equal(stateStore.findByConversationId(conv.conversationId)?.status, "running");
    assert.equal(stateStore.findByConversationId(conv.conversationId)?.waitingForDependents, true);

    // 3. Stop(fullyIdle: true) clears waitingForDependents and transitions to idle.
    await writeTranscript(conv.conversationId, [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>Run build</USER_REQUEST>" },
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "Build done!" },
    ]);
    await engine.handleStopHook({
      conversationId: conv.conversationId,
      fullyIdle: true,
      transcriptPath,
    });
    await engine.waitForIdle();

    const afterDoneStop = stateStore.findByConversationId(conv.conversationId)!;
    assert.equal(afterDoneStop.status, "idle");
    assert.equal(afterDoneStop.waitingForDependents, false);
    const doneCard = fake.lastPatched(liveCardId)!.card as {
      header: { template: string };
      body: { elements: Array<{ content: string }> };
    };
    assert.equal(doneCard.header.template, "green");
    assert.match(doneCard.body.elements[0].content, /🟢 空闲/);

    // 4. Stuck-guard: if waitingForDependents is stuck true and liveConv.updateTime advances past lastUpdatedAt -> clears it!
    await stateStore.updateConversationMeta(conv.conversationId, {
      status: "running",
      waitingForDependents: true,
      lastUpdatedAt: "2026-12-18T12:00:00Z",
    });
    conv.updateTime = "2026-12-18T12:05:00Z";
    const guardTick = await engine.syncPinnedAndDirectoryIfChanged();
    await engine.waitForIdle();
    assert.equal(guardTick.healedStuckCount, 1);
    assert.equal(stateStore.findByConversationId(conv.conversationId)?.status, "idle");
    assert.equal(stateStore.findByConversationId(conv.conversationId)?.waitingForDependents, false);
  });

  it("v2.6.2: stale live card self-heals on next periodic sync after transient patchCard failure in Stop hook", async () => {
    const cfgDir = join(rootDir, "v262-self-heal-live");
    const fake = createFakeGateway();

    const conv: AgyConversation = {
      conversationId: "conv-heal-hash",
      title: "Self Heal Card",
      running: false,
      runState: "RUN_STATE_IDLE",
      updateTime: "2026-12-18T12:00:00Z",
      pinned: true,
      archived: false,
    };
    const agyClient: AgyClient = {
      listConversations: async () => [{ ...conv }],
      listPinnedConversations: async () => [{ ...conv }],
      getConversation: async id => (id === conv.conversationId ? { ...conv } : undefined),
      createConversation: async () => ({ ...conv }),
      sendUserMessage: async () => {},
    };

    const config = {
      ...loadConfigSync(cfgDir),
      appId: "cli_test001",
      appSecret: "secret",
      allowedOpenIds: ["ou_owner1"],
      relayChatId: "oc_p2phealhash",
    };
    const stateStore = new StateStore(config.statePath);
    const engine = new RelayEngine({
      config,
      stateStore,
      gateway: fake.gateway,
      agyClient,
      dataDir,
      log: () => {},
    });

    // 1. Handover creates card (idle), then PreInvocation patches card to running and records running hash.
    await engine.handover();
    const liveCardId = stateStore.findByConversationId(conv.conversationId)!.threadRootId;
    const transcriptPath = await writeTranscript(conv.conversationId, [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>Do work</USER_REQUEST>" },
    ]);
    await engine.handlePreInvocationHook({
      conversationId: conv.conversationId,
      transcriptPath,
      lastUserInput: "Do work",
    });
    await engine.waitForIdle();

    const runningHash = stateStore.findByConversationId(conv.conversationId)!.lastRenderedCardHash;
    assert.ok(runningHash);
    assert.equal((fake.lastPatched(liveCardId)!.card as { header: { template: string } }).header.template, "blue");

    // 2. Fail patchCard during Stop hook: state.json moves to idle, but lastRenderedCardHash MUST NOT change!
    let failLivePatch = true;
    fake.setPatchCardHook(async messageId => {
      if (failLivePatch && messageId === liveCardId) {
        throw Object.assign(new Error("timeout of 5000ms exceeded"), { code: "ECONNABORTED" });
      }
    });
    await writeTranscript(conv.conversationId, [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>Do work</USER_REQUEST>" },
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "All done!" },
    ]);
    await engine.handleStopHook({
      conversationId: conv.conversationId,
      fullyIdle: true,
      transcriptPath,
    });
    await engine.waitForIdle();

    const afterFailedStop = stateStore.findByConversationId(conv.conversationId)!;
    assert.equal(afterFailedStop.status, "idle");
    assert.equal(afterFailedStop.lastRenderedCardHash, runningHash, "lastRenderedCardHash must remain stale running hash on failed patchCard");

    // 3. Restore patchCard: next periodic sync detects desiredCardHash !== lastRenderedCardHash and retries!
    failLivePatch = false;
    const healTick = await engine.syncPinnedAndDirectoryIfChanged();
    await engine.waitForIdle();
    assert.equal(healTick.patchedCards, 1);
    const healedCard = fake.lastPatched(liveCardId)!.card as { header: { template: string } };
    assert.equal(healedCard.header.template, "green");
    const healedHash = stateStore.findByConversationId(conv.conversationId)!.lastRenderedCardHash;
    assert.ok(healedHash && healedHash !== runningHash);

    // 4. Following periodic sync makes 0 patchCard calls!
    const patchesBeforeSteady = fake.patchedCards.length;
    const steadyTick = await engine.syncPinnedAndDirectoryIfChanged();
    assert.equal(steadyTick.patchedCards, 0);
    assert.equal(steadyTick.directoryPatched, false);
    assert.equal(fake.patchedCards.length, patchesBeforeSteady);
  });

  it("v2.6.2: directory card self-heals on next periodic sync after transient patchCard failure", async () => {
    const cfgDir = join(rootDir, "v262-self-heal-dir");
    const fake = createFakeGateway();

    const conv: AgyConversation = {
      conversationId: "conv-dir-heal",
      title: "Dir Heal Conv",
      running: false,
      runState: "RUN_STATE_IDLE",
      updateTime: "2026-12-18T12:00:00Z",
      pinned: true,
      archived: false,
    };
    const agyClient: AgyClient = {
      listConversations: async () => [{ ...conv }],
      listPinnedConversations: async () => [{ ...conv }],
      getConversation: async id => (id === conv.conversationId ? { ...conv } : undefined),
      createConversation: async () => ({ ...conv }),
      sendUserMessage: async () => {},
    };

    const config = {
      ...loadConfigSync(cfgDir),
      appId: "cli_test001",
      appSecret: "secret",
      allowedOpenIds: ["ou_owner1"],
      relayChatId: "oc_p2pdirheal",
    };
    const stateStore = new StateStore(config.statePath);
    const engine = new RelayEngine({
      config,
      stateStore,
      gateway: fake.gateway,
      agyClient,
      dataDir,
      log: () => {},
    });

    await engine.handover();
    const dirCardId = stateStore.getDirectoryCard()!.messageId;

    // 1. Title changes, but directory patchCard fails transiently on tick 1.
    conv.title = "Dir Heal Conv Renamed";
    let failDirPatch = true;
    fake.setPatchCardHook(async messageId => {
      if (failDirPatch && messageId === dirCardId) {
        throw Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" });
      }
    });

    const tick1 = await engine.syncPinnedAndDirectoryIfChanged();
    assert.equal(tick1.directoryPatched, false);
    assert.equal(tick1.patchedCards, 1); // Live card succeeded even while dir card failed.

    // 2. Network recovers: tick 2 retries directory card patch because lastDirectoryFingerprint was NOT updated on failure!
    failDirPatch = false;
    const tick2 = await engine.syncPinnedAndDirectoryIfChanged();
    assert.equal(tick2.directoryPatched, true);
    assert.equal(tick2.patchedCards, 0); // Live card already up-to-date.
    assert.match(JSON.stringify(fake.lastPatched(dirCardId)!.card), /Dir Heal Conv Renamed/);

    // 3. Tick 3: steady state -> 0 patches!
    const patchesBeforeTick3 = fake.patchedCards.length;
    const tick3 = await engine.syncPinnedAndDirectoryIfChanged();
    assert.equal(tick3.directoryPatched, false);
    assert.equal(tick3.patchedCards, 0);
    assert.equal(fake.patchedCards.length, patchesBeforeTick3);
  });

  it("v2.7.0: eliminates per-turn Feishu API amplification (0 directory patches, 0 duplicate PreInvocation live patches, 0 reaction retries on error)", async () => {
    const cfgDir = join(rootDir, "v270-amplification");
    const sdkCalls: Array<{ op: string; target?: string; emoji?: string }> = [];
    let msgCounter = 1;
    let failOnItReaction = false;

    const mockClient = {
      im: {
        v1: {
          message: {
            create: async () => {
              const id = `om_amp_${msgCounter++}`;
              sdkCalls.push({ op: "sendCard", target: id });
              return { code: 0, data: { message_id: id } };
            },
            patch: async (payload: { path?: { message_id?: string } }) => {
              sdkCalls.push({ op: "patchCard", target: payload.path?.message_id });
              return { code: 0 };
            },
            reply: async (payload: { path?: { message_id?: string } }) => {
              const id = `om_reply_${msgCounter++}`;
              sdkCalls.push({ op: "replyCard", target: payload.path?.message_id });
              return { code: 0, data: { message_id: id } };
            },
          },
          pin: {
            create: async (payload: { data?: { message_id?: string } }) => {
              sdkCalls.push({ op: "pin", target: payload.data?.message_id });
              return { code: 0 };
            },
            delete: async (payload: { path?: { message_id?: string } }) => {
              sdkCalls.push({ op: "unpin", target: payload.path?.message_id });
              return { code: 0 };
            },
          },
          messageReaction: {
            create: async (payload: { path?: { message_id?: string }; data?: { reaction_type?: { emoji_type?: string } } }) => {
              const emoji = payload.data?.reaction_type?.emoji_type;
              sdkCalls.push({ op: "addReaction", target: payload.path?.message_id, emoji });
              if (failOnItReaction && emoji === "OnIt") {
                throw Object.assign(new Error("timeout of 6000ms exceeded"), { code: "ECONNABORTED" });
              }
              return { code: 0, data: { reaction_id: `rid_${payload.path?.message_id}_${emoji}` } };
            },
            delete: async (payload: { path?: { message_id?: string } }) => {
              sdkCalls.push({ op: "removeReaction", target: payload.path?.message_id });
              return { code: 0 };
            },
          },
        },
      },
      request: async () => ({ code: 0 }),
    };

    const gateway = createFeishuGateway(
      { appId: "cli_test001", appSecret: "secret", domain: "feishu", log: () => {} },
      { client: mockClient as never, sleep: async () => {} },
    );

    const conv: AgyConversation = {
      conversationId: "conv-amp-1",
      title: "Amp Test",
      running: false,
      runState: "RUN_STATE_IDLE",
      updateTime: "2026-12-18T12:00:00Z",
      pinned: true,
      archived: false,
    };
    const agyClient: AgyClient = {
      listConversations: async () => [{ ...conv }],
      listPinnedConversations: async () => [{ ...conv }],
      getConversation: async id => (id === conv.conversationId ? { ...conv } : undefined),
      createConversation: async () => ({ ...conv }),
      sendUserMessage: async () => {},
    };

    const config = {
      ...loadConfigSync(cfgDir),
      appId: "cli_test001",
      appSecret: "secret",
      allowedOpenIds: ["ou_owner1"],
      relayChatId: "oc_p2pamp",
    };
    const stateStore = new StateStore(config.statePath);
    const engine = new RelayEngine({
      config,
      stateStore,
      gateway,
      agyClient,
      dataDir,
      log: () => {},
    });

    await engine.handover();
    const dirCardId = stateStore.getDirectoryCard()!.messageId;
    const liveCardId = stateStore.findByConversationId(conv.conversationId)!.threadRootId;
    const transcriptPath = await writeTranscript(conv.conversationId, []);

    // Turn 1: Full Thread follow-up -> PreInvocation -> Stop (with failing OnIt reaction -> 0 retries!).
    sdkCalls.length = 0;
    failOnItReaction = true;

    await engine.handleIncomingMessage({
      eventId: "evt_amp_1",
      messageId: "om_ampu1",
      rootId: liveCardId,
      openId: "ou_owner1",
      chatId: "oc_p2pamp",
      text: "Check status please",
      group: false,
      mentionedBot: false,
      mentionedOther: false,
    });
    // Let initial background reactions (Get + failing OnIt) and running live-card patch settle before PreInvocation/Stop.
    await engine.waitForIdle();

    await writeTranscript(conv.conversationId, [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>Check status please</USER_REQUEST>" },
    ]);
    await engine.handlePreInvocationHook({
      conversationId: conv.conversationId,
      transcriptPath,
      lastUserInput: "Check status please",
    });

    await writeTranscript(conv.conversationId, [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>Check status please</USER_REQUEST>" },
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "All systems green!" },
    ]);
    await engine.handleStopHook({
      conversationId: conv.conversationId,
      fullyIdle: true,
      transcriptPath,
    });
    await engine.waitForIdle();

    const turn1DirPatches = sdkCalls.filter(c => c.op === "patchCard" && c.target === dirCardId);
    const turn1LivePatches = sdkCalls.filter(c => c.op === "patchCard" && c.target === liveCardId);
    const turn1Replies = sdkCalls.filter(c => c.op === "replyCard");
    const turn1OnItAttempts = sdkCalls.filter(c => c.op === "addReaction" && c.emoji === "OnIt");
    const turn1DoneAttempts = sdkCalls.filter(c => c.op === "addReaction" && c.emoji === "DONE");

    assert.equal(turn1DirPatches.length, 0, "Directory card must NOT be patched during normal turn");
    assert.equal(turn1LivePatches.length, 2, "Live card must be patched only twice (running + idle), never duplicated in PreInvocation");
    assert.equal(turn1Replies.length, 1);
    assert.equal(turn1OnItAttempts.length, 1, "Failed OnIt reaction must make 1 attempt only (0 retries)");
    assert.equal(turn1DoneAttempts.length, 1);
    assert.ok(sdkCalls.length <= 6, `Expected <= 6 total Feishu API calls with failed reaction, got ${sdkCalls.length}: ${JSON.stringify(sdkCalls)}`);

    // Turn 2: Happy-path Thread follow-up -> PreInvocation (while running patch is in-flight) -> Stop.
    sdkCalls.length = 0;
    failOnItReaction = false;

    await engine.handleIncomingMessage({
      eventId: "evt_amp_2",
      messageId: "om_ampu2",
      rootId: liveCardId,
      openId: "ou_owner1",
      chatId: "oc_p2pamp",
      text: "Follow up question",
      group: false,
      mentionedBot: false,
      mentionedOther: false,
    });
    await writeTranscript(conv.conversationId, [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>Check status please</USER_REQUEST>" },
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "All systems green!" },
      { step_index: 2, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>Follow up question</USER_REQUEST>" },
    ]);
    await engine.handlePreInvocationHook({
      conversationId: conv.conversationId,
      transcriptPath,
      lastUserInput: "Follow up question",
    });
    await engine.waitForIdle();
    await writeTranscript(conv.conversationId, [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>Check status please</USER_REQUEST>" },
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "All systems green!" },
      { step_index: 2, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>Follow up question</USER_REQUEST>" },
      { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", content: "Follow up answer!" },
    ]);
    await engine.handleStopHook({
      conversationId: conv.conversationId,
      fullyIdle: true,
      transcriptPath,
    });
    await engine.waitForIdle();

    const turn2DirPatches = sdkCalls.filter(c => c.op === "patchCard" && c.target === dirCardId);
    const turn2LivePatches = sdkCalls.filter(c => c.op === "patchCard" && c.target === liveCardId);
    const turn2Replies = sdkCalls.filter(c => c.op === "replyCard");
    assert.equal(turn2DirPatches.length, 0);
    assert.equal(turn2LivePatches.length, 2);
    assert.equal(turn2Replies.length, 1);
    assert.equal(sdkCalls.length, 7, "Happy-path turn = 1 reply + 2 live patches + 4 zero-retry reactions (0 dir patches, 0 duplicate PreInvocation patches)");
  });

  it("v2.7.1: parent IDLE with active background shell task stays 🔵 等后台任务 across Stop & periodic sync, preserves pendingMessageIds, and flips to idle on completion or LS restart", async () => {
    const cfgDir = join(rootDir, "v271-bg-shell-task");
    const fake = createFakeGateway();

    const conv: AgyConversation = {
      conversationId: "conv-bg-shell-1",
      title: "CI Watcher Task",
      running: false,
      runState: "RUN_STATE_IDLE",
      updateTime: new Date().toISOString(),
      pinned: true,
      archived: false,
    };
    let activeChildren = 0;
    const agyClient: AgyClient = {
      listConversations: async () => [{ ...conv }],
      listPinnedConversations: async () => [{ ...conv }],
      getConversation: async id => (id === conv.conversationId ? { ...conv } : undefined),
      countActiveChildConversations: async parentId => (parentId === conv.conversationId ? activeChildren : 0),
      createConversation: async () => ({ ...conv }),
      sendUserMessage: async () => {},
    };

    const config = {
      ...loadConfigSync(cfgDir),
      appId: "cli_test001",
      appSecret: "secret",
      allowedOpenIds: ["ou_owner1"],
      relayChatId: "oc_p2pbg271",
    };
    const stateStore = new StateStore(config.statePath);
    await stateStore.recordLsAddress("localhost:50536");
    const engine = new RelayEngine({
      config,
      stateStore,
      gateway: fake.gateway,
      agyClient,
      dataDir,
      log: () => {},
    });

    const recentTs = new Date(Date.now() - 60_000).toISOString();
    const transcriptPath = await writeTranscript(conv.conversationId, [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>Watch pipeline</USER_REQUEST>", created_at: recentTs },
      {
        step_index: 1,
        type: "GENERIC",
        status: "RUNNING",
        created_at: recentTs,
        content: `Tool is running as a background task with task id: ${conv.conversationId}/task-101\nTask Description: python3 watch_ci.py`,
      },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", content: "Started background watcher.", created_at: recentTs },
    ]);

    // 1. Handover detects active background task -> 🔵 等后台任务 (activeBackgroundTaskCount = 1).
    await engine.handover();
    const mapping1 = stateStore.findByConversationId(conv.conversationId)!;
    assert.equal(mapping1.status, "running");
    assert.equal(mapping1.activeBackgroundTaskCount, 1);
    const liveCardId = mapping1.threadRootId;
    const card1 = fake.sentCards.find(c => c.messageId === liveCardId)!.card as {
      header: { template: string };
      body: { elements: Array<{ content: string }> };
    };
    assert.equal(card1.header.template, "blue");
    assert.match(card1.body.elements[0].content, /🔵 等后台任务(?! \()/);

    // 2. Stop hook (even with fullyIdle: true & a new reply!) MUST keep status=running and NOT consume pendingMessageIds.
    await stateStore.recordPendingMessage(conv.conversationId, "om_bg271pending");
    await engine.handleStopHook({
      conversationId: conv.conversationId,
      fullyIdle: true,
      transcriptPath,
    });
    await engine.waitForIdle();
    const afterStop = stateStore.findByConversationId(conv.conversationId)!;
    assert.equal(afterStop.status, "running");
    assert.equal(afterStop.activeBackgroundTaskCount, 1);
    assert.deepEqual(afterStop.pendingMessageIds, ["om_bg271pending"]);
    assert.equal(fake.reactions.some(r => r.messageId === "om_bg271pending" && r.value === "DONE"), false);

    // 3. Periodic sync keeps it running with 0 redundant card patches.
    const patchesBeforeSteady = fake.patchedCards.length;
    const steadyTick = await engine.syncPinnedAndDirectoryIfChanged();
    await engine.waitForIdle();
    assert.equal(steadyTick.patchedCards, 0);
    assert.equal(steadyTick.healedStuckCount, 0);
    assert.equal(fake.patchedCards.length, patchesBeforeSteady);
    assert.equal(stateStore.findByConversationId(conv.conversationId)?.status, "running");

    // 4. Add a 2nd background task + 1 active subagent -> 🔵 等子任务 (1) · 后台 (2).
    activeChildren = 1;
    await writeTranscript(conv.conversationId, [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>Watch pipeline</USER_REQUEST>", created_at: recentTs },
      {
        step_index: 1,
        type: "GENERIC",
        status: "RUNNING",
        created_at: recentTs,
        content: `Tool is running as a background task with task id: ${conv.conversationId}/task-101\nTask Description: python3 watch_ci.py`,
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "RUNNING",
        created_at: recentTs,
        content: `Tool is running as a background task with task id: ${conv.conversationId}/task-102\nTask Description: python3 watch_logs.py`,
      },
    ]);
    const combinedTick = await engine.syncPinnedAndDirectoryIfChanged();
    await engine.waitForIdle();
    assert.equal(combinedTick.patchedCards, 1);
    const combinedCard = fake.lastPatched(liveCardId)!.card as {
      header: { template: string };
      body: { elements: Array<{ content: string }> };
    };
    assert.equal(combinedCard.header.template, "blue");
    assert.match(combinedCard.body.elements[0].content, /🔵 等子任务 \(1\) · 后台 \(2\)/);

    // 5. Subagent finishes, 2 background tasks remain -> 🔵 等后台任务 (2).
    activeChildren = 0;
    const twoBgTick = await engine.syncPinnedAndDirectoryIfChanged();
    await engine.waitForIdle();
    assert.equal(twoBgTick.patchedCards, 1);
    const twoBgCard = fake.lastPatched(liveCardId)!.card as {
      body: { elements: Array<{ content: string }> };
    };
    assert.match(twoBgCard.body.elements[0].content, /🔵 等后台任务 \(2\)/);

    // 6. Both background tasks finish -> periodic sync flips cleanly to 🟢 空闲 and consumes pendingMessageIds!
    const doneTs = new Date().toISOString();
    await writeTranscript(conv.conversationId, [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>Watch pipeline</USER_REQUEST>", created_at: recentTs },
      {
        step_index: 1,
        type: "GENERIC",
        status: "RUNNING",
        created_at: recentTs,
        content: `Tool is running as a background task with task id: ${conv.conversationId}/task-101\nTask Description: python3 watch_ci.py`,
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "RUNNING",
        created_at: recentTs,
        content: `Tool is running as a background task with task id: ${conv.conversationId}/task-102\nTask Description: python3 watch_logs.py`,
      },
      {
        step_index: 3,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: doneTs,
        content: `<SYSTEM_MESSAGE>\n[Message] sender=${conv.conversationId}/task-101 content=Task id "${conv.conversationId}/task-101" finished with result:\nOK`,
      },
      {
        step_index: 4,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: doneTs,
        content: `<SYSTEM_MESSAGE>\n[Message] sender=${conv.conversationId}/task-102 content=Task id "${conv.conversationId}/task-102" finished with result:\nOK`,
      },
    ]);
    const doneTick = await engine.syncPinnedAndDirectoryIfChanged();
    await engine.waitForIdle();
    assert.equal(doneTick.patchedCards, 1);
    assert.equal(doneTick.healedStuckCount, 1);
    const idleCard = fake.lastPatched(liveCardId)!.card as {
      header: { template: string };
      body: { elements: Array<{ content: string }> };
    };
    assert.equal(idleCard.header.template, "green");
    assert.match(idleCard.body.elements[0].content, /🟢 空闲/);
    assert.equal(stateStore.findByConversationId(conv.conversationId)?.status, "idle");
    assert.equal(stateStore.findByConversationId(conv.conversationId)?.activeBackgroundTaskCount, 0);
    assert.equal(stateStore.findByConversationId(conv.conversationId)?.pendingMessageIds, undefined);
    assert.ok(fake.reactions.some(r => r.messageId === "om_bg271pending" && r.op === "add" && r.value === "DONE"));

    // 7. LS port change immediately invalidates an unclosed pre-restart background task!
    await writeTranscript(conv.conversationId, [
      {
        step_index: 5,
        type: "GENERIC",
        status: "RUNNING",
        created_at: recentTs,
        content: `Tool is running as a background task with task id: ${conv.conversationId}/task-103\nTask Description: pre-restart job`,
      },
    ]);
    await stateStore.recordLsAddress("localhost:59999", new Date().toISOString());
    const postRestartTick = await engine.syncPinnedAndDirectoryIfChanged();
    await engine.waitForIdle();
    assert.equal(postRestartTick.patchedCards, 0);
    assert.equal(stateStore.findByConversationId(conv.conversationId)?.status, "idle");
    assert.equal(stateStore.findByConversationId(conv.conversationId)?.activeBackgroundTaskCount, 0);
  });

  it("v2.7.3: toggle_relay resolves immediately with updated directory card even when live-card patches are slow, is idempotent on double-click, and aborts stale sweeps on rapid ON->OFF->ON", async () => {
    const envDir = join(rootDir, "v273-toggle-instant");
    await mkdir(envDir, { recursive: true });

    const convs: AgyConversation[] = Array.from({ length: 8 }, (_, idx) => ({
      conversationId: `conv-v273-${idx + 1}`,
      title: `Pinned Task ${idx + 1}`,
      running: false,
      updateTime: "2026-12-22T10:00:00Z",
      pinned: true,
      archived: false,
    }));

    const agyClient: AgyClient = {
      listConversations: async () => convs,
      listPinnedConversations: async () => convs,
      getConversation: async id => convs.find(c => c.conversationId === id),
      createConversation: async () => {
        throw new Error("not used");
      },
      sendUserMessage: async () => {},
    };

    const fake = createFakeGateway();
    const config = {
      ...loadConfigSync(envDir),
      appId: "cli_test001",
      appSecret: "secret_test",
      domain: "feishu" as const,
      allowedOpenIds: ["ou_owner1"],
      relayChatId: "oc_p2p273",
    };
    const stateStore = new StateStore(config.statePath);
    const engine = new RelayEngine({
      config,
      stateStore,
      gateway: fake.gateway,
      agyClient,
      dataDir,
      callbackTimeoutMs: 250,
      log: () => {},
    });

    // Seed initial live cards & directory card, then turn OFF via handback().
    await engine.handover();
    const dirId = stateStore.getDirectoryCard()!.messageId;
    const liveCardIds = convs.map(c => stateStore.findByConversationId(c.conversationId)!.threadRootId);
    assert.equal(liveCardIds.length, 8);
    await engine.handback();
    assert.equal(stateStore.isActive(), false);
    fake.patchedCards.length = 0;

    // 1. Slow live-card patchCard (500ms each) MUST NOT block toggle_relay callback (deadline = 250ms).
    let activePatchConcurrency = 0;
    let maxPatchConcurrency = 0;
    fake.setPatchCardHook(async () => {
      activePatchConcurrency++;
      maxPatchConcurrency = Math.max(maxPatchConcurrency, activePatchConcurrency);
      await new Promise(resolve => setTimeout(resolve, 120));
      activePatchConcurrency--;
    });

    const t0 = Date.now();
    const click1 = await engine.handleCardAction({
      kind: "toggle_relay",
      target: "on",
      eventId: "evt_v273_on_1",
      messageId: dirId,
      chatId: "oc_p2p273",
      openId: "ou_owner1",
    });
    const elapsedMs = Date.now() - t0;

    assert.ok(elapsedMs < 200, `Expected instant toggle_relay response (<200ms), took ${elapsedMs}ms`);
    assert.equal(stateStore.isActive(), true);
    assert.equal(click1.toast?.content, "已开启全局交接");
    assert.equal((click1.card as { header: { template: string } }).header.template, "green");
    assert.match(JSON.stringify(click1.card), /"target":"off"/);

    // 2. Rapid double-click with target: "on" while sweep #1 is still in flight MUST stay ON and NEVER grey out cards!
    const click2 = await engine.handleCardAction({
      kind: "toggle_relay",
      target: "on",
      eventId: "evt_v273_on_2",
      messageId: dirId,
      chatId: "oc_p2p273",
      openId: "ou_owner1",
    });
    assert.equal(stateStore.isActive(), true);
    assert.equal(click2.toast?.content, "交接已开启");
    assert.equal((click2.card as { header: { template: string } }).header.template, "green");

    await engine.waitForIdle();
    assert.equal(stateStore.isActive(), true);
    assert.ok(maxPatchConcurrency >= 2 && maxPatchConcurrency <= 4, `Expected bounded concurrency 2..4, got ${maxPatchConcurrency}`);
    for (const liveId of liveCardIds) {
      const last = fake.lastPatched(liveId);
      assert.ok(last, `Expected live card ${liveId} to be patched in background`);
      assert.equal((last.card as { header: { template: string } }).header.template, "green");
    }
    assert.equal(
      fake.patchedCards.some(p => (p.card as { header?: { template?: string } }).header?.template === "grey"),
      false,
      "Double-clicking ON must never grey out any live card",
    );

    // 3. Rapid ON -> OFF -> ON aborts the stale OFF sweep via generation guard; final state & all live cards stay green!
    fake.patchedCards.length = 0;
    const offClick = await engine.handleCardAction({
      kind: "toggle_relay",
      target: "off",
      eventId: "evt_v273_flip_off",
      messageId: dirId,
      chatId: "oc_p2p273",
      openId: "ou_owner1",
    });
    assert.equal(stateStore.isActive(), false);
    assert.equal(offClick.toast?.content, "已关闭交接（桌面端控制中）");
    assert.equal((offClick.card as { header: { template: string } }).header.template, "grey");
    assert.match(JSON.stringify(offClick.card), /"target":"on"/);

    // Immediately click ON again before OFF sweep can finish all 8 cards.
    await new Promise(resolve => setTimeout(resolve, 20));
    const onAgainClick = await engine.handleCardAction({
      kind: "toggle_relay",
      target: "on",
      eventId: "evt_v273_flip_on_again",
      messageId: dirId,
      chatId: "oc_p2p273",
      openId: "ou_owner1",
    });
    assert.equal(stateStore.isActive(), true);
    assert.equal(onAgainClick.toast?.content, "已开启全局交接");
    assert.equal((onAgainClick.card as { header: { template: string } }).header.template, "green");

    await engine.waitForIdle();
    assert.equal(stateStore.isActive(), true);
    const greyPatchesDuringAbort = fake.patchedCards.filter(
      p => (p.card as { header?: { template?: string } }).header?.template === "grey",
    );
    assert.ok(
      greyPatchesDuringAbort.length < liveCardIds.length,
      `Expected stale OFF sweep to abort early (<${liveCardIds.length} grey patches), got ${greyPatchesDuringAbort.length}`,
    );
    for (const liveId of liveCardIds) {
      const last = fake.lastPatched(liveId);
      assert.ok(last, `Expected live card ${liveId} to finish patched green`);
      assert.equal((last.card as { header: { template: string } }).header.template, "green");
    }

    // 4. Idempotent repeat OFF click when already OFF returns "交接已关闭（桌面端控制中）" and stays OFF.
    await engine.handleCardAction({
      kind: "toggle_relay",
      target: "off",
      eventId: "evt_v273_off_final_1",
      messageId: dirId,
      chatId: "oc_p2p273",
      openId: "ou_owner1",
    });
    await engine.waitForIdle();
    const repeatOff = await engine.handleCardAction({
      kind: "toggle_relay",
      target: "off",
      eventId: "evt_v273_off_final_2",
      messageId: dirId,
      chatId: "oc_p2p273",
      openId: "ou_owner1",
    });
    assert.equal(stateStore.isActive(), false);
    assert.equal(repeatOff.toast?.content, "交接已关闭（桌面端控制中）");
    assert.equal((repeatOff.card as { header: { template: string } }).header.template, "grey");
    await engine.waitForIdle();
  });

  it("v2.7.4: detects Feishu content-audit errors (code 230028) and masks sensitive patterns cleanly", () => {
    assert.equal(
      isFeishuContentAuditError(
        new FeishuApiError(
          "reply card in thread",
          230028,
          400,
          "The messages do NOT pass the audit, ext=contain sensitive data: EMAIL_ADDRESS",
        ),
      ),
      true,
    );
    assert.equal(
      isFeishuContentAuditError(new Error("Feishu reply card in thread failed (code 230028) (HTTP 400)")),
      true,
    );
    assert.equal(isFeishuContentAuditError(new Error("The messages do NOT pass the audit")), true);
    assert.equal(isFeishuContentAuditError(new Error("contain sensitive data: MOBILE")), true);
    assert.equal(isFeishuContentAuditError(new FeishuApiError("reply card in thread", 230020, 429, "rate limit")), false);
    assert.equal(isFeishuContentAuditError(new Error("HTTP 503 service unavailable")), false);
    assert.equal(isFeishuContentAuditError(null), false);

    const masked = maskSensitiveForFeishuAudit(
      "联系 alice.smith+ops@example-corp.org 或 13812345678 / +86 139-0000-1111，证件 11010519900101123X；保留 @larksuiteoapi/node-sdk 与 v2.7.4。",
    );
    assert.equal(
      masked,
      "联系 [邮箱已脱敏] 或 [号码已脱敏] / [号码已脱敏]，证件 [证件号已脱敏]；保留 @larksuiteoapi/node-sdk 与 v2.7.4。",
    );
  });

  it("v2.7.4: retries once with masked text on Feishu code 230028, falls back to safe notice on double-230028, and still throws on transient errors", async () => {
    const envDir = join(rootDir, "dlp-audit-230028");
    await mkdir(envDir, { recursive: true });

    const convs: AgyConversation[] = [
      {
        conversationId: "conv-dlp-masked",
        title: "DLP Masked Retry",
        running: false,
        updateTime: "2026-12-25T06:00:00Z",
        pinned: true,
        archived: false,
      },
      {
        conversationId: "conv-dlp-double",
        title: "DLP Double Audit Block",
        running: false,
        updateTime: "2026-12-25T06:00:00Z",
        pinned: true,
        archived: false,
      },
      {
        conversationId: "conv-transient",
        title: "Transient Network Error",
        running: false,
        updateTime: "2026-12-25T06:00:00Z",
        pinned: true,
        archived: false,
      },
    ];

    const agyClient: AgyClient = {
      listConversations: async () => convs,
      listPinnedConversations: async () => convs,
      getConversation: async id => convs.find(c => c.conversationId === id),
      sendUserMessage: async () => {},
      createConversation: async () => ({
        conversationId: "new",
        title: "new",
        running: true,
        pinned: false,
        archived: false,
      }),
    };

    const fake = createFakeGateway();
    const config = {
      ...loadConfigSync(envDir),
      appId: "cli_dlp274",
      appSecret: "secret_dlp274",
      domain: "feishu" as const,
      allowedOpenIds: ["ou_owner1"],
      relayChatId: "oc_dlp274",
    };
    const stateStore = new StateStore(config.statePath);
    const engine = new RelayEngine({
      config,
      stateStore,
      gateway: fake.gateway,
      agyClient,
      dataDir,
      log: () => {},
    });

    await engine.handover();
    const maskedRoot = stateStore.findByConversationId("conv-dlp-masked")!.threadRootId;
    const doubleRoot = stateStore.findByConversationId("conv-dlp-double")!.threadRootId;
    const transientRoot = stateStore.findByConversationId("conv-transient")!.threadRootId;

    // Seed transcripts with sensitive & normal turns.
    const tMasked = await writeTranscript("conv-dlp-masked", [
      {
        step_index: 1,
        type: "USER_INPUT",
        content: "<USER_REQUEST>请把联系人 demo.user@example.com 发我</USER_REQUEST>",
      },
      {
        step_index: 2,
        type: "PLANNER_RESPONSE",
        content: "已找到邮箱 demo.user@example.com 与手机 13800138000。",
      },
    ]);
    const tDouble = await writeTranscript("conv-dlp-double", [
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        content: "这是一段触发其他 DLP 策略的内部文本",
      },
    ]);
    const tTransient = await writeTranscript("conv-transient", [
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        content: "正常回复，遭遇临时 503 网络波动",
      },
    ]);

    const auditErr = () =>
      new FeishuApiError(
        "reply card in thread",
        230028,
        400,
        "The messages do NOT pass the audit, ext=contain sensitive data: EMAIL_ADDRESS",
      );

    // 1. Masked retry succeeds for both user & assistant entries; cursor advances so next sync emits 0.
    const attemptedKeys: string[] = [];
    fake.setReplyCardHook((rootId, card, key) => {
      if (key) attemptedKeys.push(key);
      if (rootId === maskedRoot && JSON.stringify(card).includes("demo.user@example.com")) {
        throw auditErr();
      }
      if (rootId === doubleRoot && key && !key.endsWith(":audit_fallback")) {
        throw auditErr();
      }
      if (rootId === transientRoot) {
        throw new FeishuApiError("reply card in thread", undefined, 503, "Service Unavailable");
      }
    });

    await engine.handleStopHook({ conversationId: "conv-dlp-masked", transcriptPath: tMasked });
    const maskedReplies = fake.cardReplies.filter(r => r.rootId === maskedRoot);
    assert.equal(maskedReplies.length, 2);
    assert.ok(maskedReplies[0].key?.endsWith(":masked"));
    assert.ok(maskedReplies[1].key?.endsWith(":masked"));
    assert.equal(JSON.stringify(maskedReplies[0].card).includes("demo.user@example.com"), false);
    assert.match(JSON.stringify(maskedReplies[0].card), /\[邮箱已脱敏\]/);
    assert.equal(JSON.stringify(maskedReplies[1].card).includes("demo.user@example.com"), false);
    assert.equal(JSON.stringify(maskedReplies[1].card).includes("13800138000"), false);
    assert.match(JSON.stringify(maskedReplies[1].card), /\[邮箱已脱敏\]/);
    assert.match(JSON.stringify(maskedReplies[1].card), /\[号码已脱敏\]/);
    assert.equal(stateStore.findByConversationId("conv-dlp-masked")?.lastSyncedStep, 2);

    // Next sync for conv-dlp-masked emits 0 new replies (unblocked!).
    const countBeforeSecondSync = fake.cardReplies.filter(r => r.rootId === maskedRoot).length;
    await engine.handleStopHook({ conversationId: "conv-dlp-masked", transcriptPath: tMasked });
    assert.equal(fake.cardReplies.filter(r => r.rootId === maskedRoot).length, countBeforeSecondSync);

    // 2. Double 230028 falls back to safe notice card and advances cursor so periodic backfill emits 0 next time.
    await engine.handleStopHook({ conversationId: "conv-dlp-double", transcriptPath: tDouble });
    const doubleReplies = fake.cardReplies.filter(r => r.rootId === doubleRoot);
    assert.equal(doubleReplies.length, 1);
    assert.ok(doubleReplies[0].key?.endsWith(":audit_fallback"));
    assert.match(JSON.stringify(doubleReplies[0].card), /code 230028/);
    assert.equal(stateStore.findByConversationId("conv-dlp-double")?.lastSyncedStep, 1);
    assert.ok(attemptedKeys.some(k => k.includes("conv-dlp-double") && k.endsWith(":masked")));
    assert.ok(attemptedKeys.some(k => k.includes("conv-dlp-double") && k.endsWith(":audit_fallback")));

    // Subsequent periodic backfill emits 0 for both DLP conversations.
    const doubleCountBefore = fake.cardReplies.filter(r => r.rootId === doubleRoot).length;
    await engine.handleStopHook({ conversationId: "conv-dlp-double", transcriptPath: tDouble });
    assert.equal(fake.cardReplies.filter(r => r.rootId === doubleRoot).length, doubleCountBefore);

    // 3. Non-230028 transient HTTP 503 still throws, does NOT advance cursor, and retries cleanly when recovered!
    await assert.rejects(
      () => engine.handleStopHook({ conversationId: "conv-transient", transcriptPath: tTransient }),
      /HTTP 503/,
    );
    assert.equal(fake.cardReplies.filter(r => r.rootId === transientRoot).length, 0);
    assert.equal(stateStore.findByConversationId("conv-transient")?.lastSyncedStep, undefined);

    // Recover network and verify periodic backfill delivers the original unmasked message cleanly!
    fake.setReplyCardHook(undefined);
    await stateStore.updateConversationMeta("conv-transient", { status: "running" });
    const backfillRes = await engine.syncPinnedAndDirectoryIfChanged();
    assert.equal(backfillRes.backfilledEntries, 1);
    const transientReplies = fake.cardReplies.filter(r => r.rootId === transientRoot);
    assert.equal(transientReplies.length, 1);
    assert.match(JSON.stringify(transientReplies[0].card), /正常回复，遭遇临时 503 网络波动/);
    assert.equal(stateStore.findByConversationId("conv-transient")?.lastSyncedStep, 1);
  });
});
