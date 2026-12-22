export type RelayDomain = "feishu" | "lark";

export interface RelayConfig {
  appId: string;
  appSecret: string;
  botOpenId?: string;
  domain: RelayDomain;
  allowedOpenIds: string[];
  relayChatId?: string;
  defaultModel?: string;
  configDir: string;
  envPath: string;
  statePath: string;
  runtimePath: string;
  mediaDir: string;
}

export type ConversationCardStatus =
  | "running"
  | "idle"
  | "waiting"
  | "error"
  | "inactive"
  | "superseded";

export interface ConversationMapping {
  conversationId: string;
  threadRootId: string;
  previousThreadRootIds?: string[];
  threadId?: string;
  previousThreadIds?: string[];
  chatId: string;
  title: string;
  pinned?: boolean;
  feishuPinned?: boolean;
  status?: ConversationCardStatus;
  waitingForDependents?: boolean;
  activeSubagentCount?: number;
  activeBackgroundTaskCount?: number;
  lastErrorDetail?: string;
  lastRenderedCardHash?: string;
  modelName?: string;
  lastExcerpt?: string;
  lastUpdatedAt?: string;
  hasLiveCard?: boolean;
  lastPushedStep?: number;
  lastPushedHash?: string;
  lastSyncedStep?: number;
  lastSeenUserHash?: string;
  feishuUserFingerprints?: string[];
  pendingMessageIds?: string[];
  updatedAt: string;
}

export interface RelayState {
  version: 2;
  active: boolean;
  updatedAt: string;
  directoryCardMessageId?: string;
  directoryCardChatId?: string;
  lastLsAddress?: string;
  lsSessionStartedAt?: string;
  mappings: Record<string, ConversationMapping>;
}

export interface AgyConversation {
  conversationId: string;
  title: string;
  running: boolean;
  runState?: string;
  updateTime?: string;
  projectId?: string;
  pinned: boolean;
  archived: boolean;
  summary?: string;
}

export type PinnedConversation = AgyConversation;

export interface ImageAttachment {
  path: string;
  mimeType: string;
  imageKey: string;
}

export interface IncomingMessage {
  eventId: string;
  messageId: string;
  rootId: string;
  threadId?: string;
  openId: string;
  chatId: string;
  text: string;
  group: boolean;
  mentionedBot: boolean;
  mentionedOther: boolean;
  imageKeys?: string[];
  replyToMessageId?: string;
}

export type RelayCardAction =
  | {
      kind: "open_conv";
      conversationId: string;
      eventId: string;
      messageId: string;
      chatId: string;
      openId: string;
    }
  | {
      kind: "refresh_dir";
      eventId: string;
      messageId: string;
      chatId: string;
      openId: string;
    }
  | {
      kind: "toggle_relay";
      target?: "on" | "off";
      eventId: string;
      messageId: string;
      chatId: string;
      openId: string;
    };

export interface CardActionResult {
  toast?: {
    type: "info" | "success" | "warning" | "error";
    content: string;
  };
  card?: Record<string, unknown>;
}

export interface PreInvocationHookPayload {
  conversationId: string;
  transcriptPath?: string;
  lastUserInput?: string;
  modelName?: string;
}

export interface StopHookPayload {
  conversationId: string;
  fullyIdle?: boolean;
  terminationReason?: string;
  error?: string;
  transcriptPath?: string;
  lastUserInput?: string;
  modelName?: string;
}

export interface AskQuestionItem {
  question: string;
  options: string[];
  isMultiSelect?: boolean;
}

export interface AskQuestionHookPayload {
  conversationId: string;
  questions: AskQuestionItem[];
}

export interface RuntimeInfo {
  port: number;
  token: string;
  pid: number;
  startedAt: string;
  version: string;
}

export interface RelayStatusSnapshot {
  sidecarRunning: boolean;
  pid?: number;
  feishuConnected: boolean;
  paired: boolean;
  domain: RelayDomain;
  relayChatId?: string;
  allowedOpenIdCount: number;
  active: boolean;
  directoryCardMessageId?: string;
  mappedCount: number;
  mappings: Array<{
    conversationId: string;
    title: string;
    threadRootId: string;
    status?: ConversationCardStatus;
    hasLiveCard?: boolean;
  }>;
}

export interface HandoverSummary {
  active: true;
  pinnedCount: number;
  totalCount: number;
  createdCards: number;
  patchedCards: number;
  failedCards?: number;
  directoryCardMessageId?: string;
  directoryAction: "patched" | "created";
  conversations: Array<{
    conversationId: string;
    title: string;
    threadRootId: string;
    status: "created" | "patched" | "reused";
  }>;
}

export interface BackgroundSyncResult {
  skipped?: "inactive" | "unpaired" | "busy";
  openedPinned: number;
  patchedCards: number;
  pinnedCount: number;
  unpinnedCount: number;
  directoryPatched: boolean;
  backfilledEntries?: number;
  healedStuckCount?: number;
}

export interface FeishuGateway {
  start(handlers: FeishuGatewayHandlers): Promise<void>;
  close(): void;
  isConnected(): boolean;
  sendMessage(chatId: string, text: string, key?: string): Promise<{ messageId: string; threadId?: string }>;
  sendCard(chatId: string, card: Record<string, unknown>, key?: string): Promise<{ messageId: string; threadId?: string }>;
  patchCard(messageId: string, card: Record<string, unknown>): Promise<void>;
  replyInThread(rootId: string, text: string, key?: string): Promise<{ messageId: string; threadId?: string }>;
  replyCardInThread(rootId: string, card: Record<string, unknown>, key?: string): Promise<{ messageId: string; threadId?: string }>;
  pinMessage(messageId: string): Promise<void>;
  unpinMessage(messageId: string): Promise<void>;
  addReaction(messageId: string, emojiType: string): Promise<string | undefined>;
  removeReaction(messageId: string, reactionId: string): Promise<void>;
  downloadImage(messageId: string, imageKey: string, destDir: string, index?: number): Promise<ImageAttachment | undefined>;
  uploadImage?(filePath: string): Promise<string | undefined>;
  getChatInfo(chatId: string): Promise<ChatInfo | undefined>;
  verifyCredentials(): Promise<{ botOpenId?: string; appName?: string }>;
}

export interface ChatInfo {
  chat_mode?: string;
  group_message_type?: string;
  chat_type?: string;
  user_count?: string;
  bot_count?: string;
  name?: string;
}

export interface FeishuGatewayHandlers {
  onMessage(message: IncomingMessage): void | Promise<void>;
  onCardAction?(action: RelayCardAction): CardActionResult | Promise<CardActionResult>;
  onDisconnect?(error: Error): void;
}
