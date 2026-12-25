import { setTimeout as delay } from "node:timers/promises";
import { createAgyClient } from "./agy-client.js";
import { loadConfigSync, validateConfigCredentials } from "./config.js";
import { startControlServer } from "./control.js";
import { createFeishuGateway } from "./feishu/gateway.js";
import { RelayEngine } from "./relay.js";
import { StateStore } from "./state.js";
import type { FeishuGateway } from "./types.js";
import { consumePendingRecoveryNotify } from "./watchdog.js";

const PLUGIN_VERSION = "2.7.4";
const PERIODIC_SYNC_INTERVAL_MS = 30_000;

function log(message: string): void {
  const ts = new Date().toISOString();
  console.error(`[agy-lark-relay ${ts}] ${message}`);
}

async function main(): Promise<void> {
  const config = loadConfigSync();
  const stateStore = new StateStore(config.statePath);
  const lsRecord = await stateStore.recordLsAddress(process.env.ANTIGRAVITY_LS_ADDRESS);
  if (lsRecord.changed) {
    log(
      `Detected Antigravity LS restart (address=${process.env.ANTIGRAVITY_LS_ADDRESS}, sessionStartedAt=${lsRecord.lsSessionStartedAt}).`,
    );
  }
  const agyClient = createAgyClient();

  let gateway: FeishuGateway | undefined;
  let engine: RelayEngine | undefined;
  let shuttingDown = false;

  const notConfigured = () =>
    new Error("Feishu credentials are not configured yet. Run `agy-lark-relay install`.");

  const createPlaceholderGateway = (): FeishuGateway => ({
    async start() {},
    close() {},
    isConnected: () => false,
    async sendMessage() {
      throw notConfigured();
    },
    async sendCard() {
      throw notConfigured();
    },
    async patchCard() {
      throw notConfigured();
    },
    async replyInThread() {
      throw notConfigured();
    },
    async replyCardInThread() {
      throw notConfigured();
    },
    async pinMessage() {},
    async unpinMessage() {},
    async addReaction() {
      return undefined;
    },
    async removeReaction() {},
    async downloadImage() {
      return undefined;
    },
    async uploadImage() {
      return undefined;
    },
    async getChatInfo() {
      return undefined;
    },
    async verifyCredentials() {
      throw new Error("Feishu credentials are not configured yet.");
    },
  });

  const activeGateway: FeishuGateway = {
    start: handlers => (gateway ?? createPlaceholderGateway()).start(handlers),
    close: () => gateway?.close(),
    isConnected: () => gateway?.isConnected() ?? false,
    sendMessage: (chatId, text, key) => (gateway ?? createPlaceholderGateway()).sendMessage(chatId, text, key),
    sendCard: (chatId, card, key) => (gateway ?? createPlaceholderGateway()).sendCard(chatId, card, key),
    patchCard: (messageId, card) => (gateway ?? createPlaceholderGateway()).patchCard(messageId, card),
    replyInThread: (rootId, text, key) => (gateway ?? createPlaceholderGateway()).replyInThread(rootId, text, key),
    replyCardInThread: (rootId, card, key) =>
      (gateway ?? createPlaceholderGateway()).replyCardInThread(rootId, card, key),
    pinMessage: messageId => (gateway ?? createPlaceholderGateway()).pinMessage(messageId),
    unpinMessage: messageId => (gateway ?? createPlaceholderGateway()).unpinMessage(messageId),
    addReaction: (messageId, emojiType) => (gateway ?? createPlaceholderGateway()).addReaction(messageId, emojiType),
    removeReaction: (messageId, reactionId) =>
      (gateway ?? createPlaceholderGateway()).removeReaction(messageId, reactionId),
    downloadImage: (messageId, imageKey, destDir, index) =>
      (gateway ?? createPlaceholderGateway()).downloadImage(messageId, imageKey, destDir, index),
    uploadImage: filePath => (gateway ?? createPlaceholderGateway()).uploadImage?.(filePath) ?? Promise.resolve(undefined),
    getChatInfo: chatId => (gateway ?? createPlaceholderGateway()).getChatInfo(chatId),
    verifyCredentials: () => (gateway ?? createPlaceholderGateway()).verifyCredentials(),
  };

  engine = new RelayEngine({
    config,
    stateStore,
    gateway: activeGateway,
    agyClient,
    log,
  });

  let checkedWatchdogRecovery = false;
  async function maybeNotifyWatchdogRecovery(): Promise<void> {
    if (checkedWatchdogRecovery) return;
    checkedWatchdogRecovery = true;
    try {
      const notice = await consumePendingRecoveryNotify(config.configDir);
      if (!notice) return;
      const freshConfig = engine!.getConfig();
      const chatId = freshConfig.relayChatId;
      if (!engine!.isPaired() || !chatId || !stateStore.isActive()) {
        log(
          `Cleared watchdog recovery notice (triggeredAt=${notice.triggeredAt}) without notifying (paired=${engine!.isPaired()}, active=${stateStore.isActive()}).`,
        );
        return;
      }
      log(`Watchdog recovery detected (triggeredAt=${notice.triggeredAt}, reason=${notice.reason}); notifying Feishu.`);
      await activeGateway
        .sendMessage(
          chatId,
          "⚡ 检测到 Antigravity 异常退出，看门狗已自动拉起并恢复飞书连接。",
          `watchdog-recovery:${notice.triggeredAt}`,
        )
        .catch(error => {
          log(`Failed to send watchdog recovery notice: ${error instanceof Error ? error.message : String(error)}`);
        });
      void engine!.syncPinnedAndDirectoryIfChanged().catch(error => {
        log(`Post-recovery sync failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    } catch (error) {
      log(`Watchdog recovery check failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function connectFeishu(): Promise<void> {
    const freshConfig = engine!.reloadConfig();
    const credError = validateConfigCredentials(freshConfig);
    if (credError) {
      log(`Waiting for configuration: ${credError}`);
      return;
    }

    gateway?.close();
    const nextGateway = createFeishuGateway({
      appId: freshConfig.appId,
      appSecret: freshConfig.appSecret,
      domain: freshConfig.domain,
      botOpenId: freshConfig.botOpenId,
      log,
    });
    gateway = nextGateway;

    await nextGateway.start({
      onMessage: message => engine!.handleIncomingMessage(message),
      onCardAction: action => engine!.handleCardAction(action),
      onDisconnect: error => {
        log(`Feishu WebSocket disconnected: ${error.message}`);
        if (!shuttingDown) {
          void scheduleReconnect();
        }
      },
    });
    log(`Feishu WebSocket connected (domain=${freshConfig.domain}, paired=${engine!.isPaired()}).`);
    await maybeNotifyWatchdogRecovery();
  }

  let reconnecting = false;
  async function scheduleReconnect(): Promise<void> {
    if (reconnecting || shuttingDown) return;
    reconnecting = true;
    try {
      for (let attempt = 1; !shuttingDown; attempt++) {
        const backoffMs = Math.min(30_000, 2000 * attempt);
        await delay(backoffMs);
        if (shuttingDown) break;
        try {
          await connectFeishu();
          return;
        } catch (error) {
          log(`Reconnect attempt ${attempt} failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } finally {
      reconnecting = false;
    }
  }

  const control = await startControlServer(config.runtimePath, PLUGIN_VERSION, {
    getStatus: () => engine!.getStatus(),
    handover: () => engine!.handover(),
    handback: () => engine!.handback(),
    summonDirectory: () => engine!.summonDirectoryCard(),
    reset: () => engine!.reset(),
    reload: async () => {
      await connectFeishu();
      return engine!.getStatus();
    },
    onPreInvocationHook: payload => engine!.runTracked(() => engine!.handlePreInvocationHook(payload)),
    onStopHook: payload => engine!.runTracked(() => engine!.handleStopHook(payload)),
    onAskQuestionHook: payload => engine!.runTracked(() => engine!.handleAskQuestionHook(payload)),
    log,
  });
  log(`Control server listening on 127.0.0.1:${control.port}`);

  try {
    await connectFeishu();
  } catch (error) {
    log(`Initial Feishu connection failed: ${error instanceof Error ? error.message : String(error)}`);
    void scheduleReconnect();
  }

  const periodicSyncTimer = setInterval(() => {
    if (shuttingDown) return;
    void engine!.syncPinnedAndDirectoryIfChanged().catch(error => {
      log(`Periodic sync failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }, PERIODIC_SYNC_INTERVAL_MS);
  periodicSyncTimer.unref?.();

  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(periodicSyncTimer);
    log(`Received ${signal}, shutting down...`);
    gateway?.close();
    await engine?.waitForIdle().catch(() => undefined);
    await control.close().catch(() => undefined);
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGHUP", () => {
    log("Received SIGHUP, reloading configuration...");
    void connectFeishu().catch(error =>
      log(`Reload failed: ${error instanceof Error ? error.message : String(error)}`),
    );
  });
}

void main().catch(error => {
  log(`Fatal sidecar error: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
