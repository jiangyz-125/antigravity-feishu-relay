import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgyClient } from "./agy-client.js";
import { loadConfigSync, saveEnvValues } from "./config.js";
import {
  buildDesktopUserCard,
  buildDirectoryCard,
  buildHeadlessMarkdownCard,
  buildLiveStatusCard,
  buildOmittedHistoryNotice,
  clipChars,
  computeDirectoryFingerprint,
  computeLiveCardFingerprint,
  splitMarkdownChunks,
  type LiveStatusCardInput,
} from "./feishu/cards.js";
import { extractFeishuErrorDetails } from "./feishu/gateway.js";
import { inspectLocalImageFile } from "./feishu/media.js";
import { ReactionTracker, type ReactionOutcome } from "./feishu/reactions.js";
import { imageKeyPattern } from "./feishu/wire.js";
import { hashLastUserInput } from "./hooks/common.js";
import type { StateStore } from "./state.js";
import {
  computeUserTextFingerprint,
  countActiveBackgroundTasks,
  extractLatestModelName,
  extractLatestPlannerReply,
  extractSyncBatch,
  getDefaultTranscriptPath,
  makeExcerpt,
  truncateDesktopUserInput,
  type SyncBatch,
  type TranscriptEntry,
} from "./transcript.js";
import type {
  AgyConversation,
  AskQuestionHookPayload,
  BackgroundSyncResult,
  CardActionResult,
  ConversationCardStatus,
  ConversationMapping,
  FeishuGateway,
  HandoverSummary,
  IncomingMessage,
  PreInvocationHookPayload,
  RelayCardAction,
  RelayConfig,
  RelayStatusSnapshot,
  StopHookPayload,
} from "./types.js";

export interface RelayEngineOptions {
  config: RelayConfig;
  stateStore: StateStore;
  gateway: FeishuGateway;
  agyClient: AgyClient;
  dataDir?: string;
  log?: (message: string) => void;
  saveEnv?: typeof saveEnvValues;
  reloadConfig?: () => RelayConfig;
  callbackTimeoutMs?: number;
}

type RelayCommand = "on" | "off" | "status" | "ls" | "reset";

const DEFAULT_CALLBACK_DEADLINE_MS = 2000;
const LIVE_CARD_PATCH_CONCURRENCY = 4;
const MAX_UPLOAD_IMAGES_PER_REPLY = 4;
const MD_IMAGE_TOKEN_RE = /!\[([^\]]*)\]\(([^)\r\n]+)\)/g;
const FEISHU_CONTENT_AUDIT_CODE = 230028;
const FEISHU_AUDIT_FALLBACK_NOTICE =
  "⚠️ 本条消息触发飞书敏感内容审核（code 230028），原文已隐藏，请在桌面端查看。";
const EMAIL_ADDRESS_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const CN_ID_NUMBER_RE =
  /(?<![0-9A-Za-z])[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![0-9A-Za-z])/g;
const CN_MOBILE_NUMBER_RE = /(?<![0-9A-Za-z])(?:\+?86[-\s]?)?1[3-9]\d(?:[-\s]?\d{4}){2}(?![0-9A-Za-z])/g;

export function isFeishuContentAuditError(err: unknown): boolean {
  if (!err) return false;
  const details = extractFeishuErrorDetails(err);
  if (details.code === FEISHU_CONTENT_AUDIT_CODE) return true;
  if (typeof err === "object" && "code" in err && Number((err as { code?: unknown }).code) === FEISHU_CONTENT_AUDIT_CODE) {
    return true;
  }
  const text = [
    err instanceof Error ? err.message : typeof err === "string" ? err : "",
    details.msg ?? "",
  ].join(" ");
  return (
    /\bcode\s*[:=]?\s*230028\b/i.test(text) ||
    /do\s+not\s+pass\s+the\s+audit/i.test(text) ||
    /contain\s+sensitive\s+data/i.test(text)
  );
}

export function maskSensitiveForFeishuAudit(text: string): string {
  return text
    .replace(EMAIL_ADDRESS_RE, "[邮箱已脱敏]")
    .replace(CN_ID_NUMBER_RE, "[证件号已脱敏]")
    .replace(CN_MOBILE_NUMBER_RE, "[号码已脱敏]");
}

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let nextIndex = 0;
  const runners = Array.from({ length: limit }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      await worker(items[idx]);
    }
  });
  await Promise.all(runners);
}

