import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ConversationCardStatus, ConversationMapping, RelayState } from "./types.js";

const MAX_FEISHU_USER_FINGERPRINTS = 25;

const VALID_STATUSES = new Set<ConversationCardStatus>([
  "running",
  "idle",
  "waiting",
  "error",
  "inactive",
  "superseded",
]);

function normalizeStatus(value: unknown): ConversationCardStatus | undefined {
  return typeof value === "string" && VALID_STATUSES.has(value as ConversationCardStatus)
    ? (value as ConversationCardStatus)
    : undefined;
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((id): id is string => typeof id === "string" && id.length > 0);
  return items.length > 0 ? items : undefined;
}

export function createEmptyState(): RelayState {
  return {
    version: 2,
    active: false,
    updatedAt: new Date().toISOString(),
    mappings: {},
  };
}

export function loadStateSync(statePath: string): RelayState {
  try {
    const raw = readFileSync(statePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<RelayState>;
    if (!parsed || typeof parsed !== "object") return createEmptyState();
    const mappings: Record<string, ConversationMapping> = {};
    if (parsed.mappings && typeof parsed.mappings === "object") {
      for (const [key, value] of Object.entries(parsed.mappings)) {
        if (
          value &&
          typeof value === "object" &&
          typeof value.conversationId === "string" &&
          typeof value.threadRootId === "string" &&
          typeof value.chatId === "string"
        ) {
          const lastPushedStep =
            typeof value.lastPushedStep === "number" && Number.isSafeInteger(value.lastPushedStep)
              ? value.lastPushedStep
              : undefined;
          const lastSyncedStep =
            typeof value.lastSyncedStep === "number" && Number.isSafeInteger(value.lastSyncedStep)
              ? value.lastSyncedStep
              : lastPushedStep;
          const fingerprints = stringList(value.feishuUserFingerprints);
          mappings[key] = {
            conversationId: value.conversationId,
            threadRootId: value.threadRootId,
            previousThreadRootIds: stringList(value.previousThreadRootIds),
            threadId: typeof value.threadId === "string" ? value.threadId : undefined,
            previousThreadIds: stringList(value.previousThreadIds),
            chatId: value.chatId,
            title: typeof value.title === "string" ? value.title : value.conversationId,
            pinned: typeof value.pinned === "boolean" ? value.pinned : undefined,
            feishuPinned: typeof value.feishuPinned === "boolean" ? value.feishuPinned : undefined,
            status: normalizeStatus(value.status),
            waitingForDependents:
              typeof value.waitingForDependents === "boolean" ? value.waitingForDependents : undefined,
            activeSubagentCount:
              typeof value.activeSubagentCount === "number" &&
              Number.isSafeInteger(value.activeSubagentCount) &&
              value.activeSubagentCount >= 0
                ? value.activeSubagentCount
                : undefined,
            activeBackgroundTaskCount:
              typeof value.activeBackgroundTaskCount === "number" &&
              Number.isSafeInteger(value.activeBackgroundTaskCount) &&
              value.activeBackgroundTaskCount >= 0
                ? value.activeBackgroundTaskCount
                : undefined,
            lastErrorDetail:
              typeof value.lastErrorDetail === "string" && value.lastErrorDetail.length > 0
                ? value.lastErrorDetail
                : undefined,
            lastRenderedCardHash:
              typeof value.lastRenderedCardHash === "string" && value.lastRenderedCardHash.length > 0
                ? value.lastRenderedCardHash
                : undefined,
            modelName: typeof value.modelName === "string" && value.modelName.length > 0 ? value.modelName : undefined,
            lastExcerpt: typeof value.lastExcerpt === "string" ? value.lastExcerpt : undefined,
            lastUpdatedAt: typeof value.lastUpdatedAt === "string" ? value.lastUpdatedAt : undefined,
            hasLiveCard: typeof value.hasLiveCard === "boolean" ? value.hasLiveCard : undefined,
            lastPushedStep,
            lastPushedHash: typeof value.lastPushedHash === "string" ? value.lastPushedHash : undefined,
            lastSyncedStep,
            lastSeenUserHash:
              typeof value.lastSeenUserHash === "string" && value.lastSeenUserHash.length > 0
                ? value.lastSeenUserHash
                : undefined,
            feishuUserFingerprints: fingerprints ? fingerprints.slice(-MAX_FEISHU_USER_FINGERPRINTS) : undefined,
            pendingMessageIds: stringList(value.pendingMessageIds),
            updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : new Date().toISOString(),
          };
        }
      }
    }
    return {
      version: 2,
      active: parsed.active === true,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
      directoryCardMessageId:
        typeof parsed.directoryCardMessageId === "string" ? parsed.directoryCardMessageId : undefined,
      directoryCardChatId:
        typeof parsed.directoryCardChatId === "string" ? parsed.directoryCardChatId : undefined,
      lastLsAddress:
        typeof parsed.lastLsAddress === "string" && parsed.lastLsAddress.length > 0
          ? parsed.lastLsAddress
          : undefined,
      lsSessionStartedAt:
        typeof parsed.lsSessionStartedAt === "string" && parsed.lsSessionStartedAt.length > 0
          ? parsed.lsSessionStartedAt
          : undefined,
      mappings,
    };
  } catch {
    return createEmptyState();
  }
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const tempPath = join(dir, `.state.${randomUUID()}.tmp`);
  try {
    await writeFile(tempPath, `${JSON.stringify(data, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    await chmod(tempPath, 0o600);
    await rename(tempPath, filePath);
    await chmod(filePath, 0o600);
  } finally {
    await rm(tempPath, { force: true }).catch(() => undefined);
  }
}

export class StateStore {
  private state: RelayState;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(private readonly statePath: string) {
    this.state = loadStateSync(statePath);
  }

  getSnapshot(): RelayState {
    return structuredClone(this.state);
  }

  isActive(): boolean {
    return this.state.active;
  }

  getLsSessionStartedAt(): string | undefined {
    return this.state.lsSessionStartedAt;
  }

  async recordLsAddress(
    lsAddress?: string,
    nowIso?: string,
  ): Promise<{ changed: boolean; lsSessionStartedAt?: string }> {
    const normalized = lsAddress?.trim();
    if (!normalized) {
      return { changed: false, lsSessionStartedAt: this.state.lsSessionStartedAt };
    }
    if (!this.state.lastLsAddress) {
      this.state.lastLsAddress = normalized;
      this.state.updatedAt = nowIso ?? new Date().toISOString();
      await this.persist();
      return { changed: false, lsSessionStartedAt: this.state.lsSessionStartedAt };
    }
    if (this.state.lastLsAddress === normalized) {
      return { changed: false, lsSessionStartedAt: this.state.lsSessionStartedAt };
    }
    const startedAt = nowIso ?? new Date().toISOString();
    this.state.lastLsAddress = normalized;
    this.state.lsSessionStartedAt = startedAt;
    this.state.updatedAt = startedAt;
    await this.persist();
    return { changed: true, lsSessionStartedAt: startedAt };
  }

  getDirectoryCard(): { chatId: string; messageId: string } | undefined {
    if (!this.state.directoryCardChatId || !this.state.directoryCardMessageId) return undefined;
    return {
      chatId: this.state.directoryCardChatId,
      messageId: this.state.directoryCardMessageId,
    };
  }

  findByConversationId(conversationId: string): ConversationMapping | undefined {
    const found = this.state.mappings[conversationId];
    return found ? structuredClone(found) : undefined;
  }

  findByThread(chatId: string, rootId: string, threadId?: string): ConversationMapping | undefined {
    for (const mapping of Object.values(this.state.mappings)) {
      if (mapping.chatId !== chatId) continue;
      if (mapping.threadRootId === rootId || mapping.previousThreadRootIds?.includes(rootId)) {
        return structuredClone(mapping);
      }
      if (
        threadId &&
        (mapping.threadId === threadId || mapping.previousThreadIds?.includes(threadId))
      ) {
        return structuredClone(mapping);
      }
    }
    return undefined;
  }

  listMappings(): ConversationMapping[] {
    return Object.values(this.state.mappings).map(item => structuredClone(item));
  }

  async setActive(active: boolean): Promise<void> {
    this.state.active = active;
    this.state.updatedAt = new Date().toISOString();
    await this.persist();
  }

  async setDirectoryCard(chatId: string, messageId: string): Promise<void> {
    this.state.directoryCardChatId = chatId;
    this.state.directoryCardMessageId = messageId;
    this.state.updatedAt = new Date().toISOString();
    await this.persist();
  }

  async clearDirectoryCard(): Promise<void> {
    this.state.directoryCardChatId = undefined;
    this.state.directoryCardMessageId = undefined;
    this.state.updatedAt = new Date().toISOString();
    await this.persist();
  }

  async resetCards(active = true): Promise<{ clearedMappings: number; hadDirectoryCard: boolean }> {
    const clearedMappings = Object.keys(this.state.mappings).length;
    const hadDirectoryCard = Boolean(this.state.directoryCardMessageId);
    this.state.active = active;
    this.state.directoryCardChatId = undefined;
    this.state.directoryCardMessageId = undefined;
    this.state.mappings = {};
    this.state.updatedAt = new Date().toISOString();
    await this.persist();
    return { clearedMappings, hadDirectoryCard };
  }

  async upsertMapping(mapping: Omit<ConversationMapping, "updatedAt">): Promise<ConversationMapping> {
    const existing = this.state.mappings[mapping.conversationId];
    const merged: ConversationMapping = {
      ...existing,
      ...mapping,
      previousThreadRootIds: mapping.previousThreadRootIds ?? existing?.previousThreadRootIds,
      threadId: mapping.threadId ?? existing?.threadId,
      previousThreadIds: mapping.previousThreadIds ?? existing?.previousThreadIds,
      pinned: mapping.pinned ?? existing?.pinned,
      feishuPinned: mapping.feishuPinned ?? existing?.feishuPinned,
      status: mapping.status ?? existing?.status,
      waitingForDependents: mapping.waitingForDependents ?? existing?.waitingForDependents,
      activeSubagentCount: mapping.activeSubagentCount ?? existing?.activeSubagentCount,
      activeBackgroundTaskCount: mapping.activeBackgroundTaskCount ?? existing?.activeBackgroundTaskCount,
      lastErrorDetail: mapping.lastErrorDetail ?? existing?.lastErrorDetail,
      lastRenderedCardHash: mapping.lastRenderedCardHash ?? existing?.lastRenderedCardHash,
      modelName: mapping.modelName ?? existing?.modelName,
      lastExcerpt: mapping.lastExcerpt ?? existing?.lastExcerpt,
      lastUpdatedAt: mapping.lastUpdatedAt ?? existing?.lastUpdatedAt,
      hasLiveCard: mapping.hasLiveCard ?? existing?.hasLiveCard,
      lastPushedStep: mapping.lastPushedStep ?? existing?.lastPushedStep,
      lastPushedHash: mapping.lastPushedHash ?? existing?.lastPushedHash,
      lastSyncedStep: mapping.lastSyncedStep ?? existing?.lastSyncedStep,
      lastSeenUserHash: mapping.lastSeenUserHash ?? existing?.lastSeenUserHash,
      feishuUserFingerprints:
        (mapping.feishuUserFingerprints ?? existing?.feishuUserFingerprints)?.slice(-MAX_FEISHU_USER_FINGERPRINTS),
      pendingMessageIds: mapping.pendingMessageIds ?? existing?.pendingMessageIds,
      updatedAt: new Date().toISOString(),
    };
    this.state.mappings[mapping.conversationId] = merged;
    this.state.updatedAt = merged.updatedAt;
    await this.persist();
    return structuredClone(merged);
  }

  async rebindLiveCard(
    conversationId: string,
    newChatId: string,
    newRootId: string,
    newThreadId?: string,
    meta?: Partial<Omit<ConversationMapping, "conversationId" | "chatId" | "threadRootId" | "updatedAt">>,
  ): Promise<ConversationMapping> {
    const existing = this.state.mappings[conversationId];
    const prevRoots = new Set<string>(
      existing && existing.chatId === newChatId ? (existing.previousThreadRootIds ?? []) : [],
    );
    if (existing && existing.chatId === newChatId && existing.threadRootId && existing.threadRootId !== newRootId) {
      prevRoots.add(existing.threadRootId);
    }

    const prevThreads = new Set<string>(
      existing && existing.chatId === newChatId ? (existing.previousThreadIds ?? []) : [],
    );
    if (existing && existing.chatId === newChatId && existing.threadId && existing.threadId !== newThreadId) {
      prevThreads.add(existing.threadId);
    }

    const prevRootArr = [...prevRoots].slice(-10);
    const prevThreadArr = [...prevThreads].slice(-10);

    const merged: ConversationMapping = {
      ...existing,
      ...meta,
      conversationId,
      chatId: newChatId,
      threadRootId: newRootId,
      threadId: newThreadId,
      previousThreadRootIds: prevRootArr.length > 0 ? prevRootArr : undefined,
      previousThreadIds: prevThreadArr.length > 0 ? prevThreadArr : undefined,
      hasLiveCard: meta?.hasLiveCard ?? true,
      title: meta?.title ?? existing?.title ?? conversationId,
      modelName: meta?.modelName ?? existing?.modelName,
      lastRenderedCardHash:
        meta?.lastRenderedCardHash ?? (existing?.threadRootId === newRootId ? existing.lastRenderedCardHash : undefined),
      updatedAt: new Date().toISOString(),
    };
    this.state.mappings[conversationId] = merged;
    this.state.updatedAt = merged.updatedAt;
    await this.persist();
    return structuredClone(merged);
  }

  async updateConversationMeta(
    conversationId: string,
    patch: Partial<
      Pick<
        ConversationMapping,
        | "title"
        | "pinned"
        | "feishuPinned"
        | "status"
        | "waitingForDependents"
        | "activeSubagentCount"
        | "activeBackgroundTaskCount"
        | "lastErrorDetail"
        | "lastRenderedCardHash"
        | "modelName"
        | "lastExcerpt"
        | "lastUpdatedAt"
        | "hasLiveCard"
        | "lastSyncedStep"
        | "lastSeenUserHash"
      >
    >,
  ): Promise<ConversationMapping | undefined> {
    const existing = this.state.mappings[conversationId];
    if (!existing) return undefined;
    const merged: ConversationMapping = {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this.state.mappings[conversationId] = merged;
    this.state.updatedAt = merged.updatedAt;
    await this.persist();
    return structuredClone(merged);
  }

  async updateThreadId(conversationId: string, threadId: string): Promise<void> {
    const existing = this.state.mappings[conversationId];
    if (!existing || existing.threadId === threadId) return;
    existing.threadId = threadId;
    existing.updatedAt = new Date().toISOString();
    this.state.updatedAt = existing.updatedAt;
    await this.persist();
  }

  async recordPendingMessage(conversationId: string, messageId: string): Promise<void> {
    const existing = this.state.mappings[conversationId];
    if (!existing) return;
    const list = existing.pendingMessageIds ?? [];
    if (!list.includes(messageId)) {
      existing.pendingMessageIds = [...list, messageId].slice(-10);
      existing.updatedAt = new Date().toISOString();
      this.state.updatedAt = existing.updatedAt;
      await this.persist();
    }
  }

  async consumePendingMessages(conversationId: string): Promise<string[]> {
    const existing = this.state.mappings[conversationId];
    if (!existing || !existing.pendingMessageIds?.length) return [];
    const consumed = [...existing.pendingMessageIds];
    existing.pendingMessageIds = undefined;
    existing.updatedAt = new Date().toISOString();
    this.state.updatedAt = existing.updatedAt;
    await this.persist();
    return consumed;
  }

  async recordFeishuUserFingerprints(conversationId: string, fingerprints: string[]): Promise<void> {
    const existing = this.state.mappings[conversationId];
    if (!existing) return;
    const uniqueBatch = [...new Set(fingerprints.filter(fp => typeof fp === "string" && fp.length > 0))];
    if (uniqueBatch.length === 0) return;
    const list = existing.feishuUserFingerprints ?? [];
    existing.feishuUserFingerprints = [...list, ...uniqueBatch].slice(-MAX_FEISHU_USER_FINGERPRINTS);
    existing.updatedAt = new Date().toISOString();
    this.state.updatedAt = existing.updatedAt;
    await this.persist();
  }

  async consumeFeishuUserFingerprint(conversationId: string, candidates: string[]): Promise<boolean> {
    const existing = this.state.mappings[conversationId];
    if (!existing?.feishuUserFingerprints?.length || candidates.length === 0) return false;
    const list = [...existing.feishuUserFingerprints];
    let matched = false;
    for (const candidate of candidates) {
      if (!candidate) continue;
      const idx = list.indexOf(candidate);
      if (idx !== -1) {
        list.splice(idx, 1);
        matched = true;
        break;
      }
    }
    if (!matched) return false;
    existing.feishuUserFingerprints = list.length > 0 ? list : undefined;
    existing.updatedAt = new Date().toISOString();
    this.state.updatedAt = existing.updatedAt;
    await this.persist();
    return true;
  }

  async markSynced(conversationId: string, stepIndex: number, assistantHash?: string): Promise<void> {
    const existing = this.state.mappings[conversationId];
    if (!existing) return;
    existing.lastSyncedStep = Math.max(existing.lastSyncedStep ?? -1, stepIndex);
    if (assistantHash !== undefined) {
      existing.lastPushedStep = stepIndex;
      existing.lastPushedHash = assistantHash;
    }
    existing.updatedAt = new Date().toISOString();
    this.state.updatedAt = existing.updatedAt;
    await this.persist();
  }

  async markPushed(conversationId: string, stepIndex: number, hash: string): Promise<void> {
    const existing = this.state.mappings[conversationId];
    if (!existing) return;
    existing.lastPushedStep = stepIndex;
    existing.lastPushedHash = hash;
    existing.lastSyncedStep = Math.max(existing.lastSyncedStep ?? -1, stepIndex);
    existing.updatedAt = new Date().toISOString();
    this.state.updatedAt = existing.updatedAt;
    await this.persist();
  }

  async removeMapping(conversationId: string): Promise<void> {
    if (!(conversationId in this.state.mappings)) return;
    delete this.state.mappings[conversationId];
    this.state.updatedAt = new Date().toISOString();
    await this.persist();
  }

  async flush(): Promise<void> {
    await this.writeChain;
  }

  private persist(): Promise<void> {
    const snapshot = structuredClone(this.state);
    this.writeChain = this.writeChain.then(
      () => atomicWriteJson(this.statePath, snapshot),
      () => atomicWriteJson(this.statePath, snapshot),
    );
    return this.writeChain;
  }
}