function resolveLocalImagePath(rawTarget: string): string | undefined {
  let target = rawTarget.trim();
  if (!target) return undefined;

  if (target.startsWith("<") && target.endsWith(">")) {
    target = target.slice(1, -1).trim();
  } else {
    const titleMatch = target.match(/^(.+?)\s+(?:"[^"]*"|'[^']*')$/);
    if (titleMatch) {
      target = titleMatch[1].trim();
    }
  }
  if (!target) return undefined;

  if (/^file:\/\//i.test(target)) {
    try {
      const localPath = fileURLToPath(target);
      return isAbsolute(localPath) ? localPath : undefined;
    } catch {
      return undefined;
    }
  }

  if (isAbsolute(target)) {
    if (existsSync(target)) return target;
    if (target.includes("%")) {
      try {
        const decoded = decodeURIComponent(target);
        if (isAbsolute(decoded) && existsSync(decoded)) return decoded;
      } catch {
        // Ignore malformed percent-encoding.
      }
    }
    return target;
  }

  return undefined;
}

function isErrorTermination(reason?: string): boolean {
  if (!reason) return false;
  const upper = reason.toUpperCase();
  return (
    upper.includes("ERROR") ||
    upper.includes("CANCEL") ||
    upper.includes("ABORT") ||
    upper.includes("FAIL")
  );
}

function parseCommand(text: string): RelayCommand | undefined {
  const normalized = text.trim().toLowerCase();
  if (normalized === "/on" || normalized === "/handover") return "on";
  if (normalized === "/off" || normalized === "/handback") return "off";
  if (normalized === "/ls" || normalized === "/list") return "ls";
  if (normalized === "/status") return "status";
  if (normalized === "/reset") return "reset";
  return undefined;
}

function isThreadMessage(message: IncomingMessage): boolean {
  return message.rootId !== message.messageId || Boolean(message.threadId);
}

function pickLatestIso(a?: string, b?: string): string {
  const ta = a ? Date.parse(a) : Number.NaN;
  const tb = b ? Date.parse(b) : Number.NaN;
  if (Number.isFinite(ta) && Number.isFinite(tb)) {
    return ta >= tb ? a! : b!;
  }
  return a ?? b ?? new Date().toISOString();
}

function formatRunningDetail(
  activeSubagentCount: number,
  activeBackgroundTaskCount: number,
  waitingForDependents: boolean,
): string | undefined {
  if (activeSubagentCount > 0 && activeBackgroundTaskCount > 0) {
    return `等子任务 (${activeSubagentCount}) · 后台 (${activeBackgroundTaskCount})`;
  }
  if (activeSubagentCount > 0) {
    return `等子任务 (${activeSubagentCount})`;
  }
  if (activeBackgroundTaskCount > 0) {
    return activeBackgroundTaskCount === 1
      ? "等后台任务"
      : `等后台任务 (${activeBackgroundTaskCount})`;
  }
  if (waitingForDependents) {
    return "等后台任务";
  }
  return undefined;
}

export class RelayEngine {
  private config: RelayConfig;
  private readonly reactions: ReactionTracker;
  private readonly seenEvents = new Set<string>();
  private readonly seenMessages = new Set<string>();
  private readonly conversationChains = new Map<string, Promise<void>>();
  private readonly backgroundSyncs = new Set<Promise<void>>();
  private readonly inFlightCardPatches = new Map<string, string>();
  private directoryChain: Promise<void> = Promise.resolve();
  private relaySwitchChain: Promise<void> = Promise.resolve();
  private relaySwitchGeneration = 0;
  private lastDirectoryFingerprint?: string;
  private periodicSyncRunning = false;
  private readonly saveEnv: typeof saveEnvValues;
  private readonly reloadConfigFn: () => RelayConfig;
  private readonly log: (message: string) => void;
  private readonly callbackDeadlineMs: number;

  constructor(private readonly opts: RelayEngineOptions) {
    this.config = opts.config;
    this.log = opts.log ?? ((msg: string) => console.error(`[agy-lark-relay] ${msg}`));
    this.saveEnv = opts.saveEnv ?? saveEnvValues;
    this.reloadConfigFn = opts.reloadConfig ?? (() => loadConfigSync(this.config.configDir));
    this.reactions = new ReactionTracker(opts.gateway, this.log);
    this.callbackDeadlineMs = opts.callbackTimeoutMs ?? DEFAULT_CALLBACK_DEADLINE_MS;
  }

  getConfig(): RelayConfig {
    return this.config;
  }

  reloadConfig(): RelayConfig {
    this.config = this.reloadConfigFn();
    return this.config;
  }

  isPaired(): boolean {
    return Boolean(this.config.relayChatId && this.config.allowedOpenIds.length > 0);
  }

  getStatus(): RelayStatusSnapshot {
    const snapshot = this.opts.stateStore.getSnapshot();
    const mappings = Object.values(snapshot.mappings).map(item => ({
      conversationId: item.conversationId,
      title: item.title,
      threadRootId: item.threadRootId,
      status: item.status,
      hasLiveCard: item.hasLiveCard,
    }));
    return {
      sidecarRunning: true,
      pid: process.pid,
      feishuConnected: this.opts.gateway.isConnected(),
      paired: this.isPaired(),
      domain: this.config.domain,
      relayChatId: this.config.relayChatId,
      allowedOpenIdCount: this.config.allowedOpenIds.length,
      active: snapshot.active,
      directoryCardMessageId: snapshot.directoryCardMessageId,
      mappedCount: mappings.length,
      mappings,
    };
  }

  async summonDirectoryCard(): Promise<{ directoryCardMessageId: string; conversationsCount: number; pinnedCount: number }> {
    const chatId = this.requirePairedChatId();
    let result: { directoryCardMessageId: string; conversationsCount: number; pinnedCount: number } | undefined;

    await this.serializeDirectory(async () => {
      const conversations = await this.opts.agyClient.listConversations();
      await this.syncLiveCardPins(chatId, conversations);
      const { card, fingerprint } = this.buildDirectoryCardPayload(chatId, conversations);

      const oldDir = this.opts.stateStore.getDirectoryCard();
      const sent = await this.opts.gateway.sendCard(chatId, card);
      await this.opts.stateStore.setDirectoryCard(chatId, sent.messageId);
      this.lastDirectoryFingerprint = fingerprint;

      const postOps: Promise<unknown>[] = [
        this.opts.gateway.pinMessage(sent.messageId).catch(err => {
          this.log(`Pin directory card skipped/failed: ${err instanceof Error ? err.message : String(err)}`);
        }),
      ];
      if (oldDir && oldDir.messageId !== sent.messageId) {
        postOps.push(this.opts.gateway.unpinMessage(oldDir.messageId).catch(() => undefined));
        if (oldDir.chatId === chatId) {
          const supersededCard = buildLiveStatusCard({
            conversationId: "directory",
            title: "全部对话目录",
            status: "superseded",
            updatedAt: new Date().toISOString(),
          });
          postOps.push(this.opts.gateway.patchCard(oldDir.messageId, supersededCard).catch(() => undefined));
        }
      }
      await Promise.allSettled(postOps);

      const pinnedCount = conversations.filter(c => c.pinned && !c.archived).length;
      result = {
        directoryCardMessageId: sent.messageId,
        conversationsCount: conversations.length,
        pinnedCount,
      };
    });

    return result!;
  }

  async handover(options: { skipDirectoryMessageId?: string } = {}): Promise<HandoverSummary> {
    const chatId = this.requirePairedChatId();
    const conversations = await this.opts.agyClient.listConversations();
    const pinnedCount = conversations.filter(c => c.pinned && !c.archived).length;
    const gen = ++this.relaySwitchGeneration;

    await this.opts.stateStore.setActive(true);

    let reconciled: Awaited<ReturnType<RelayEngine["reconcilePinnedAndLiveCards"]>> = {
      openedPinned: 0,
      patchedCards: 0,
      failedCards: 0,
      pinnedCount: 0,
      unpinnedCount: 0,
      backfilledEntries: 0,
      healedStuckCount: 0,
      conversations: [],
    };
    await this.serializeRelaySwitch(async () => {
      if (!this.isRelaySwitchCurrent(gen, true)) return;
      reconciled = await this.reconcilePinnedAndLiveCards(chatId, conversations, {
        forcePatchExisting: true,
        autoOpenPinned: true,
        requireActive: true,
        shouldContinue: () => this.isRelaySwitchCurrent(gen, true),
        concurrency: LIVE_CARD_PATCH_CONCURRENCY,
      });
    });

    const dirRes = this.isRelaySwitchCurrent(gen, true)
      ? await this.ensureDirectoryCardUpdated(conversations, {
          createIfMissing: true,
          skipMessageId: options.skipDirectoryMessageId,
        })
      : { messageId: this.opts.stateStore.getDirectoryCard()?.messageId, action: "patched" as const };

    return {
      active: true,
      pinnedCount,
      totalCount: conversations.length,
      createdCards: reconciled.openedPinned,
      patchedCards: reconciled.patchedCards,
      ...(reconciled.failedCards > 0 ? { failedCards: reconciled.failedCards } : {}),
      directoryCardMessageId: dirRes.messageId,
      directoryAction: dirRes.action,
      conversations: reconciled.conversations,
    };
  }

  async reset(): Promise<HandoverSummary & { clearedMappings: number }> {
    this.requirePairedChatId();
    const { clearedMappings } = await this.opts.stateStore.resetCards(true);
    this.lastDirectoryFingerprint = undefined;
    const summary = await this.handover();
    return {
      ...summary,
      clearedMappings,
    };
  }

  async syncPinnedAndDirectoryIfChanged(): Promise<BackgroundSyncResult> {
    if (!this.opts.stateStore.isActive()) {
      return {
        skipped: "inactive",
        openedPinned: 0,
        patchedCards: 0,
        pinnedCount: 0,
        unpinnedCount: 0,
        directoryPatched: false,
      };
    }
    const chatId = this.config.relayChatId;
    if (!chatId) {
      return {
        skipped: "unpaired",
        openedPinned: 0,
        patchedCards: 0,
        pinnedCount: 0,
        unpinnedCount: 0,
        directoryPatched: false,
      };
    }
    if (this.periodicSyncRunning) {
      return {
        skipped: "busy",
        openedPinned: 0,
        patchedCards: 0,
        pinnedCount: 0,
        unpinnedCount: 0,
        directoryPatched: false,
      };
    }

    this.periodicSyncRunning = true;
    const work = (async (): Promise<BackgroundSyncResult> => {
      try {
        const conversations = await this.opts.agyClient.listConversations();
        if (!this.opts.stateStore.isActive()) {
          return {
            skipped: "inactive",
            openedPinned: 0,
            patchedCards: 0,
            pinnedCount: 0,
            unpinnedCount: 0,
            directoryPatched: false,
          };
        }

        const reconciled = await this.reconcilePinnedAndLiveCards(chatId, conversations, {
          forcePatchExisting: false,
          autoOpenPinned: true,
          requireActive: true,
          backfillMissedTurns: true,
        });

        if (!this.opts.stateStore.isActive()) {
          return {
            skipped: "inactive",
            openedPinned: reconciled.openedPinned,
            patchedCards: reconciled.patchedCards,
            pinnedCount: reconciled.pinnedCount,
            unpinnedCount: reconciled.unpinnedCount,
            directoryPatched: false,
            backfilledEntries: reconciled.backfilledEntries,
            healedStuckCount: reconciled.healedStuckCount,
          };
        }

        let directoryPatched = false;
        const currentDir = this.opts.stateStore.getDirectoryCard();
        if (currentDir && currentDir.chatId === chatId) {
          const snapshot = this.opts.stateStore.getSnapshot();
          const nextFingerprint = computeDirectoryFingerprint({
            active: snapshot.active,
            conversations,
            mappings: snapshot.mappings,
            openedConversationIds: this.getOpenedConversationIds(snapshot.mappings, chatId),
          });
          if (nextFingerprint !== this.lastDirectoryFingerprint) {
            try {
              await this.refreshDirectoryCardInPlace({ conversations });
              directoryPatched = true;
            } catch (err) {
              this.log(
                `Failed to patch directory card during periodic sync: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
        }

        return {
          openedPinned: reconciled.openedPinned,
          patchedCards: reconciled.patchedCards,
          pinnedCount: reconciled.pinnedCount,
          unpinnedCount: reconciled.unpinnedCount,
          directoryPatched,
          backfilledEntries: reconciled.backfilledEntries,
          healedStuckCount: reconciled.healedStuckCount,
        };
      } finally {
        this.periodicSyncRunning = false;
      }
    })();

    this.trackBackground(work);
    return work;
  }

  async handback(options: { skipDirectoryMessageId?: string } = {}): Promise<{ active: false; patchedCards: number }> {
    const gen = ++this.relaySwitchGeneration;
    await this.opts.stateStore.setActive(false);
    const chatId = this.config.relayChatId;
    let patchedCards = 0;

    if (chatId) {
      await this.serializeRelaySwitch(async () => {
        if (!this.isRelaySwitchCurrent(gen, false)) return;
        patchedCards = await this.greyOutLiveCards(chatId, {
          forcePatch: true,
          shouldContinue: () => this.isRelaySwitchCurrent(gen, false),
        });
      });

      if (this.isRelaySwitchCurrent(gen, false)) {
        await this.refreshDirectoryCardInPlace({ skipMessageId: options.skipDirectoryMessageId }).catch(err => {
          this.log(`Failed to grey out directory card: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
    }

    return { active: false, patchedCards };
  }

  async handleIncomingMessage(message: IncomingMessage): Promise<void> {
    if (this.seenEvents.has(message.eventId) || this.seenMessages.has(message.messageId)) {
      return;
    }
    this.rememberSeen(this.seenEvents, message.eventId);
    this.rememberSeen(this.seenMessages, message.messageId);

    const command = parseCommand(message.text);

    // Auto-pairing when RELAY_CHAT_ID or ALLOWED_OPEN_IDS is not yet configured.
    if (!this.isPaired()) {
      const hadOwnerBefore = this.config.allowedOpenIds.length > 0;
      const pairedNow = await this.tryAutoPair(message);
      if (!pairedNow) return;

      if (command) {
        await this.executeCommand(message, command);
        return;
      }
      if (!hadOwnerBefore) {
        await this.replySystemMessage(
          message,
          "✅ 已自动绑定专属 1v1 接力私聊。\n• 直接在主框发消息即可新建默认模型对话\n• 发送 /ls 查看并置顶全部对话目录卡\n• 发送 /on 开启交接，/off 关闭并静音",
        );
        await this.summonDirectoryCard().catch(err => {
          this.log(`Initial directory card failed: ${err instanceof Error ? err.message : String(err)}`);
        });
        return;
      }
      // If owner was already configured (e.g. cleared old RELAY_CHAT_ID to switch to 1v1 P2P),
      // fall through seamlessly and process their message!
    }

    // Strict allowlist enforcement once paired.
    if (!this.config.allowedOpenIds.includes(message.openId)) return;
    if (message.chatId !== this.config.relayChatId) return;
    if (message.group && message.mentionedOther && !message.mentionedBot) return;

    if (command) {
      await this.executeCommand(message, command);
      return;
    }

    // Thread reply vs Main chatbox direct message.
    if (isThreadMessage(message)) {
      const mapping = this.opts.stateStore.findByThread(message.chatId, message.rootId, message.threadId);
      if (!mapping) {
        const dirCard = this.opts.stateStore.getDirectoryCard();
        if (dirCard && dirCard.chatId === message.chatId && dirCard.messageId === message.rootId) {
          await this.opts.gateway.replyCardInThread(
            message.rootId,
            buildHeadlessMarkdownCard("置顶对话已自动 Pin 到右上角列表直达；非置顶对话请点击目录卡上的 **拉入聊天**，或直接在主输入框发消息开启新对话。"),
          );
        }
        return;
      }

      if (message.threadId && mapping.threadId !== message.threadId) {
        await this.opts.stateStore.updateThreadId(mapping.conversationId, message.threadId);
      }

      await this.ensureActiveFromUserAction(mapping.conversationId);
      await this.forwardThreadFollowup(mapping, message);
      return;
    }

    // Top-level main chatbox message -> auto-wake + create brand-new Antigravity conversation!
    await this.ensureActiveFromUserAction();
    await this.createConversationFromMainMessage(message);
  }

  async handleCardAction(action: RelayCardAction): Promise<CardActionResult> {
    if (!this.config.allowedOpenIds.includes(action.openId)) {
      return { toast: { type: "warning", content: "仅限主人操作" } };
    }
    if (this.config.relayChatId && this.config.relayChatId !== action.chatId) {
      return { toast: { type: "warning", content: "卡片所在会话与当前配置不匹配" } };
    }
    if (this.seenEvents.has(action.eventId)) {
      return { toast: { type: "info", content: "操作已处理" } };
    }
    this.rememberSeen(this.seenEvents, action.eventId);

    const isAlreadyOpened =
      action.kind === "open_conv" &&
      (() => {
        const existing = this.opts.stateStore.findByConversationId(action.conversationId);
        return Boolean(existing && existing.hasLiveCard === true && existing.chatId === action.chatId);
      })();

    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = this.executeCardAction(action);
    const settledWork = work.finally(() => {
      if (timer) clearTimeout(timer);
    });
    const timeout = new Promise<CardActionResult>(resolve => {
      timer = setTimeout(() => {
        resolve({
          toast: {
            type: "info",
            content:
              action.kind === "open_conv"
                ? isAlreadyOpened
                  ? "正在刷新对话状态..."
                  : "正在拉入聊天..."
                : "正在处理中...",
          },
        });
      }, this.callbackDeadlineMs);
      timer.unref?.();
    });

    return Promise.race([
      settledWork.then(res => res),
      timeout.then(res => {
        // Keep async work running safely and patch target card if needed when it completes.
        void settledWork.then(
          async finalRes => {
            if (finalRes.card) {
              await this.opts.gateway.patchCard(action.messageId, finalRes.card).catch(() => {
                if (action.kind === "refresh_dir" || action.kind === "toggle_relay") {
                  this.lastDirectoryFingerprint = undefined;
                }
              });
            }
          },
          err => {
            this.log(`Background card action failed: ${err instanceof Error ? err.message : String(err)}`);
          },
        );
        return res;
      }),
    ]);
  }

  async handlePreInvocationHook(payload: PreInvocationHookPayload): Promise<{ updated: boolean; reason?: string }> {
    if (!this.opts.stateStore.isActive()) {
      return { updated: false, reason: "inactive" };
    }
    const chatId = this.config.relayChatId;
    if (!chatId) {
      return { updated: false, reason: "unpaired" };
    }

    const incomingUserHash = payload.lastUserInput ? hashLastUserInput(payload.lastUserInput) : undefined;
    const transcriptPath = payload.transcriptPath || getDefaultTranscriptPath(payload.conversationId, this.opts.dataDir);
    let result: { updated: boolean; reason?: string } = { updated: false };
    let shouldRefreshDirectory = false;

    await this.serializeConversation(payload.conversationId, async () => {
      if (!this.opts.stateStore.isActive()) {
        result = { updated: false, reason: "inactive" };
        return;
      }

      let current = this.opts.stateStore.findByConversationId(payload.conversationId);
      let stateUpdated = false;

      if (!current || current.chatId !== chatId) {
        const conv = await this.opts.agyClient.getConversation(payload.conversationId).catch(() => undefined);
        if (!conv || !conv.pinned || conv.archived) {
          result = { updated: false, reason: "unmapped" };
          return;
        }
        // Auto-open live status card for pinned conversation when a desktop turn starts during active handover.
        const latestReply = await extractLatestPlannerReply(transcriptPath);
        const initialExcerpt = latestReply ? makeExcerpt(latestReply.text, 250) : undefined;
        const initialModel =
          payload.modelName ?? latestReply?.model ?? (await extractLatestModelName(transcriptPath));
        const now = new Date().toISOString();
        const cardInput: LiveStatusCardInput = {
          conversationId: conv.conversationId,
          title: conv.title,
          status: "running",
          modelName: initialModel,
          updatedAt: now,
          pinned: true,
        };
        const card = buildLiveStatusCard(cardInput);
        const sent = await this.opts.gateway.sendCard(chatId, card, `auto-pre:${conv.conversationId}:${Date.now()}`);
        const pinnedOk = await this.bestEffortPin(sent.messageId);
        current = await this.opts.stateStore.rebindLiveCard(
          conv.conversationId,
          chatId,
          sent.messageId,
          sent.threadId,
          {
            title: conv.title,
            pinned: true,
            feishuPinned: pinnedOk ? true : undefined,
            hasLiveCard: true,
            status: "running",
            waitingForDependents: false,
            activeSubagentCount: 0,
            activeBackgroundTaskCount: 0,
            lastErrorDetail: undefined,
            lastRenderedCardHash: computeLiveCardFingerprint(cardInput),
            ...(initialModel ? { modelName: initialModel } : {}),
            lastExcerpt: initialExcerpt,
            lastUpdatedAt: now,
            ...(incomingUserHash ? { lastSeenUserHash: incomingUserHash } : {}),
          },
        );
        stateUpdated = true;
        shouldRefreshDirectory = true;
      } else {
        const resolvedModel =
          payload.modelName ??
          current.modelName ??
          (await extractLatestModelName(transcriptPath));
        const statusChanged = current.status !== "running";
        const userHashChanged = Boolean(incomingUserHash && current.lastSeenUserHash !== incomingUserHash);
        const modelChanged = Boolean(resolvedModel && resolvedModel !== current.modelName);
        const waitingChanged =
          Boolean(current.waitingForDependents) ||
          (current.activeSubagentCount ?? 0) > 0 ||
          (current.activeBackgroundTaskCount ?? 0) > 0;
        if (statusChanged || userHashChanged || modelChanged || waitingChanged) {
          const now = new Date().toISOString();
          const next = await this.opts.stateStore.updateConversationMeta(current.conversationId, {
            status: "running",
            waitingForDependents: false,
            activeSubagentCount: 0,
            activeBackgroundTaskCount: 0,
            lastErrorDetail: undefined,
            ...(resolvedModel ? { modelName: resolvedModel } : {}),
            lastUpdatedAt: now,
            ...(incomingUserHash ? { lastSeenUserHash: incomingUserHash } : {}),
          });
          if (next) current = next;
          if ((statusChanged || modelChanged || waitingChanged) && current.hasLiveCard) {
            const cardInput: LiveStatusCardInput = {
              conversationId: current.conversationId,
              title: current.title,
              status: "running",
              modelName: current.modelName,
              updatedAt: now,
              pinned: current.pinned,
            };
            const desiredCardHash = computeLiveCardFingerprint(cardInput);
            if (
              desiredCardHash !== current.lastRenderedCardHash &&
              this.inFlightCardPatches.get(current.conversationId) !== desiredCardHash
            ) {
              try {
                await this.opts.gateway.patchCard(current.threadRootId, buildLiveStatusCard(cardInput));
                await this.opts.stateStore.updateConversationMeta(current.conversationId, {
                  lastRenderedCardHash: desiredCardHash,
                });
              } catch (err) {
                this.log(
                  `Failed to patch live card ${current.threadRootId} in PreInvocation: ${err instanceof Error ? err.message : String(err)}`,
                );
              }
            }
            stateUpdated = true;
          } else if (statusChanged) {
            stateUpdated = true;
          }
        }
      }

      const syncRes = await this.syncTranscriptEntries(current.conversationId, transcriptPath);
      const updated = stateUpdated || syncRes.syncedCount > 0;
      result = {
        updated,
        ...(updated ? {} : { reason: "already_running" }),
      };
    });

    if (shouldRefreshDirectory) {
      this.trackBackground(
        this.refreshDirectoryCardInPlace().catch(err => {
          this.log(`Failed to refresh directory card after PreInvocation: ${err instanceof Error ? err.message : String(err)}`);
        }),
      );
    }
    return result;
  }

  async handleStopHook(payload: StopHookPayload): Promise<{ pushed: boolean; reason?: string }> {
    if (!this.opts.stateStore.isActive()) {
      return { pushed: false, reason: "inactive" };
    }
    const chatId = this.config.relayChatId;
    if (!chatId) {
      return { pushed: false, reason: "unpaired" };
    }

    let result: { pushed: boolean; reason?: string } = { pushed: false };
    let createdLiveCard = false;

    await this.serializeConversation(payload.conversationId, async () => {
      if (!this.opts.stateStore.isActive()) {
        result = { pushed: false, reason: "inactive" };
        return;
      }

      let current = this.opts.stateStore.findByConversationId(payload.conversationId);
      const isFailure = Boolean(payload.error) || isErrorTermination(payload.terminationReason);
      const transcriptPath = payload.transcriptPath || getDefaultTranscriptPath(payload.conversationId, this.opts.dataDir);
      const activeBackgroundTaskCount = !isFailure
        ? await this.getActiveBackgroundTaskCount(transcriptPath)
        : 0;
      const isWaitingForDependents = !isFailure && payload.fullyIdle === false;
      const activeSubagentCount =
        !isFailure && (isWaitingForDependents || activeBackgroundTaskCount > 0)
          ? await this.getActiveSubagentCount(payload.conversationId)
          : 0;
      const hasActiveDependents =
        !isFailure && (activeBackgroundTaskCount > 0 || activeSubagentCount > 0);
      const isEffectivelyWaiting = !isFailure && (isWaitingForDependents || hasActiveDependents);
      const runningDetail = isEffectivelyWaiting
        ? formatRunningDetail(activeSubagentCount, activeBackgroundTaskCount, isWaitingForDependents)
        : undefined;
      const outcome: ReactionOutcome = isFailure ? "failed" : "completed";
      const errorDetail = isFailure ? (payload.error || payload.terminationReason || "执行异常中止") : undefined;

      let convMeta: AgyConversation | undefined;
      let prefetchedBatch: SyncBatch | undefined;
      if (!current || current.chatId !== chatId) {
        convMeta = await this.opts.agyClient.getConversation(payload.conversationId).catch(() => undefined);
        if (!convMeta || !convMeta.pinned || convMeta.archived) {
          result = { pushed: false, reason: "unmapped" };
          return;
        }
        const peekBatch = await extractSyncBatch(transcriptPath, -1);
        if (peekBatch.entries.length === 0 && !isFailure) {
          result = { pushed: false, reason: "no_reply" };
          return;
        }
        prefetchedBatch = peekBatch;
        let latestFromBatch: TranscriptEntry | undefined;
        for (let i = peekBatch.entries.length - 1; i >= 0; i--) {
          if (peekBatch.entries[i].kind === "assistant") {
            latestFromBatch = peekBatch.entries[i];
            break;
          }
        }
        const stopModel =
          payload.modelName ??
          latestFromBatch?.model ??
          (await extractLatestModelName(transcriptPath));
        // Auto-open a live status card for this pinned conversation on first reply during active handover.
        const initialStatus: ConversationCardStatus = isFailure
          ? "error"
          : isEffectivelyWaiting
            ? "running"
            : "idle";
        const initialExcerpt = latestFromBatch ? makeExcerpt(latestFromBatch.text, 250) : undefined;
        const now = new Date().toISOString();
        const cardInput: LiveStatusCardInput = {
          conversationId: convMeta.conversationId,
          title: convMeta.title,
          status: initialStatus,
          runningDetail,
          modelName: stopModel,
          errorDetail,
          updatedAt: now,
          pinned: true,
        };
        const card = buildLiveStatusCard(cardInput);
        const sent = await this.opts.gateway.sendCard(chatId, card, `auto:${convMeta.conversationId}:${Date.now()}`);
        const pinnedOk = await this.bestEffortPin(sent.messageId);
        current = await this.opts.stateStore.rebindLiveCard(
          convMeta.conversationId,
          chatId,
          sent.messageId,
          sent.threadId,
          {
            title: convMeta.title,
            pinned: true,
            feishuPinned: pinnedOk ? true : undefined,
            hasLiveCard: true,
            status: initialStatus,
            waitingForDependents: isWaitingForDependents,
            activeSubagentCount,
            activeBackgroundTaskCount,
            lastErrorDetail: errorDetail,
            lastRenderedCardHash: computeLiveCardFingerprint(cardInput),
            ...(stopModel ? { modelName: stopModel } : {}),
            lastExcerpt: initialExcerpt,
            lastUpdatedAt: now,
          },
        );
        createdLiveCard = true;
      } else {
        convMeta = await this.opts.agyClient.getConversation(payload.conversationId).catch(() => undefined);
      }

      const syncRes = await this.syncTranscriptEntries(current.conversationId, transcriptPath, prefetchedBatch);
      let pushedNewReply = syncRes.syncedCount > 0;

      if (isFailure && syncRes.syncedAssistantCount === 0) {
        const detail = errorDetail ?? "执行异常中止";
        await this.replyCardWithAuditFallback(
          current.threadRootId,
          buildHeadlessMarkdownCard(`⚠️ **桌面端执行中止**\n\n${detail}`),
          () => buildHeadlessMarkdownCard(`⚠️ **桌面端执行中止**\n\n${maskSensitiveForFeishuAudit(detail)}`),
          undefined,
          `stop-error ${current.conversationId}`,
        );
        pushedNewReply = true;
      }

      const nextStatus: ConversationCardStatus = isFailure
        ? "error"
        : isEffectivelyWaiting
          ? "running"
          : "idle";
      let fallbackLatestReply: { text: string; model?: string } | undefined;
      if (!syncRes.latestAssistantReply && !current.lastExcerpt) {
        fallbackLatestReply = await extractLatestPlannerReply(transcriptPath);
      }
      const nextExcerpt = syncRes.latestAssistantReply
        ? makeExcerpt(syncRes.latestAssistantReply.text, 250)
        : fallbackLatestReply
          ? makeExcerpt(fallbackLatestReply.text, 250)
          : current.lastExcerpt;
      const nextModel =
        payload.modelName ??
        syncRes.latestAssistantReply?.model ??
        fallbackLatestReply?.model ??
        (await extractLatestModelName(transcriptPath)) ??
        current.modelName;
      const nextTitle = convMeta?.title ?? current.title;
      const nextPinned = convMeta?.pinned ?? current.pinned;
      const now = new Date().toISOString();

      const updatedMapping = await this.opts.stateStore.updateConversationMeta(current.conversationId, {
        title: nextTitle,
        pinned: nextPinned,
        status: nextStatus,
        waitingForDependents: isWaitingForDependents,
        activeSubagentCount,
        activeBackgroundTaskCount,
        lastErrorDetail: errorDetail,
        ...(nextModel ? { modelName: nextModel } : {}),
        lastExcerpt: nextExcerpt,
        lastUpdatedAt: now,
      });

      if (updatedMapping?.hasLiveCard) {
        const cardInput: LiveStatusCardInput = {
          conversationId: updatedMapping.conversationId,
          title: updatedMapping.title,
          status: nextStatus,
          runningDetail,
          modelName: nextModel,
          errorDetail,
          updatedAt: now,
          pinned: nextPinned,
        };
        const desiredCardHash = computeLiveCardFingerprint(cardInput);
        if (
          desiredCardHash !== updatedMapping.lastRenderedCardHash &&
          this.inFlightCardPatches.get(updatedMapping.conversationId) !== desiredCardHash
        ) {
          try {
            await this.opts.gateway.patchCard(updatedMapping.threadRootId, buildLiveStatusCard(cardInput));
            await this.opts.stateStore.updateConversationMeta(updatedMapping.conversationId, {
              lastRenderedCardHash: desiredCardHash,
            });
          } catch (err) {
            this.log(
              `Failed to patch live card ${updatedMapping.threadRootId} in Stop: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }

      if (isFailure || (!hasActiveDependents && (payload.fullyIdle !== false || pushedNewReply))) {
        const pendingIds = await this.opts.stateStore.consumePendingMessages(current.conversationId);
        for (const msgId of pendingIds) {
          this.trackBackground(this.reactions.finished(msgId, outcome));
        }
      }

      result = { pushed: pushedNewReply };
    });

    if (createdLiveCard) {
      this.trackBackground(
        this.refreshDirectoryCardInPlace().catch(err => {
          this.log(`Failed to refresh directory card after Stop: ${err instanceof Error ? err.message : String(err)}`);
        }),
      );
    }
    return result;
  }

  async handleAskQuestionHook(payload: AskQuestionHookPayload): Promise<{ pushed: boolean; reason?: string }> {
    if (!this.opts.stateStore.isActive()) {
      return { pushed: false, reason: "inactive" };
    }
    const chatId = this.config.relayChatId;
    if (!chatId) {
      return { pushed: false, reason: "unpaired" };
    }
    if (!payload.questions?.length) {
      return { pushed: false, reason: "empty_questions" };
    }

    let result: { pushed: boolean; reason?: string } = { pushed: false };
    let createdLiveCard = false;

    await this.serializeConversation(payload.conversationId, async () => {
      if (!this.opts.stateStore.isActive()) {
        result = { pushed: false, reason: "inactive" };
        return;
      }

      let current = this.opts.stateStore.findByConversationId(payload.conversationId);
      if (!current || current.chatId !== chatId) {
        const convMeta = await this.opts.agyClient.getConversation(payload.conversationId).catch(() => undefined);
        if (!convMeta || !convMeta.pinned || convMeta.archived) {
          result = { pushed: false, reason: "unmapped" };
          return;
        }
        const transcriptPath = getDefaultTranscriptPath(convMeta.conversationId, this.opts.dataDir);
        const askModel = await extractLatestModelName(transcriptPath);
        const now = new Date().toISOString();
        const cardInput: LiveStatusCardInput = {
          conversationId: convMeta.conversationId,
          title: convMeta.title,
          status: "waiting",
          modelName: askModel,
          updatedAt: now,
          pinned: true,
        };
        const card = buildLiveStatusCard(cardInput);
        const sent = await this.opts.gateway.sendCard(chatId, card, `ask:${convMeta.conversationId}:${Date.now()}`);
        const pinnedOk = await this.bestEffortPin(sent.messageId);
        current = await this.opts.stateStore.rebindLiveCard(
          convMeta.conversationId,
          chatId,
          sent.messageId,
          sent.threadId,
          {
            title: convMeta.title,
            pinned: true,
            feishuPinned: pinnedOk ? true : undefined,
            hasLiveCard: true,
            status: "waiting",
            waitingForDependents: false,
            activeSubagentCount: 0,
            activeBackgroundTaskCount: 0,
            lastErrorDetail: undefined,
            lastRenderedCardHash: computeLiveCardFingerprint(cardInput),
            ...(askModel ? { modelName: askModel } : {}),
            lastUpdatedAt: now,
          },
        );
        createdLiveCard = true;
      }

      const lines: string[] = [`❓ **「${current.title}」需要你确认**`];
      payload.questions.forEach((q, idx) => {
        lines.push("");
        lines.push(`**${idx + 1}. ${q.question}**${q.isMultiSelect ? "（可多选）" : ""}`);
        q.options.forEach((opt, optIdx) => {
          lines.push(`- ${optIdx + 1}) ${opt}`);
        });
      });
      lines.push("");
      lines.push("请直接在本 Thread 回复你的选择。");

      const questionBody = lines.join("\n");
      await this.replyCardWithAuditFallback(
        current.threadRootId,
        buildHeadlessMarkdownCard(questionBody),
        () => buildHeadlessMarkdownCard(maskSensitiveForFeishuAudit(questionBody)),
        undefined,
        `ask-question ${current.conversationId}`,
      );

      const now = new Date().toISOString();
      const updated = await this.opts.stateStore.updateConversationMeta(current.conversationId, {
        status: "waiting",
        waitingForDependents: false,
        activeSubagentCount: 0,
        activeBackgroundTaskCount: 0,
        lastErrorDetail: undefined,
        lastUpdatedAt: now,
      });
      if (updated?.hasLiveCard) {
        const cardInput: LiveStatusCardInput = {
          conversationId: updated.conversationId,
          title: updated.title,
          status: "waiting",
          modelName: updated.modelName,
          updatedAt: now,
          pinned: updated.pinned,
        };
        const desiredCardHash = computeLiveCardFingerprint(cardInput);
        if (
          desiredCardHash !== updated.lastRenderedCardHash &&
          this.inFlightCardPatches.get(updated.conversationId) !== desiredCardHash
        ) {
          try {
            await this.opts.gateway.patchCard(updated.threadRootId, buildLiveStatusCard(cardInput));
            await this.opts.stateStore.updateConversationMeta(updated.conversationId, {
              lastRenderedCardHash: desiredCardHash,
            });
          } catch (err) {
            this.log(
              `Failed to patch live card ${updated.threadRootId} in AskQuestion: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }

      result = { pushed: true };
    });

    if (createdLiveCard) {
      this.trackBackground(
        this.refreshDirectoryCardInPlace().catch(err => {
          this.log(`Failed to refresh directory card after AskQuestion: ${err instanceof Error ? err.message : String(err)}`);
        }),
      );
    }
    return result;
  }

  runTracked<T>(work: () => Promise<T>): Promise<T> {
    const promise = work();
    this.trackBackground(promise);
    return promise;
  }

  async waitForIdle(): Promise<void> {
    while (this.conversationChains.size > 0 || this.backgroundSyncs.size > 0) {
      await Promise.all([
        ...this.conversationChains.values(),
        ...this.backgroundSyncs,
        this.directoryChain,
        this.relaySwitchChain,
      ]);
    }
    await this.directoryChain;
    await this.relaySwitchChain;
    await this.reactions.waitForIdle();
    await this.opts.stateStore.flush();
  }

  private requirePairedChatId(): string {
    if (!this.config.relayChatId) {
      throw new Error(
        "RELAY_CHAT_ID is not configured yet. Send a message in your 1v1 bot private chat to auto-pair, or configure RELAY_CHAT_ID in ~/.config/agy-lark-relay/.env.",
      );
    }
    return this.config.relayChatId;
  }

  private async tryAutoPair(message: IncomingMessage): Promise<boolean> {
    if (this.config.allowedOpenIds.length > 0 && !this.config.allowedOpenIds.includes(message.openId)) {
      return false;
    }
    if (this.config.relayChatId && this.config.relayChatId !== message.chatId) {
      return false;
    }

    if (message.group) {
      let chatInfo;
      try {
        chatInfo = await this.opts.gateway.getChatInfo(message.chatId);
      } catch {
        return false;
      }
      if (!chatInfo || chatInfo.user_count !== "1" || chatInfo.bot_count !== "1") {
        return false;
      }
    }

    const nextAllowed = this.config.allowedOpenIds.length > 0 ? this.config.allowedOpenIds : [message.openId];
    const nextChatId = this.config.relayChatId ?? message.chatId;

    await this.saveEnv(this.config.envPath, {
      ALLOWED_OPEN_IDS: nextAllowed.join(","),
      RELAY_CHAT_ID: nextChatId,
    });
    this.config = {
      ...this.config,
      allowedOpenIds: nextAllowed,
      relayChatId: nextChatId,
    };
    this.log(`Auto-paired ${message.group ? "private relay group" : "1v1 P2P chat"} and owner.`);
    return true;
  }

  private async ensureActiveFromUserAction(skipConversationId?: string): Promise<void> {
    if (this.opts.stateStore.isActive()) return;
    const gen = ++this.relaySwitchGeneration;
    await this.opts.stateStore.setActive(true);
    this.trackBackground(this.syncCardsAfterAutoWakeup(skipConversationId, gen));
  }

  private async syncCardsAfterAutoWakeup(skipConversationId?: string, gen?: number): Promise<void> {
    const chatId = this.config.relayChatId;
    if (!chatId) return;
    const shouldContinue = () =>
      gen !== undefined ? this.isRelaySwitchCurrent(gen, true) : this.opts.stateStore.isActive();

    await this.serializeRelaySwitch(async () => {
      if (!shouldContinue()) return;
      const conversations = await this.opts.agyClient.listConversations().catch(() => undefined);
      if (!shouldContinue()) return;
      const byId = new Map((conversations ?? []).map(c => [c.conversationId, c]));

      const candidates = this.opts.stateStore
        .listMappings()
        .filter(
          mapping =>
            mapping.chatId === chatId &&
            mapping.hasLiveCard &&
            (!skipConversationId || mapping.conversationId !== skipConversationId),
        );

      await runWithConcurrency(candidates, LIVE_CARD_PATCH_CONCURRENCY, async mapping => {
        if (!shouldContinue()) return;
        await this.serializeConversation(mapping.conversationId, async () => {
          if (!shouldContinue()) return;
          const current = this.opts.stateStore.findByConversationId(mapping.conversationId);
          if (!current || current.chatId !== chatId || !current.hasLiveCard) return;

          const conv = byId.get(current.conversationId);
          const transcriptPath = getDefaultTranscriptPath(current.conversationId, this.opts.dataDir);
          const activeSubagentCount = await this.getActiveSubagentCount(current.conversationId);
          const activeBackgroundTaskCount = await this.getActiveBackgroundTaskCount(transcriptPath);
          const { effectivelyRunning, waitingForDependents, runningDetail } = this.resolveEffectiveRunningState(
            conv,
            activeSubagentCount,
            activeBackgroundTaskCount,
            current,
          );
          const nextStatus: ConversationCardStatus = effectivelyRunning
            ? "running"
            : current.status === "waiting" || current.status === "error"
              ? current.status
              : "idle";
          const nextErrorDetail = nextStatus === "error" ? current.lastErrorDetail : undefined;
          const nextUpdatedAt = pickLatestIso(conv?.updateTime, current.lastUpdatedAt);
          await this.opts.stateStore.updateConversationMeta(current.conversationId, {
            status: nextStatus,
            pinned: conv?.pinned ?? current.pinned,
            waitingForDependents,
            activeSubagentCount,
            activeBackgroundTaskCount,
            lastErrorDetail: nextErrorDetail,
            lastUpdatedAt: nextUpdatedAt,
          });
          const cardInput: LiveStatusCardInput = {
            conversationId: current.conversationId,
            title: conv?.title ?? current.title,
            status: nextStatus,
            runningDetail,
            modelName: current.modelName,
            errorDetail: nextErrorDetail,
            updatedAt: nextUpdatedAt,
            pinned: conv?.pinned ?? current.pinned,
          };
          await this.opts.gateway
            .patchCard(current.threadRootId, buildLiveStatusCard(cardInput))
            .then(async () => {
              await this.opts.stateStore.updateConversationMeta(current.conversationId, {
                lastRenderedCardHash: computeLiveCardFingerprint(cardInput),
              });
            })
            .catch(() => undefined);
        });
      });

      if (shouldContinue()) {
        await this.refreshDirectoryCardInPlace({ conversations }).catch(() => undefined);
      }
    });
  }

  private trackBackground(promise: Promise<unknown>): void {
    const wrapped = promise.then(
      () => undefined,
      () => undefined,
    );
    this.backgroundSyncs.add(wrapped);
    void wrapped.finally(() => this.backgroundSyncs.delete(wrapped));
  }

  private async executeCommand(message: IncomingMessage, command: RelayCommand): Promise<void> {
    if (command === "ls") {
      await this.reactions.received(message.messageId);
      try {
        await this.summonDirectoryCard();
        await this.reactions.finished(message.messageId, "completed");
      } catch (error) {
        await this.reactions.finished(message.messageId, "failed");
        const detail = error instanceof Error ? error.message : String(error);
        await this.replySystemMessage(message, `⚠️ 刷新对话目录卡失败：${detail}`);
      }
      return;
    }

    if (command === "on") {
      await this.reactions.received(message.messageId);
      try {
        const summary = await this.handover();
        await this.reactions.finished(message.messageId, "completed");
        if (!isThreadMessage(message) && summary.directoryAction === "patched") {
          const detailParts: string[] = [];
          if (summary.createdCards > 0) detailParts.push(`新拉入 ${summary.createdCards} 张置顶活卡片`);
          if (summary.patchedCards > 0) detailParts.push(`刷新 ${summary.patchedCards} 张活卡片`);
          await this.replySystemMessage(
            message,
            `🟢 已开启全局交接（已原地刷新目录卡${detailParts.length > 0 ? `，${detailParts.join("，")}` : ""}）。`,
          );
        }
      } catch (error) {
        await this.reactions.finished(message.messageId, "failed");
        const detail = error instanceof Error ? error.message : String(error);
        await this.replySystemMessage(message, `⚠️ 开启交接失败：${detail}`);
      }
      return;
    }

    if (command === "off") {
      await this.reactions.received(message.messageId);
      const res = await this.handback();
      await this.reactions.finished(message.messageId, "completed");
      if (!isThreadMessage(message)) {
        await this.replySystemMessage(
          message,
          `⚪ 已关闭交接并静音（已原地变灰目录卡${res.patchedCards > 0 ? `与 ${res.patchedCards} 张活卡片` : ""}）。`,
        );
      }
      return;
    }

    if (command === "reset") {
      await this.reactions.received(message.messageId);
      try {
        await this.reset();
        await this.reactions.finished(message.messageId, "completed");
      } catch (error) {
        await this.reactions.finished(message.messageId, "failed");
        const detail = error instanceof Error ? error.message : String(error);
        await this.replySystemMessage(message, `⚠️ 重置接力状态失败：${detail}`);
      }
      return;
    }

    const status = this.getStatus();
    const lines = [
      `**状态**：${status.active ? "🟢 接力中" : "⚪ 未交接（桌面端控制中）"}`,
      `**飞书长连接**：${status.feishuConnected ? "在线" : "未连接"}（${status.domain}）`,
      `**目录卡**：${status.directoryCardMessageId ? "已创建" : "尚未创建（发送 `/ls` 召唤）"}`,
      `**已打开/映射对话**：${status.mappedCount} 个`,
    ];
    if (status.mappings.length > 0) {
      lines.push("", ...status.mappings.slice(0, 12).map((m, idx) => `${idx + 1}. ${m.title}`));
    }
    const card = buildHeadlessMarkdownCard(lines.join("\n"));
    if (isThreadMessage(message)) {
      await this.opts.gateway.replyCardInThread(message.rootId, card);
    } else {
      await this.opts.gateway.sendCard(message.chatId, card);
    }
  }

  private async executeCardAction(action: RelayCardAction): Promise<CardActionResult> {
    if (action.kind === "refresh_dir") {
      const conversations = await this.opts.agyClient.listConversations();
      await this.syncLiveCardPins(action.chatId, conversations);
      const { card, fingerprint } = this.buildDirectoryCardPayload(action.chatId, conversations);
      const currentDir = this.opts.stateStore.getDirectoryCard();
      if (currentDir && currentDir.messageId !== action.messageId) {
        await this.opts.gateway
          .patchCard(currentDir.messageId, card)
          .then(() => {
            this.lastDirectoryFingerprint = fingerprint;
          })
          .catch(() => undefined);
        return { toast: { type: "info", content: "已刷新最新目录卡" } };
      }
      this.lastDirectoryFingerprint = fingerprint;
      return {
        toast: { type: "success", content: "已刷新对话目录" },
        card,
      };
    }

    if (action.kind === "toggle_relay") {
      const wasActive = this.opts.stateStore.isActive();
      const desiredActive = action.target ? action.target === "on" : !wasActive;
      const gen = ++this.relaySwitchGeneration;

      await this.opts.stateStore.setActive(desiredActive);

      const currentDir = this.opts.stateStore.getDirectoryCard();
      const isCurrentDirCard = !currentDir || currentDir.messageId === action.messageId;

      let conversations: AgyConversation[] | undefined;
      try {
        conversations = await this.opts.agyClient.listConversations();
      } catch (err) {
        this.log(
          `Failed to list conversations during toggle_relay (${desiredActive ? "on" : "off"}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      let card: Record<string, unknown> | undefined;
      if (conversations) {
        const built = this.buildDirectoryCardPayload(action.chatId, conversations);
        if (isCurrentDirCard) {
          card = built.card;
          this.lastDirectoryFingerprint = built.fingerprint;
        } else if (currentDir) {
          this.trackBackground(
            this.opts.gateway
              .patchCard(currentDir.messageId, built.card)
              .then(() => {
                if (this.isRelaySwitchCurrent(gen, desiredActive)) {
                  this.lastDirectoryFingerprint = built.fingerprint;
                }
              })
              .catch(err => {
                this.log(
                  `Failed to patch latest directory card during toggle_relay: ${err instanceof Error ? err.message : String(err)}`,
                );
              }),
          );
        }
      }

      this.trackBackground(
        this.serializeRelaySwitch(async () => {
          if (!this.isRelaySwitchCurrent(gen, desiredActive)) return;

          if (desiredActive) {
            let convList = conversations;
            if (!convList) {
              try {
                convList = await this.opts.agyClient.listConversations();
              } catch (err) {
                this.log(
                  `Failed to list conversations for background handover sweep: ${err instanceof Error ? err.message : String(err)}`,
                );
                return;
              }
            }
            if (!this.isRelaySwitchCurrent(gen, true)) return;

            const reconciled = await this.reconcilePinnedAndLiveCards(action.chatId, convList, {
              forcePatchExisting: !wasActive,
              autoOpenPinned: true,
              requireActive: true,
              shouldContinue: () => this.isRelaySwitchCurrent(gen, true),
              concurrency: LIVE_CARD_PATCH_CONCURRENCY,
            });

            if (reconciled.openedPinned > 0 && this.isRelaySwitchCurrent(gen, true)) {
              await this.refreshDirectoryCardInPlace({ conversations: convList }).catch(err => {
                this.log(
                  `Failed to refresh directory card after background handover sweep: ${err instanceof Error ? err.message : String(err)}`,
                );
              });
            }
          } else {
            await this.greyOutLiveCards(action.chatId, {
              forcePatch: wasActive,
              shouldContinue: () => this.isRelaySwitchCurrent(gen, false),
            });
          }
        }),
      );

      const toastContent = desiredActive
        ? wasActive
          ? "交接已开启"
          : "已开启全局交接"
        : wasActive
          ? "已关闭交接（桌面端控制中）"
          : "交接已关闭（桌面端控制中）";

      return {
        toast: {
          type: desiredActive ? "success" : "info",
          content: toastContent,
        },
        ...(isCurrentDirCard && card ? { card } : {}),
      };
    }

    return this.handleOpenConversationAction(action);
  }

  private async handleOpenConversationAction(
    action: Extract<RelayCardAction, { kind: "open_conv" }>,
  ): Promise<CardActionResult> {
    const wasInactive = !this.opts.stateStore.isActive();
    let wakeGen: number | undefined;
    if (wasInactive) {
      wakeGen = ++this.relaySwitchGeneration;
      await this.opts.stateStore.setActive(true);
    }

    let openedTitle = action.conversationId;
    let refreshedExisting = false;
    let openedIsPinned = false;

    await this.serializeConversation(action.conversationId, async () => {
      const existing = this.opts.stateStore.findByConversationId(action.conversationId);
      let conv = await this.opts.agyClient.getConversation(action.conversationId).catch(() => undefined);
      if (!conv) {
        const list = await this.opts.agyClient.listConversations().catch(() => []);
        conv = list.find(c => c.conversationId === action.conversationId);
      }

      openedTitle = conv?.title ?? existing?.title ?? action.conversationId;
      const transcriptPath = getDefaultTranscriptPath(action.conversationId, this.opts.dataDir);
      const activeSubagentCount = await this.getActiveSubagentCount(action.conversationId);
      const activeBackgroundTaskCount = await this.getActiveBackgroundTaskCount(transcriptPath);
      const { effectivelyRunning, waitingForDependents, runningDetail } = this.resolveEffectiveRunningState(
        conv,
        activeSubagentCount,
        activeBackgroundTaskCount,
        existing,
      );
      const status: ConversationCardStatus = effectivelyRunning
        ? "running"
        : existing?.status === "waiting" || existing?.status === "error"
          ? existing.status
          : "idle";
      const nextErrorDetail = status === "error" ? existing?.lastErrorDetail : undefined;
      const pinned = Boolean(conv ? conv.pinned && !conv.archived : existing?.pinned);
      openedIsPinned = pinned;
      const now = new Date().toISOString();
      const updatedAt = conv?.updateTime ?? existing?.lastUpdatedAt ?? now;

      if (existing && existing.hasLiveCard === true && existing.chatId === action.chatId) {
        refreshedExisting = true;

        // Reuse the existing live card in place: sync missed turns into its Thread, patch fresh status/model, and keep Pin drawer 1-to-1 with Desktop Pinned.
        const syncRes = await this.syncTranscriptEntries(action.conversationId, transcriptPath);
        const latestReply = syncRes.latestAssistantReply ?? (await extractLatestPlannerReply(transcriptPath));
        const excerpt = latestReply ? makeExcerpt(latestReply.text, 250) : existing.lastExcerpt;
        const modelName =
          latestReply?.model ??
          (await extractLatestModelName(transcriptPath)) ??
          existing.modelName;

        let feishuPinned = existing.feishuPinned;
        if (pinned && !feishuPinned) {
          const pinnedOk = await this.bestEffortPin(existing.threadRootId);
          if (pinnedOk) feishuPinned = true;
        } else if (!pinned && feishuPinned === true) {
          const unpinnedOk = await this.bestEffortUnpin(existing.threadRootId);
          if (unpinnedOk) feishuPinned = false;
        }

        await this.opts.stateStore.updateConversationMeta(action.conversationId, {
          title: openedTitle,
          pinned,
          status,
          waitingForDependents,
          activeSubagentCount,
          activeBackgroundTaskCount,
          lastErrorDetail: nextErrorDetail,
          ...(modelName ? { modelName } : {}),
          lastExcerpt: excerpt,
          lastUpdatedAt: updatedAt,
          ...(feishuPinned !== undefined ? { feishuPinned } : {}),
        });

        const cardInput: LiveStatusCardInput = {
          conversationId: action.conversationId,
          title: openedTitle,
          status,
          runningDetail,
          modelName,
          errorDetail: nextErrorDetail,
          updatedAt,
          pinned,
        };
        const liveCard = buildLiveStatusCard(cardInput);
        await this.opts.gateway.patchCard(existing.threadRootId, liveCard);
        await this.opts.stateStore.updateConversationMeta(action.conversationId, {
          lastRenderedCardHash: computeLiveCardFingerprint(cardInput),
        });
        return;
      }

      const latestReply = await extractLatestPlannerReply(transcriptPath);
      const excerpt = latestReply ? makeExcerpt(latestReply.text, 250) : existing?.lastExcerpt;
      const modelName =
        latestReply?.model ??
        (await extractLatestModelName(transcriptPath)) ??
        existing?.modelName;
      const cardInput: LiveStatusCardInput = {
        conversationId: action.conversationId,
        title: openedTitle,
        status,
        runningDetail,
        modelName,
        errorDetail: nextErrorDetail,
        updatedAt,
        pinned,
      };
      const liveCard = buildLiveStatusCard(cardInput);
      const sent = await this.opts.gateway.sendCard(action.chatId, liveCard);
      // Keep Feishu Pin drawer strictly 1-to-1 with Directory Card + Desktop-pinned conversations.
      const pinnedOk = pinned ? await this.bestEffortPin(sent.messageId) : false;

      await this.opts.stateStore.rebindLiveCard(
        action.conversationId,
        action.chatId,
        sent.messageId,
        sent.threadId,
        {
          title: openedTitle,
          pinned,
          feishuPinned: pinnedOk ? true : false,
          status,
          waitingForDependents,
          activeSubagentCount,
          activeBackgroundTaskCount,
          lastErrorDetail: nextErrorDetail,
          lastRenderedCardHash: computeLiveCardFingerprint(cardInput),
          hasLiveCard: true,
          ...(modelName ? { modelName } : {}),
          lastExcerpt: excerpt,
          lastUpdatedAt: updatedAt,
        },
      );

      // Lazily sync any unsynced desktop rounds (<=5 full, >5 omitted notice + last 3 rounds).
      await this.syncTranscriptEntries(action.conversationId, transcriptPath);
    });

    await this.refreshDirectoryCardInPlace().catch(() => undefined);

    if (wasInactive && wakeGen !== undefined) {
      this.trackBackground(this.syncCardsAfterAutoWakeup(action.conversationId, wakeGen));
    }

    const shortTitle = clipChars(openedTitle, 16);
    return {
      toast: {
        type: "success",
        content: refreshedExisting
          ? openedIsPinned
            ? `已刷新「${shortTitle}」，可从右上角 Pin 列表直达`
            : `已刷新「${shortTitle}」`
          : `已拉入聊天：「${shortTitle}」`,
      },
    };
  }

  private async forwardThreadFollowup(mapping: ConversationMapping, message: IncomingMessage): Promise<void> {
    this.trackBackground(this.reactions.received(message.messageId));
    this.trackBackground(this.reactions.working(message.messageId));

    let runningCardTarget:
      | { conversationId: string; threadRootId: string; card: Record<string, unknown>; cardHash: string }
      | undefined;

    await this.serializeConversation(mapping.conversationId, async () => {
      try {
        const { promptContent } = await this.preparePrompt(message);
        if (!promptContent) {
          this.trackBackground(this.reactions.finished(message.messageId, "failed"));
          await this.opts.gateway
            .replyCardInThread(
              mapping.threadRootId,
              buildHeadlessMarkdownCard(
                "⚠️ 附件图片下载或校验失败（仅支持 15MB 以内的 PNG/JPEG/GIF/WEBP 图片），未发送到桌面端。",
              ),
            )
            .catch(() => undefined);
          return;
        }

        const now = new Date().toISOString();
        const updated = await this.opts.stateStore.updateConversationMeta(mapping.conversationId, {
          status: "running",
          waitingForDependents: false,
          activeSubagentCount: 0,
          activeBackgroundTaskCount: 0,
          lastErrorDetail: undefined,
          lastUpdatedAt: now,
        });

        const originFingerprints = this.buildFeishuOriginFingerprints(message.text, promptContent);
        await this.opts.stateStore.recordFeishuUserFingerprints(mapping.conversationId, originFingerprints);
        await this.opts.stateStore.recordPendingMessage(mapping.conversationId, message.messageId);
        await this.opts.agyClient.sendUserMessage(mapping.conversationId, promptContent);

        if (updated?.hasLiveCard) {
          const cardInput: LiveStatusCardInput = {
            conversationId: updated.conversationId,
            title: updated.title,
            status: "running",
            modelName: updated.modelName,
            updatedAt: now,
            pinned: updated.pinned,
          };
          const cardHash = computeLiveCardFingerprint(cardInput);
          if (
            cardHash !== updated.lastRenderedCardHash &&
            this.inFlightCardPatches.get(updated.conversationId) !== cardHash
          ) {
            this.inFlightCardPatches.set(updated.conversationId, cardHash);
            runningCardTarget = {
              conversationId: updated.conversationId,
              threadRootId: updated.threadRootId,
              card: buildLiveStatusCard(cardInput),
              cardHash,
            };
          }
        }
      } catch (error) {
        await this.removePendingMessage(mapping.conversationId, message.messageId);
        this.trackBackground(this.reactions.finished(message.messageId, "failed"));
        const reason = error instanceof Error ? error.message : String(error);
        await this.opts.gateway
          .replyCardInThread(
            mapping.threadRootId,
            buildHeadlessMarkdownCard(`⚠️ 无法将消息投递到桌面端对话「${mapping.title}」：\n\n${reason}`),
          )
          .catch(() => undefined);
      }
    });

    if (runningCardTarget) {
      const target = runningCardTarget;
      this.trackBackground(
        this.opts.gateway
          .patchCard(target.threadRootId, target.card)
          .then(async () => {
            const latest = this.opts.stateStore.findByConversationId(target.conversationId);
            if (latest && latest.threadRootId === target.threadRootId) {
              await this.opts.stateStore.updateConversationMeta(target.conversationId, {
                lastRenderedCardHash: target.cardHash,
              });
            }
          })
          .catch(err => {
            this.log(`Failed to patch running live card ${target.threadRootId}: ${err instanceof Error ? err.message : String(err)}`);
          })
          .finally(() => {
            if (this.inFlightCardPatches.get(target.conversationId) === target.cardHash) {
              this.inFlightCardPatches.delete(target.conversationId);
            }
          }),
      );
    }
  }

  private async createConversationFromMainMessage(message: IncomingMessage): Promise<void> {
    this.trackBackground(this.reactions.received(message.messageId));
    this.trackBackground(this.reactions.working(message.messageId));

    try {
      const { promptContent } = await this.preparePrompt(message);
      if (!promptContent) {
        this.trackBackground(this.reactions.finished(message.messageId, "failed"));
        await this.opts.gateway
          .replyCardInThread(
            message.messageId,
            buildHeadlessMarkdownCard(
              "⚠️ 附件图片下载或校验失败（仅支持 15MB 以内的 PNG/JPEG/GIF/WEBP 图片），未创建新对话。",
            ),
          )
          .catch(() => undefined);
        return;
      }

      const fallbackTitle = makeExcerpt(message.text || "新对话", 40) || "新对话";
      const originFingerprints = this.buildFeishuOriginFingerprints(message.text, promptContent);
      const created = await this.opts.agyClient.createConversation({
        prompt: promptContent,
        ...(this.config.defaultModel ? { model: this.config.defaultModel } : {}),
      });

      const title =
        created.title && created.title !== created.conversationId.slice(0, 8)
          ? created.title
          : fallbackTitle;
      const now = new Date().toISOString();

      await this.opts.stateStore.upsertMapping({
        conversationId: created.conversationId,
        threadRootId: message.messageId,
        threadId: message.threadId,
        chatId: message.chatId,
        title,
        pinned: false,
        hasLiveCard: false,
        status: "running",
        lastUpdatedAt: now,
        feishuUserFingerprints: originFingerprints,
        pendingMessageIds: [message.messageId],
      });

      this.trackBackground(
        this.refreshDirectoryCardInPlace().catch(err => {
          this.log(`Failed to refresh directory card: ${err instanceof Error ? err.message : String(err)}`);
        }),
      );
    } catch (error) {
      this.trackBackground(this.reactions.finished(message.messageId, "failed"));
      const reason = error instanceof Error ? error.message : String(error);
      await this.opts.gateway
        .replyCardInThread(
          message.messageId,
          buildHeadlessMarkdownCard(`⚠️ 创建新桌面端对话失败：\n\n${reason}`),
        )
        .catch(() => undefined);
    }
  }

  private buildFeishuOriginFingerprints(rawText: string, formattedPrompt?: string): string[] {
    const candidates: string[] = [];
    const addVariants = (value?: string) => {
      if (!value || !value.trim()) return;
      candidates.push(computeUserTextFingerprint(value));
      const trimmed = value.replace(/\r\n/g, "\n").trim();
      const truncated = truncateDesktopUserInput(trimmed);
      if (truncated !== trimmed) {
        candidates.push(computeUserTextFingerprint(truncated));
      }
    };
    addVariants(rawText);
    addVariants(formattedPrompt);
    return [...new Set(candidates)];
  }

  private async syncTranscriptEntries(
    conversationId: string,
    transcriptPath: string,
    prefetchedBatch?: SyncBatch,
  ): Promise<{
    syncedCount: number;
    syncedUserCount: number;
    syncedAssistantCount: number;
    latestAssistantReply?: TranscriptEntry;
    latestStepIndex: number;
  }> {
    const mapping = this.opts.stateStore.findByConversationId(conversationId);
    if (!mapping) {
      return { syncedCount: 0, syncedUserCount: 0, syncedAssistantCount: 0, latestStepIndex: -1 };
    }

    const afterStepIndex = mapping.lastSyncedStep ?? mapping.lastPushedStep ?? -1;
    const batch = prefetchedBatch ?? (await extractSyncBatch(transcriptPath, afterStepIndex));
    if (batch.entries.length === 0) {
      return {
        syncedCount: 0,
        syncedUserCount: 0,
        syncedAssistantCount: 0,
        latestStepIndex: afterStepIndex,
      };
    }

    const entriesToEmit: TranscriptEntry[] = [];
    for (const entry of batch.entries) {
      if (entry.kind === "user") {
        const candidates: string[] = [];
        if (entry.fingerprint) candidates.push(entry.fingerprint);
        if (entry.text) candidates.push(computeUserTextFingerprint(entry.text));
        const isFeishuOrigin = await this.opts.stateStore.consumeFeishuUserFingerprint(conversationId, candidates);
        if (isFeishuOrigin) {
          continue;
        }
      }
      entriesToEmit.push(entry);
    }

    if (entriesToEmit.length === 0) {
      if (batch.latestStepIndex > afterStepIndex) {
        await this.opts.stateStore.markSynced(conversationId, batch.latestStepIndex);
      }
      return {
        syncedCount: 0,
        syncedUserCount: 0,
        syncedAssistantCount: 0,
        latestStepIndex: Math.max(afterStepIndex, batch.latestStepIndex),
      };
    }

    let latestThreadId = mapping.threadId;
    let syncedCount = 0;
    let syncedUserCount = 0;
    let syncedAssistantCount = 0;
    let latestAssistantReply: TranscriptEntry | undefined;

    if (batch.omittedRounds > 0) {
      const omitRes = await this.opts.gateway.replyCardInThread(
        mapping.threadRootId,
        buildOmittedHistoryNotice(batch.omittedRounds),
        `sync:${conversationId}:${mapping.threadRootId}:omit:${batch.latestStepIndex}`,
      );
      if (omitRes.threadId) latestThreadId = omitRes.threadId;
    }

    for (const entry of entriesToEmit) {
      if (entry.kind === "user") {
        const imageKeys = await this.uploadLocalImagePaths(entry.imagePaths);
        const key = `sync:${conversationId}:${mapping.threadRootId}:user:${entry.stepIndex}`;
        const replyRes = await this.replyCardWithAuditFallback(
          mapping.threadRootId,
          buildDesktopUserCard(entry.text, { hasImage: entry.hasImage, imageKeys }),
          () => buildDesktopUserCard(maskSensitiveForFeishuAudit(entry.text), { hasImage: entry.hasImage, imageKeys }),
          key,
          `user ${conversationId} step=${entry.stepIndex}`,
        );
        if (replyRes.threadId) latestThreadId = replyRes.threadId;
        await this.opts.stateStore.markSynced(conversationId, entry.stepIndex);
        syncedCount++;
        syncedUserCount++;
      } else {
        const resolvedText = await this.resolveReplyMarkdownImages(entry.text);
        const chunks = splitMarkdownChunks(resolvedText);
        for (let i = 0; i < chunks.length; i++) {
          const chunk = chunks[i];
          const key = `sync:${conversationId}:${mapping.threadRootId}:assistant:${entry.stepIndex}:${i}`;
          const replyRes = await this.replyCardWithAuditFallback(
            mapping.threadRootId,
            buildHeadlessMarkdownCard(chunk),
            () => buildHeadlessMarkdownCard(maskSensitiveForFeishuAudit(chunk)),
            key,
            `assistant ${conversationId} step=${entry.stepIndex} part=${i}`,
          );
          if (replyRes.threadId) latestThreadId = replyRes.threadId;
        }
        await this.opts.stateStore.markSynced(conversationId, entry.stepIndex, entry.hash);
        syncedCount++;
        syncedAssistantCount++;
        latestAssistantReply = entry;
      }
    }

    if (batch.latestStepIndex > afterStepIndex) {
      await this.opts.stateStore.markSynced(conversationId, batch.latestStepIndex);
    }

    if (latestThreadId && latestThreadId !== mapping.threadId) {
      await this.opts.stateStore.updateThreadId(conversationId, latestThreadId);
    }

    return {
      syncedCount,
      syncedUserCount,
      syncedAssistantCount,
      latestAssistantReply,
      latestStepIndex: Math.max(afterStepIndex, batch.latestStepIndex),
    };
  }

  private async replyCardWithAuditFallback(
    threadRootId: string,
    normalCard: Record<string, unknown>,
    buildMaskedCard: () => Record<string, unknown>,
    key: string | undefined,
    contextLabel: string,
  ): Promise<{ messageId: string; threadId?: string }> {
    try {
      return await this.opts.gateway.replyCardInThread(threadRootId, normalCard, key);
    } catch (error) {
      if (!isFeishuContentAuditError(error)) {
        throw error;
      }
      this.log(
        `Feishu content audit (code 230028) blocked ${contextLabel}; retrying with sensitive data masked.`,
      );
      try {
        return await this.opts.gateway.replyCardInThread(
          threadRootId,
          buildMaskedCard(),
          key ? `${key}:masked` : undefined,
        );
      } catch (maskedError) {
        if (!isFeishuContentAuditError(maskedError)) {
          throw maskedError;
        }
        this.log(
          `Masked retry still blocked by Feishu content audit (code 230028) for ${contextLabel}; sending fallback notice.`,
        );
        return await this.opts.gateway.replyCardInThread(
          threadRootId,
          buildHeadlessMarkdownCard(FEISHU_AUDIT_FALLBACK_NOTICE),
          key ? `${key}:audit_fallback` : undefined,
        );
      }
    }
  }

  private async uploadLocalImagePaths(paths?: string[]): Promise<string[]> {
    const uploadImage = this.opts.gateway.uploadImage;
    if (!uploadImage || !paths?.length) {
      return [];
    }

    const keys: string[] = [];
    const seen = new Set<string>();

    for (const rawPath of paths) {
      if (keys.length >= MAX_UPLOAD_IMAGES_PER_REPLY) break;
      const localPath = resolveLocalImagePath(rawPath);
      if (!localPath || seen.has(localPath)) continue;
      seen.add(localPath);

      const meta = await inspectLocalImageFile(localPath);
      if (!meta) continue;

      const uploaded = await uploadImage(localPath).catch(err => {
        this.log(`Desktop image upload failed (${localPath}): ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
      });
      if (uploaded && imageKeyPattern.test(uploaded)) {
        keys.push(uploaded);
      }
    }

    return keys;
  }

  private async resolveReplyMarkdownImages(markdownText: string): Promise<string> {
    const uploadImage = this.opts.gateway.uploadImage;
    if (!uploadImage || !markdownText.includes("![")) {
      return markdownText;
    }

    const lines = markdownText.replace(/\r\n/g, "\n").split("\n");
    const uploadedByPath = new Map<string, string | undefined>();
    let uploadedUniqueCount = 0;
    let inCodeBlock = false;
    let fenceChar = "";
    let fenceLen = 0;

    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      if (inCodeBlock) {
        const trimmed = line.trim();
        if (trimmed.length >= fenceLen && trimmed.startsWith(fenceChar.repeat(fenceLen)) && /^(`+|~+)$/.test(trimmed)) {
          inCodeBlock = false;
          fenceChar = "";
          fenceLen = 0;
        }
        continue;
      }

      const fenceOpen = line.match(/^[ \t]*(`{3,}|~{3,})/);
      if (fenceOpen) {
        inCodeBlock = true;
        fenceChar = fenceOpen[1][0];
        fenceLen = fenceOpen[1].length;
        continue;
      }

      if (!line.includes("![")) continue;

      const matches = [...line.matchAll(MD_IMAGE_TOKEN_RE)];
      if (matches.length === 0) continue;

      let rebuilt = "";
      let cursor = 0;
      for (const match of matches) {
        const start = match.index ?? 0;
        const full = match[0];
        const alt = match[1] ?? "";
        const rawTarget = match[2] ?? "";
        rebuilt += line.slice(cursor, start);

        const localPath = resolveLocalImagePath(rawTarget);
        let replacement = full;
        if (localPath) {
          let imgKey: string | undefined;
          if (uploadedByPath.has(localPath)) {
            imgKey = uploadedByPath.get(localPath);
          } else if (uploadedUniqueCount < MAX_UPLOAD_IMAGES_PER_REPLY) {
            const meta = await inspectLocalImageFile(localPath);
            if (!meta) {
              uploadedByPath.set(localPath, undefined);
            } else {
              uploadedUniqueCount++;
              const uploaded = await uploadImage(localPath).catch(err => {
                this.log(`Reply image upload failed (${localPath}): ${err instanceof Error ? err.message : String(err)}`);
                return undefined;
              });
              imgKey = uploaded && imageKeyPattern.test(uploaded) ? uploaded : undefined;
              uploadedByPath.set(localPath, imgKey);
            }
          }
          if (imgKey) {
            replacement = `![${alt}](${imgKey})`;
          }
        }

        rebuilt += replacement;
        cursor = start + full.length;
      }
      rebuilt += line.slice(cursor);
      lines[idx] = rebuilt;
    }

    return lines.join("\n");
  }

  private async preparePrompt(message: IncomingMessage): Promise<{ promptContent?: string }> {
    const downloadedPaths: string[] = [];
    let failedImages = 0;

    if (message.imageKeys?.length) {
      for (let i = 0; i < message.imageKeys.length; i++) {
        const saved = await this.opts.gateway.downloadImage(
          message.messageId,
          message.imageKeys[i],
          this.config.mediaDir,
          i,
        );
        if (saved) downloadedPaths.push(saved.path);
        else failedImages++;
      }
    }

    return {
      promptContent: this.formatInjectedPrompt(message.text, downloadedPaths, failedImages),
    };
  }

  private buildDirectoryCardPayload(
    chatId: string,
    conversations: AgyConversation[],
  ): { card: Record<string, unknown>; fingerprint: string } {
    const snapshot = this.opts.stateStore.getSnapshot();
    const openedConversationIds = this.getOpenedConversationIds(snapshot.mappings, chatId);
    const fingerprint = computeDirectoryFingerprint({
      active: snapshot.active,
      conversations,
      mappings: snapshot.mappings,
      openedConversationIds,
    });
    const card = buildDirectoryCard({
      active: snapshot.active,
      conversations,
      mappings: snapshot.mappings,
      openedConversationIds,
      updatedAt: new Date().toISOString(),
    });
    return { card, fingerprint };
  }

  private async greyOutLiveCards(
    chatId: string,
    options: { forcePatch?: boolean; shouldContinue?: () => boolean } = {},
  ): Promise<number> {
    let patchedCards = 0;
    const candidates = this.opts.stateStore
      .listMappings()
      .filter(mapping => mapping.chatId === chatId && mapping.hasLiveCard);

    await runWithConcurrency(candidates, LIVE_CARD_PATCH_CONCURRENCY, async mapping => {
      if (options.shouldContinue && !options.shouldContinue()) return;
      await this.serializeConversation(mapping.conversationId, async () => {
        if (options.shouldContinue && !options.shouldContinue()) return;
        const current = this.opts.stateStore.findByConversationId(mapping.conversationId);
        if (!current || current.chatId !== chatId || !current.hasLiveCard) return;

        const cardInput: LiveStatusCardInput = {
          conversationId: current.conversationId,
          title: current.title,
          status: "inactive",
          modelName: current.modelName,
          updatedAt: current.lastUpdatedAt,
          pinned: current.pinned,
        };
        const desiredCardHash = computeLiveCardFingerprint(cardInput);
        if (!options.forcePatch && current.lastRenderedCardHash === desiredCardHash) {
          return;
        }
        const card = buildLiveStatusCard(cardInput);
        try {
          await this.opts.gateway.patchCard(current.threadRootId, card);
          patchedCards++;
          await this.opts.stateStore.updateConversationMeta(current.conversationId, {
            lastRenderedCardHash: desiredCardHash,
          });
        } catch (err) {
          this.log(
            `Failed to grey out live card ${current.threadRootId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      });
    });

    return patchedCards;
  }

  private async reconcilePinnedAndLiveCards(
    chatId: string,
    conversations: AgyConversation[],
    options: {
      forcePatchExisting: boolean;
      autoOpenPinned: boolean;
      requireActive?: boolean;
      backfillMissedTurns?: boolean;
      shouldContinue?: () => boolean;
      concurrency?: number;
    },
  ): Promise<{
    openedPinned: number;
    patchedCards: number;
    failedCards: number;
    pinnedCount: number;
    unpinnedCount: number;
    backfilledEntries: number;
    healedStuckCount: number;
    conversations: HandoverSummary["conversations"];
  }> {
    const byId = new Map(conversations.map(c => [c.conversationId, c]));
    const newlyCreatedIds = new Set<string>();
    const results: HandoverSummary["conversations"] = [];
    let openedPinned = 0;
    let patchedCards = 0;
    let failedCards = 0;
    let pinnedCount = 0;
    let unpinnedCount = 0;
    let backfilledEntries = 0;
    let healedStuckCount = 0;

    if (options.autoOpenPinned) {
      for (const conv of conversations) {
        if (options.shouldContinue && !options.shouldContinue()) break;
        if (!conv.pinned || conv.archived) continue;
        try {
          await this.serializeConversation(conv.conversationId, async () => {
            if (options.shouldContinue && !options.shouldContinue()) return;
            if (options.requireActive && !this.opts.stateStore.isActive()) return;
            const existing = this.opts.stateStore.findByConversationId(conv.conversationId);
            if (existing && existing.chatId === chatId && existing.hasLiveCard === true) {
              return;
            }

            const transcriptPath = getDefaultTranscriptPath(conv.conversationId, this.opts.dataDir);
            const latestReply = await extractLatestPlannerReply(transcriptPath);
            const excerpt = latestReply ? makeExcerpt(latestReply.text, 250) : existing?.lastExcerpt;
            const modelName =
              latestReply?.model ??
              (await extractLatestModelName(transcriptPath)) ??
              existing?.modelName;
            const activeSubagentCount = await this.getActiveSubagentCount(conv.conversationId);
            const activeBackgroundTaskCount = await this.getActiveBackgroundTaskCount(transcriptPath);
            const { effectivelyRunning, waitingForDependents, runningDetail } = this.resolveEffectiveRunningState(
              conv,
              activeSubagentCount,
              activeBackgroundTaskCount,
              existing,
            );
            const status: ConversationCardStatus = effectivelyRunning
              ? "running"
              : existing?.status === "waiting" || existing?.status === "error"
                ? existing.status
                : "idle";
            const errorDetail = status === "error" ? existing?.lastErrorDetail : undefined;
            const updatedAt = pickLatestIso(conv.updateTime, existing?.lastUpdatedAt);

            const cardInput: LiveStatusCardInput = {
              conversationId: conv.conversationId,
              title: conv.title,
              status,
              runningDetail,
              modelName,
              errorDetail,
              updatedAt,
              pinned: true,
            };
            const liveCard = buildLiveStatusCard(cardInput);
            const sent = await this.opts.gateway.sendCard(chatId, liveCard);
            const pinnedOk = await this.bestEffortPin(sent.messageId);
            await this.opts.stateStore.rebindLiveCard(
              conv.conversationId,
              chatId,
              sent.messageId,
              sent.threadId,
              {
                title: conv.title,
                pinned: true,
                feishuPinned: pinnedOk ? true : undefined,
                hasLiveCard: true,
                status,
                waitingForDependents,
                activeSubagentCount,
                activeBackgroundTaskCount,
                lastErrorDetail: errorDetail,
                lastRenderedCardHash: computeLiveCardFingerprint(cardInput),
                ...(modelName ? { modelName } : {}),
                lastExcerpt: excerpt,
                lastUpdatedAt: updatedAt,
              },
            );
            newlyCreatedIds.add(conv.conversationId);
            openedPinned++;
            if (pinnedOk) pinnedCount++;
            results.push({
              conversationId: conv.conversationId,
              title: conv.title,
              threadRootId: sent.messageId,
              status: "created",
            });
          });
        } catch (err) {
          failedCards++;
          this.log(
            `Failed to create pinned live card for ${conv.conversationId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    const mappingsToReconcile = this.opts.stateStore
      .listMappings()
      .filter(mapping => mapping.chatId === chatId && !newlyCreatedIds.has(mapping.conversationId));

    await runWithConcurrency(
      mappingsToReconcile,
      options.concurrency ?? LIVE_CARD_PATCH_CONCURRENCY,
      async mapping => {
        if (options.shouldContinue && !options.shouldContinue()) return;
        try {
          await this.serializeConversation(mapping.conversationId, async () => {
            if (options.shouldContinue && !options.shouldContinue()) return;
            if (options.requireActive && !this.opts.stateStore.isActive()) return;
          const current = this.opts.stateStore.findByConversationId(mapping.conversationId);
          if (!current || current.chatId !== chatId) return;

          const liveConv = byId.get(current.conversationId);
          const isDesktopPinned = Boolean(liveConv && liveConv.pinned && !liveConv.archived);
          const nextTitle = liveConv?.title ?? current.title;
          const transcriptPath = getDefaultTranscriptPath(current.conversationId, this.opts.dataDir);
          const activeSubagentCount = await this.getActiveSubagentCount(current.conversationId);
          const activeBackgroundTaskCount = await this.getActiveBackgroundTaskCount(transcriptPath);
          const { effectivelyRunning, waitingForDependents, runningDetail } = this.resolveEffectiveRunningState(
            liveConv,
            activeSubagentCount,
            activeBackgroundTaskCount,
            current,
          );
          const nextStatus: ConversationCardStatus = effectivelyRunning
            ? "running"
            : current.status === "waiting" || current.status === "error"
              ? current.status
              : "idle";
          const nextErrorDetail = nextStatus === "error" ? current.lastErrorDetail : undefined;
          const nextUpdatedAt = pickLatestIso(liveConv?.updateTime, current.lastUpdatedAt);
          let nextModelName = current.modelName;
          let nextExcerpt = current.lastExcerpt;

          if (options.backfillMissedTurns) {
            const shouldBackfill =
              current.lastSyncedStep !== undefined ||
              current.lastPushedStep !== undefined ||
              current.status === "running" ||
              (current.pendingMessageIds?.length ?? 0) > 0 ||
              Boolean(liveConv?.updateTime && current.lastUpdatedAt && liveConv.updateTime > current.lastUpdatedAt);
            if (shouldBackfill) {
              try {
                const syncRes = await this.syncTranscriptEntries(current.conversationId, transcriptPath);
                if (syncRes.syncedCount > 0) {
                  backfilledEntries += syncRes.syncedCount;
                  if (syncRes.latestAssistantReply) {
                    nextExcerpt = makeExcerpt(syncRes.latestAssistantReply.text, 250);
                    if (syncRes.latestAssistantReply.model) {
                      nextModelName = syncRes.latestAssistantReply.model;
                    }
                  }
                }
              } catch (err) {
                this.log(
                  `Periodic backfill failed for ${current.conversationId}: ${err instanceof Error ? err.message : String(err)}`,
                );
              }
            }
          }

          if (options.forcePatchExisting || !nextModelName) {
            const freshModel = await extractLatestModelName(transcriptPath);
            if (freshModel) nextModelName = freshModel;
          }

          const desktopIdleWhileStuck = Boolean(
            options.backfillMissedTurns &&
              liveConv &&
              !effectivelyRunning &&
              (current.status === "running" || (current.pendingMessageIds?.length ?? 0) > 0),
          );

          if (!current.hasLiveCard) {
            const metaChanged =
              options.forcePatchExisting ||
              nextTitle !== current.title ||
              nextStatus !== current.status ||
              nextModelName !== current.modelName ||
              nextExcerpt !== current.lastExcerpt ||
              isDesktopPinned !== Boolean(current.pinned) ||
              waitingForDependents !== Boolean(current.waitingForDependents) ||
              activeSubagentCount !== (current.activeSubagentCount ?? 0) ||
              activeBackgroundTaskCount !== (current.activeBackgroundTaskCount ?? 0) ||
              nextErrorDetail !== current.lastErrorDetail;
            if (metaChanged) {
              await this.opts.stateStore.updateConversationMeta(current.conversationId, {
                title: nextTitle,
                pinned: isDesktopPinned,
                status: nextStatus,
                waitingForDependents,
                activeSubagentCount,
                activeBackgroundTaskCount,
                lastErrorDetail: nextErrorDetail,
                ...(nextModelName ? { modelName: nextModelName } : {}),
                ...(nextExcerpt !== undefined ? { lastExcerpt: nextExcerpt } : {}),
                lastUpdatedAt: nextUpdatedAt,
              });
            }
            if (desktopIdleWhileStuck) {
              const pendingIds = await this.opts.stateStore.consumePendingMessages(current.conversationId);
              for (const msgId of pendingIds) {
                this.trackBackground(this.reactions.finished(msgId, "completed"));
              }
              healedStuckCount++;
            }
            results.push({
              conversationId: current.conversationId,
              title: nextTitle,
              threadRootId: current.threadRootId,
              status: "reused",
            });
            return;
          }

          let nextFeishuPinned = current.feishuPinned;
          if (isDesktopPinned && !current.feishuPinned) {
            const pinnedOk = await this.bestEffortPin(current.threadRootId);
            if (pinnedOk) {
              nextFeishuPinned = true;
              pinnedCount++;
            }
          } else if (!isDesktopPinned && current.feishuPinned === true) {
            const unpinnedOk = await this.bestEffortUnpin(current.threadRootId);
            if (unpinnedOk) {
              nextFeishuPinned = false;
              unpinnedCount++;
            }
          }

          const cardInput: LiveStatusCardInput = {
            conversationId: current.conversationId,
            title: nextTitle,
            status: nextStatus,
            runningDetail,
            modelName: nextModelName,
            errorDetail: nextErrorDetail,
            updatedAt: nextUpdatedAt,
            pinned: isDesktopPinned,
          };
          const desiredCardHash = computeLiveCardFingerprint(cardInput);
          const needsCardPatch =
            options.forcePatchExisting ||
            (desiredCardHash !== current.lastRenderedCardHash &&
              this.inFlightCardPatches.get(current.conversationId) !== desiredCardHash);
          const metaChanged =
            options.forcePatchExisting ||
            nextTitle !== current.title ||
            nextStatus !== current.status ||
            nextModelName !== current.modelName ||
            isDesktopPinned !== Boolean(current.pinned) ||
            nextExcerpt !== current.lastExcerpt ||
            nextFeishuPinned !== current.feishuPinned ||
            waitingForDependents !== Boolean(current.waitingForDependents) ||
            activeSubagentCount !== (current.activeSubagentCount ?? 0) ||
            activeBackgroundTaskCount !== (current.activeBackgroundTaskCount ?? 0) ||
            nextErrorDetail !== current.lastErrorDetail;

          if (metaChanged) {
            await this.opts.stateStore.updateConversationMeta(current.conversationId, {
              title: nextTitle,
              pinned: isDesktopPinned,
              status: nextStatus,
              waitingForDependents,
              activeSubagentCount,
              activeBackgroundTaskCount,
              lastErrorDetail: nextErrorDetail,
              ...(nextModelName ? { modelName: nextModelName } : {}),
              ...(nextExcerpt !== undefined ? { lastExcerpt: nextExcerpt } : {}),
              lastUpdatedAt: nextUpdatedAt,
              ...(nextFeishuPinned !== undefined ? { feishuPinned: nextFeishuPinned } : {}),
            });
          }

          let didPatchCard = false;
          if (needsCardPatch) {
            const card = buildLiveStatusCard(cardInput);
            try {
              await this.opts.gateway.patchCard(current.threadRootId, card);
              patchedCards++;
              didPatchCard = true;
              await this.opts.stateStore.updateConversationMeta(current.conversationId, {
                lastRenderedCardHash: desiredCardHash,
                lastUpdatedAt: nextUpdatedAt,
              });
            } catch (err) {
              failedCards++;
              this.log(
                `Failed to patch live card ${current.threadRootId}: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }

          if (desktopIdleWhileStuck) {
            const pendingIds = await this.opts.stateStore.consumePendingMessages(current.conversationId);
            for (const msgId of pendingIds) {
              this.trackBackground(this.reactions.finished(msgId, "completed"));
            }
            healedStuckCount++;
          }

          results.push({
            conversationId: current.conversationId,
            title: nextTitle,
            threadRootId: current.threadRootId,
            status: didPatchCard ? "patched" : "reused",
          });
          });
        } catch (err) {
          failedCards++;
          this.log(
            `Failed to reconcile live card ${mapping.conversationId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      },
    );

    return {
      openedPinned,
      patchedCards,
      failedCards,
      pinnedCount,
      unpinnedCount,
      backfilledEntries,
      healedStuckCount,
      conversations: results,
    };
  }

  private async ensureDirectoryCardUpdated(
    conversations: AgyConversation[],
    options: { createIfMissing: boolean; skipMessageId?: string },
  ): Promise<{ messageId?: string; action: "patched" | "created" }> {
    const chatId = this.requirePairedChatId();
    let result: { messageId?: string; action: "patched" | "created" } = { action: "patched" };

    await this.serializeDirectory(async () => {
      const { card, fingerprint } = this.buildDirectoryCardPayload(chatId, conversations);

      const currentDir = this.opts.stateStore.getDirectoryCard();
      if (currentDir && currentDir.chatId === chatId) {
        if (options.skipMessageId && currentDir.messageId === options.skipMessageId) {
          result = { messageId: currentDir.messageId, action: "patched" };
          return;
        }
        try {
          await this.opts.gateway.patchCard(currentDir.messageId, card);
          this.lastDirectoryFingerprint = fingerprint;
          result = { messageId: currentDir.messageId, action: "patched" };
          return;
        } catch {
          if (!options.createIfMissing) return;
        }
      }

      if (!options.createIfMissing) return;

      if (currentDir) {
        await this.opts.gateway.unpinMessage(currentDir.messageId).catch(() => undefined);
      }
      const sent = await this.opts.gateway.sendCard(chatId, card);
      await this.opts.stateStore.setDirectoryCard(chatId, sent.messageId);
      this.lastDirectoryFingerprint = fingerprint;
      await this.opts.gateway.pinMessage(sent.messageId).catch(() => undefined);
      result = { messageId: sent.messageId, action: "created" };
    });

    return result;
  }

  private async refreshDirectoryCardInPlace(options: {
    conversations?: AgyConversation[];
    skipMessageId?: string;
  } = {}): Promise<void> {
    const chatId = this.config.relayChatId;
    const currentDir = this.opts.stateStore.getDirectoryCard();
    if (!chatId || !currentDir || currentDir.chatId !== chatId) return;
    if (options.skipMessageId && currentDir.messageId === options.skipMessageId) return;

    await this.serializeDirectory(async () => {
      const latestDir = this.opts.stateStore.getDirectoryCard();
      if (!latestDir || latestDir.chatId !== chatId) return;
      if (options.skipMessageId && latestDir.messageId === options.skipMessageId) return;

      const conversations = options.conversations ?? (await this.opts.agyClient.listConversations());
      const { card, fingerprint } = this.buildDirectoryCardPayload(chatId, conversations);
      await this.opts.gateway.patchCard(latestDir.messageId, card);
      this.lastDirectoryFingerprint = fingerprint;
    });
  }

  private getOpenedConversationIds(
    mappings: Record<string, ConversationMapping>,
    chatId = this.config.relayChatId,
  ): Set<string> {
    const opened = new Set<string>();
    if (!chatId) return opened;
    for (const mapping of Object.values(mappings)) {
      if (mapping.hasLiveCard === true && mapping.chatId === chatId) {
        opened.add(mapping.conversationId);
      }
    }
    return opened;
  }

  private async bestEffortPin(messageId: string, label = "live card"): Promise<boolean> {
    try {
      await this.opts.gateway.pinMessage(messageId);
      return true;
    } catch (err) {
      this.log(`Pin ${label} (${messageId}) skipped/failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  private async bestEffortUnpin(messageId: string, label = "live card"): Promise<boolean> {
    try {
      await this.opts.gateway.unpinMessage(messageId);
      return true;
    } catch (err) {
      this.log(`Unpin ${label} (${messageId}) skipped/failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  private async syncLiveCardPins(chatId: string, conversations: AgyConversation[]): Promise<void> {
    const byId = new Map(conversations.map(c => [c.conversationId, c]));
    for (const mapping of this.opts.stateStore.listMappings()) {
      if (mapping.chatId !== chatId || !mapping.hasLiveCard) continue;
      const liveConv = byId.get(mapping.conversationId);
      const isDesktopPinned = Boolean(liveConv && liveConv.pinned && !liveConv.archived);

      if (isDesktopPinned && !mapping.feishuPinned) {
        const pinnedOk = await this.bestEffortPin(mapping.threadRootId);
        if (pinnedOk) {
          await this.opts.stateStore.updateConversationMeta(mapping.conversationId, {
            pinned: true,
            feishuPinned: true,
          });
        }
      } else if (!isDesktopPinned && mapping.feishuPinned === true) {
        const unpinnedOk = await this.bestEffortUnpin(mapping.threadRootId);
        if (unpinnedOk) {
          await this.opts.stateStore.updateConversationMeta(mapping.conversationId, {
            pinned: false,
            feishuPinned: false,
          });
        }
      }
    }
  }

  private async replySystemMessage(message: IncomingMessage, text: string): Promise<void> {
    if (isThreadMessage(message)) {
      await this.opts.gateway.replyCardInThread(message.rootId, buildHeadlessMarkdownCard(text));
    } else {
      await this.opts.gateway.sendMessage(message.chatId, text);
    }
  }

  private formatInjectedPrompt(text: string, imagePaths: string[], failedImages: number): string | undefined {
    const trimmed = text.trim();
    const parts: string[] = [];
    if (trimmed) {
      parts.push(trimmed);
    }
    if (imagePaths.length > 0) {
      const header = trimmed
        ? "附带图片（请先使用 read_file 查看以下本地图片文件后再回复）："
        : "用户从飞书发送了图片，请先使用 read_file 查看以下本地图片文件后再回复：";
      parts.push(`${header}\n${imagePaths.map(p => `- ${p}`).join("\n")}`);
    }
    if (failedImages > 0 && parts.length > 0) {
      parts.push(`（另有 ${failedImages} 张图片下载或格式校验失败，已忽略）`);
    }
    return parts.length > 0 ? parts.join("\n\n") : undefined;
  }

  private async removePendingMessage(conversationId: string, messageId: string): Promise<void> {
    const existing = this.opts.stateStore.findByConversationId(conversationId);
    if (!existing?.pendingMessageIds?.includes(messageId)) return;
    await this.opts.stateStore.upsertMapping({
      ...existing,
      pendingMessageIds: existing.pendingMessageIds.filter(id => id !== messageId),
    });
  }

  private serializeConversation(conversationId: string, work: () => Promise<void>): Promise<void> {
    const previous = this.conversationChains.get(conversationId) ?? Promise.resolve();
    const next = previous.then(work, work);
    const tail = next.catch(() => undefined);
    this.conversationChains.set(conversationId, tail);
    void tail.finally(() => {
      if (this.conversationChains.get(conversationId) === tail) {
        this.conversationChains.delete(conversationId);
      }
    });
    return next;
  }

  private serializeDirectory(work: () => Promise<void>): Promise<void> {
    const next = this.directoryChain.then(work, work);
    this.directoryChain = next.catch(() => undefined);
    return next;
  }

  private serializeRelaySwitch(work: () => Promise<void>): Promise<void> {
    const next = this.relaySwitchChain.then(work, work);
    this.relaySwitchChain = next.catch(() => undefined);
    return next;
  }

  private isRelaySwitchCurrent(gen: number, expectedActive: boolean): boolean {
    return this.relaySwitchGeneration === gen && this.opts.stateStore.isActive() === expectedActive;
  }

  private async getActiveSubagentCount(conversationId: string): Promise<number> {
    if (!this.opts.agyClient.countActiveChildConversations) return 0;
    try {
      const count = await this.opts.agyClient.countActiveChildConversations(conversationId);
      return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
    } catch {
      return 0;
    }
  }

  private async getActiveBackgroundTaskCount(transcriptPath: string): Promise<number> {
    const lsSessionStartedAt = this.opts.stateStore.getLsSessionStartedAt();
    const parsedMin = lsSessionStartedAt ? Date.parse(lsSessionStartedAt) : Number.NaN;
    const minCreatedAtMs = Number.isFinite(parsedMin) ? parsedMin : undefined;
    try {
      return await countActiveBackgroundTasks(transcriptPath, {
        ...(minCreatedAtMs !== undefined ? { minCreatedAtMs } : {}),
      });
    } catch {
      return 0;
    }
  }

  private resolveEffectiveRunningState(
    liveConv: AgyConversation | undefined,
    activeSubagentCount: number,
    activeBackgroundTaskCount: number,
    current?: ConversationMapping,
  ): {
    effectivelyRunning: boolean;
    waitingForDependents: boolean;
    runningDetail?: string;
  } {
    const parentRunning = Boolean(liveConv?.running);
    let waitingForDependents = Boolean(current?.waitingForDependents);

    if (parentRunning) {
      waitingForDependents = false;
    } else if (
      liveConv &&
      liveConv.running === false &&
      activeSubagentCount === 0 &&
      activeBackgroundTaskCount === 0 &&
      waitingForDependents
    ) {
      const liveTs = liveConv.updateTime ? Date.parse(liveConv.updateTime) : Number.NaN;
      const lastTs = current?.lastUpdatedAt ? Date.parse(current.lastUpdatedAt) : Number.NaN;
      if (
        (Number.isFinite(liveTs) && Number.isFinite(lastTs) && liveTs > lastTs) ||
        (!Number.isFinite(liveTs) && Boolean(liveConv.updateTime && current?.lastUpdatedAt && liveConv.updateTime > current.lastUpdatedAt))
      ) {
        waitingForDependents = false;
      }
    }

    const effectivelyRunning =
      parentRunning || activeSubagentCount > 0 || activeBackgroundTaskCount > 0 || waitingForDependents;
    const runningDetail = !parentRunning
      ? formatRunningDetail(activeSubagentCount, activeBackgroundTaskCount, waitingForDependents)
      : undefined;

    return { effectivelyRunning, waitingForDependents, runningDetail };
  }

  private rememberSeen(set: Set<string>, key: string): void {
    set.add(key);
    if (set.size > 4096) {
      const oldest = set.values().next().value;
      if (oldest) set.delete(oldest);
    }
  }
}
