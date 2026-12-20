import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { Client, Domain, EventDispatcher, WSClient, defaultHttpInstance } from "@larksuiteoapi/node-sdk";
import type { HttpInstance, Logger } from "@larksuiteoapi/node-sdk";
import type { ChatInfo, FeishuGateway, FeishuGatewayHandlers, IncomingMessage, RelayDomain } from "../types.js";
import { inspectLocalImageFile, saveImage } from "./media.js";
import {
  appIdPattern,
  buildCardActionReply,
  decodeCardAction,
  decodeMessage,
  enableCardFrames,
  imageKeyPattern,
  maxImagesPerMessage,
  messageIdPattern,
  openIdPattern,
  sanitizeAtTags,
  threadIdPattern,
} from "./wire.js";
import type { DecodedMessage } from "./wire.js";

export interface FeishuGatewayConfig {
  appId: string;
  appSecret: string;
  domain: RelayDomain;
  botOpenId?: string;
  log?: (message: string) => void;
}

export interface FeishuGatewayTestDeps {
  client?: Pick<Client, "im" | "request">;
  sleep?: (ms: number) => Promise<void>;
  wsClientFactory?: (options: Record<string, unknown>) => Pick<WSClient, "start" | "close">;
}

const ignore = () => {};
const silentLogger: Logger = { error: ignore, warn: ignore, info: ignore, debug: ignore, trace: ignore };
const RATE_LIMIT_CODES = new Set([11233, 230020, 99991400]);
const RETRYABLE_NETWORK_CODES = new Set([
  "ECONNABORTED",
  "ETIMEDOUT",
  "ECONNRESET",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ERR_NETWORK",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
]);
const RETRYABLE_ERROR_MESSAGE_RE =
  /timeout|timed out|socket hang up|econnreset|econnaborted|etimedout|epipe|enotfound|eai_again|network error|fetch failed|tls|client network socket disconnected/i;
export const API_TIMEOUT_MS = 12_000;
export const PATCH_TIMEOUT_MS = 10_000;
export const REACTION_TIMEOUT_MS = 6_000;
export const MEDIA_TIMEOUT_MS = 20_000;
export const PATCH_MAX_RETRIES = 1;
export const REACTION_MAX_RETRIES = 0;
export const RETRY_BASE_DELAYS_MS = [400, 1000, 2000] as const;
const UPLOAD_IMAGE_CACHE_MAX = 100;

function sdkDomain(domain: RelayDomain): Domain {
  return domain === "lark" ? Domain.Lark : Domain.Feishu;
}

function readHeaderValue(headers: unknown, name: string): unknown {
  if (!headers || typeof headers !== "object") return undefined;
  const getter = (headers as { get?: (key: string) => unknown }).get;
  if (typeof getter === "function") {
    const value = getter.call(headers, name);
    if (value !== undefined) return value;
  }
  const record = headers as Record<string, unknown>;
  return record[name] ?? record[name.toLowerCase()];
}

export function createFeishuHttpInstance() {
  // Use Axios's native Node/undici fetch adapter so JSON API requests reuse
  // healthy persistent TLS connections instead of hammering new handshakes.
  const httpInstance = defaultHttpInstance.create({
    adapter: "fetch",
    timeout: API_TIMEOUT_MS,
  });

  httpInstance.interceptors.request.use(reqConfig => {
    const rawContentType = readHeaderValue(reqConfig.headers, "Content-Type") ?? "";
    const contentType = typeof rawContentType === "string" ? rawContentType.toLowerCase() : "";
    const data = reqConfig.data as { getHeaders?: unknown; pipe?: unknown } | null | undefined;
    const isMediaRequest =
      reqConfig.responseType === "stream" ||
      contentType.includes("multipart/form-data") ||
      (data !== null &&
        data !== undefined &&
        typeof data === "object" &&
        (typeof data.getHeaders === "function" || typeof data.pipe === "function"));
    const url = typeof reqConfig.url === "string" ? reqConfig.url : "";
    const method = typeof reqConfig.method === "string" ? reqConfig.method.toUpperCase() : "";
    if (isMediaRequest) {
      // Keep Node streams (responseType: "stream") and form-data uploads on the http adapter.
      reqConfig.adapter = "http";
      reqConfig.timeout = Math.max(reqConfig.timeout ?? 0, MEDIA_TIMEOUT_MS);
    } else if (/\/reactions(?:\/|\?|$)/.test(url)) {
      reqConfig.timeout = Math.min(reqConfig.timeout ?? REACTION_TIMEOUT_MS, REACTION_TIMEOUT_MS);
    } else if (method === "PATCH") {
      reqConfig.timeout = Math.min(reqConfig.timeout ?? PATCH_TIMEOUT_MS, PATCH_TIMEOUT_MS);
    }
    return reqConfig;
  });

  // Binary SDK methods set $return_headers and expect { data: Readable, headers }.
  httpInstance.interceptors.response.use(response =>
    "$return_headers" in response.config && response.config.$return_headers
      ? { data: response.data, headers: response.headers }
      : response.data,
  );

  return httpInstance;
}

function buildSdkOptions(config: FeishuGatewayConfig) {
  if (!appIdPattern.test(config.appId)) throw new Error("Invalid FEISHU_APP_ID");
  if (!config.appSecret.trim()) throw new Error("Missing FEISHU_APP_SECRET");
  if (config.botOpenId && !openIdPattern.test(config.botOpenId)) throw new Error("Invalid FEISHU_BOT_OPEN_ID");

  const httpInstance = createFeishuHttpInstance();

  return {
    appId: config.appId,
    appSecret: config.appSecret,
    domain: sdkDomain(config.domain),
    logger: silentLogger,
    httpInstance: httpInstance as unknown as HttpInstance,
    source: "agy-lark-relay",
  };
}

export interface FeishuErrorDetails {
  code?: number;
  msg?: string;
  httpStatus?: number;
  networkCode?: string;
}

export function extractFeishuErrorDetails(error: unknown): FeishuErrorDetails {
  if (error instanceof FeishuApiError) {
    return {
      code: error.code,
      msg: error.apiMessage,
      httpStatus: error.httpStatus,
      networkCode: error.networkCode,
    };
  }
  if (!error || typeof error !== "object") {
    return typeof error === "string" && error.trim() ? { msg: error.trim() } : {};
  }

  const errObj = error as {
    code?: unknown;
    message?: unknown;
    cause?: unknown;
    response?: unknown;
  };

  if ("response" in errObj && errObj.response && typeof errObj.response === "object") {
    const response = errObj.response as { status?: unknown; statusText?: unknown; data?: unknown };
    const httpStatus = typeof response.status === "number" ? response.status : undefined;
    let data = response.data;
    if (typeof data === "string") {
      try {
        data = JSON.parse(data);
      } catch {
        // Ignore non-JSON error payload.
      }
    }
    if (data && typeof data === "object") {
      const code = "code" in data && typeof data.code === "number" ? data.code : undefined;
      const msg = "msg" in data && typeof data.msg === "string" && data.msg.trim() ? data.msg.trim() : undefined;
      if (code !== undefined || msg !== undefined) {
        return { code, msg, httpStatus };
      }
    }
    const fallbackMsg =
      typeof errObj.message === "string" && errObj.message.trim()
        ? errObj.message.trim()
        : typeof response.statusText === "string" && response.statusText.trim()
          ? response.statusText.trim()
          : undefined;
    return { httpStatus, ...(fallbackMsg ? { msg: fallbackMsg } : {}) };
  }

  const cause = errObj.cause && typeof errObj.cause === "object"
    ? (errObj.cause as { code?: unknown; message?: unknown; cause?: unknown })
    : undefined;
  const nestedCause = cause?.cause && typeof cause.cause === "object"
    ? (cause.cause as { code?: unknown; message?: unknown })
    : undefined;

  const topCode = typeof errObj.code === "string" && errObj.code.trim() ? errObj.code.trim() : undefined;
  const causeCode =
    typeof cause?.code === "string" && cause.code.trim()
      ? cause.code.trim()
      : typeof nestedCause?.code === "string" && nestedCause.code.trim()
        ? nestedCause.code.trim()
        : undefined;
  const networkCode =
    topCode && topCode !== "ERR_NETWORK"
      ? topCode
      : causeCode ?? topCode;

  const topMsg = typeof errObj.message === "string" && errObj.message.trim() ? errObj.message.trim() : undefined;
  const causeMsg =
    typeof cause?.message === "string" && cause.message.trim() && cause.message.trim() !== "fetch failed"
      ? cause.message.trim()
      : typeof nestedCause?.message === "string" && nestedCause.message.trim()
        ? nestedCause.message.trim()
        : typeof cause?.message === "string" && cause.message.trim()
          ? cause.message.trim()
          : undefined;
  const msg =
    topMsg && topMsg !== "Network Error"
      ? topMsg
      : causeMsg ?? topMsg;

  return {
    ...(networkCode ? { networkCode } : {}),
    ...(msg ? { msg } : {}),
  };
}

export class FeishuApiError extends Error {
  constructor(
    operation: string,
    readonly code?: number,
    readonly httpStatus?: number,
    readonly apiMessage?: string,
    readonly networkCode?: string,
  ) {
    super(
      `Feishu ${operation} failed${code === undefined ? "" : ` (code ${code})`}${
        httpStatus === undefined ? "" : ` (HTTP ${httpStatus})`
      }${networkCode ? ` (${networkCode})` : ""}${apiMessage ? `: ${apiMessage}` : ""}`,
    );
  }
}

export interface FeishuRequestOptions {
  maxRetries?: number;
}

function isNetworkFailure(failure: FeishuApiError): boolean {
  if (failure.networkCode && RETRYABLE_NETWORK_CODES.has(failure.networkCode.toUpperCase())) {
    return true;
  }
  return (
    failure.httpStatus === undefined &&
    failure.code === undefined &&
    Boolean(failure.apiMessage && RETRYABLE_ERROR_MESSAGE_RE.test(failure.apiMessage))
  );
}

export function isRetryableFeishuError(failure: FeishuApiError): boolean {
  if (failure.httpStatus === 429 || RATE_LIMIT_CODES.has(failure.code ?? -1)) {
    return true;
  }
  if (typeof failure.httpStatus === "number" && failure.httpStatus >= 500) {
    return true;
  }
  return isNetworkFailure(failure);
}

function jitteredRetryDelayMs(attempt: number): number {
  const base = RETRY_BASE_DELAYS_MS[Math.min(attempt, RETRY_BASE_DELAYS_MS.length - 1)];
  return Math.max(50, Math.round(base * (0.8 + Math.random() * 0.4)));
}

async function executeWithRetry<T>(
  operation: string,
  request: () => Promise<T>,
  retryable: boolean,
  sleep: (ms: number) => Promise<void>,
  maxRetries: number,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await request();
    } catch (error) {
      const details = extractFeishuErrorDetails(error);
      const failure = error instanceof FeishuApiError
        ? error
        : new FeishuApiError(operation, details.code, details.httpStatus, details.msg, details.networkCode);
      if (!retryable || !isRetryableFeishuError(failure) || attempt >= maxRetries) {
        throw failure;
      }
      await sleep(jitteredRetryDelayMs(attempt));
    }
  }
}

export function feishuRequest<T extends { code?: number; msg?: string }>(
  operation: string,
  request: () => Promise<T>,
  retryable = true,
  sleep: (ms: number) => Promise<void> = ms => delay(ms),
  options?: FeishuRequestOptions,
): Promise<T> {
  return executeWithRetry(
    operation,
    async () => {
      const response = await request();
      if (response?.code === 0) return response;
      throw new FeishuApiError(operation, response?.code, undefined, response?.msg);
    },
    retryable,
    sleep,
    options?.maxRetries ?? RETRY_BASE_DELAYS_MS.length,
  );
}

function uuidFor(parts: string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 48);
}

function stableMessageUuid(prefix: string, targetId: string, key?: string): string {
  return key ? uuidFor([prefix, targetId, key]) : randomUUID();
}

export function createFeishuGateway(config: FeishuGatewayConfig, deps?: FeishuGatewayTestDeps): FeishuGateway {
  const options = buildSdkOptions(config);
  const client = (deps?.client ?? new Client(options)) as Client;
  const sleep = deps?.sleep ?? (ms => delay(ms));
  const log = config.log ?? ((msg: string) => console.error(`[agy-lark-relay] ${msg}`));
  const patchReqOpts: FeishuRequestOptions = { maxRetries: PATCH_MAX_RETRIES };
  const reactionReqOpts: FeishuRequestOptions = { maxRetries: REACTION_MAX_RETRIES };
  const topicRoots = new Map<string, string>();
  const uploadedImageCache = new Map<string, string>();
  const inFlightMessages = new Set<Promise<void>>();
  let ws: Pick<WSClient, "start" | "close"> | undefined;
  let connected = false;
  let cancelStart: (() => void) | undefined;

  function rememberRoot(chatId: string, threadId: string, rootId: string) {
    const key = `${chatId}:${threadId}`;
    topicRoots.set(key, rootId);
    if (topicRoots.size > 2048) {
      const oldest = topicRoots.keys().next().value;
      if (oldest) topicRoots.delete(oldest);
    }
  }

  async function getMessage(messageId: string) {
    const reply = await feishuRequest(
      "get message",
      () => client.im.v1.message.get({ path: { message_id: messageId } }),
      true,
      sleep,
    );
    return reply.data?.items?.find(item => item.message_id === messageId);
  }

  async function resolveTopicRoot(
    message: IncomingMessage,
    topic: NonNullable<DecodedMessage["topic"]>,
  ): Promise<string> {
    const key = `${message.chatId}:${topic.id}`;
    if (message.rootId !== message.messageId && !topic.fallbackParentId) {
      rememberRoot(message.chatId, topic.id, message.rootId);
      return message.rootId;
    }
    const cached = topicRoots.get(key);
    if (cached) return cached;
    if (topic.fallbackParentId) return topic.fallbackParentId;

    try {
      const item = await getMessage(message.messageId);
      const rootFromItem = item?.root_id || item?.parent_id;
      if (
        item?.chat_id === message.chatId &&
        item.thread_id === topic.id &&
        rootFromItem &&
        messageIdPattern.test(rootFromItem)
      ) {
        rememberRoot(message.chatId, topic.id, rootFromItem);
        return rootFromItem;
      }
    } catch {
      // Fallback to thread listing below.
    }

    try {
      const history = await feishuRequest(
        "list thread messages",
        () =>
          client.im.v1.message.list({
            params: {
              container_id_type: "thread",
              container_id: topic.id,
              sort_type: "ByCreateTimeAsc",
              page_size: 20,
            },
          }),
        true,
        sleep,
      );
      for (const entry of history.data?.items ?? []) {
        const rootId = entry.root_id || entry.parent_id;
        if (entry.chat_id === message.chatId && entry.thread_id === topic.id && rootId && messageIdPattern.test(rootId)) {
          rememberRoot(message.chatId, topic.id, rootId);
          return rootId;
        }
      }
    } catch {
      // Fall back to message.rootId.
    }
    return message.rootId;
  }

  return {
    async start(handlers: FeishuGatewayHandlers) {
      if (ws) throw new Error("Feishu WebSocket client is already running");
      const dispatcher = new EventDispatcher({ logger: silentLogger }).register({
        "im.message.receive_v1": (raw: unknown) => {
          const decoded = decodeMessage(raw, config.appId, config.botOpenId);
          if (!decoded) return;
          const task = (async () => {
            let message = decoded.message;
            if (decoded.topic && message.rootId === message.messageId) {
              const resolvedRoot = await resolveTopicRoot(message, decoded.topic);
              if (resolvedRoot !== message.rootId) {
                message = { ...message, rootId: resolvedRoot };
              }
            }
            if (message.threadId && message.rootId !== message.messageId) {
              rememberRoot(message.chatId, message.threadId, message.rootId);
            }
            await handlers.onMessage(message);
          })().catch(error => {
            log(
              `Incoming Feishu message ${decoded.message.messageId} failed: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          });
          inFlightMessages.add(task);
          void task.finally(() => inFlightMessages.delete(task));
        },
        "card.action.trigger": async (raw: unknown) => {
          const action = decodeCardAction(raw, config.appId);
          if (!action) return;
          if (!handlers.onCardAction) {
            return buildCardActionReply({ toast: { type: "info", content: "操作已收到" } });
          }
          try {
            const result = await handlers.onCardAction(action);
            return buildCardActionReply(result);
          } catch {
            return buildCardActionReply({
              toast: { type: "error", content: "操作暂时处理失败，请重试" },
            });
          }
        },
      });

      let ready = false;
      let started: Pick<WSClient, "start" | "close"> | undefined;
      await new Promise<void>((resolve, reject) => {
        const finish = (error?: Error) => {
          clearTimeout(timer);
          if (cancelStart === cancel) cancelStart = undefined;
          if (error) reject(error);
          else resolve();
        };
        const timer = setTimeout(() => finish(new Error("Feishu WebSocket connection timed out")), 30_000);
        const cancel = () => finish(new Error("Feishu WebSocket connection closed"));
        cancelStart = cancel;
        try {
          const wsOptions = {
            ...options,
            autoReconnect: true,
            handshakeTimeoutMs: 10_000,
            wsConfig: { pingTimeout: 15 },
            onReady: () => {
              ready = true;
              connected = true;
              finish();
            },
            onReconnecting: () => {
              connected = false;
            },
            onReconnected: () => {
              connected = true;
            },
            onError: (err?: Error) => {
              connected = false;
              const detail = err?.message
                ? `: ${err.message}`
                : ": verify bot credentials, event subscription, and network";
              const error = new Error(`Feishu WebSocket error${detail}`);
              if (ready) handlers.onDisconnect?.(error);
              else finish(error);
            },
          };
          started = deps?.wsClientFactory ? deps.wsClientFactory(wsOptions) : new WSClient(wsOptions);
          ws = started;
          if (!deps?.wsClientFactory) {
            enableCardFrames(started as WSClient);
          }
          void started.start({ eventDispatcher: dispatcher }).catch(err => {
            connected = false;
            const detail = err instanceof Error && err.message ? `: ${err.message}` : "";
            finish(new Error(`Feishu WebSocket failed to start${detail}`));
          });
        } catch {
          finish(new Error("Failed to initialize Feishu WSClient"));
        }
      }).catch(error => {
        connected = false;
        if (started && ws === started) {
          started.close({ force: true });
          ws = undefined;
        }
        throw error;
      });
    },

    close() {
      connected = false;
      cancelStart?.();
      ws?.close({ force: true });
      ws = undefined;
    },

    isConnected() {
      return connected;
    },

    async sendMessage(chatId: string, text: string, key?: string) {
      const uuid = stableMessageUuid("send", chatId, key);
      const response = await feishuRequest(
        "send message",
        () =>
          client.im.v1.message.create({
            params: { receive_id_type: "chat_id" },
            data: {
              receive_id: chatId,
              msg_type: "text",
              content: JSON.stringify({ text: sanitizeAtTags(text) }),
              uuid,
            },
          }),
        true,
        sleep,
      );
      const messageId = response.data?.message_id;
      if (!messageId) throw new Error("Feishu sendMessage did not return message_id");
      const threadId = response.data?.thread_id;
      if (threadId && threadIdPattern.test(threadId)) {
        rememberRoot(chatId, threadId, messageId);
      }
      return { messageId, threadId };
    },

    async sendCard(chatId: string, card: Record<string, unknown>, key?: string) {
      const uuid = stableMessageUuid("send-card", chatId, key);
      const response = await feishuRequest(
        "send card",
        () =>
          client.im.v1.message.create({
            params: { receive_id_type: "chat_id" },
            data: {
              receive_id: chatId,
              msg_type: "interactive",
              content: JSON.stringify(card),
              uuid,
            },
          }),
        true,
        sleep,
      );
      const messageId = response.data?.message_id;
      if (!messageId) throw new Error("Feishu sendCard did not return message_id");
      const threadId = response.data?.thread_id;
      if (threadId && threadIdPattern.test(threadId)) {
        rememberRoot(chatId, threadId, messageId);
      }
      return { messageId, threadId };
    },

    async patchCard(messageId: string, card: Record<string, unknown>) {
      await feishuRequest(
        "patch card",
        () =>
          client.im.v1.message.patch({
            path: { message_id: messageId },
            data: { content: JSON.stringify(card) },
          }),
        true,
        sleep,
        patchReqOpts,
      );
    },

    async replyInThread(rootId: string, text: string, key?: string) {
      const uuid = stableMessageUuid("reply", rootId, key);
      const response = await feishuRequest(
        "reply in thread",
        () =>
          client.im.v1.message.reply({
            path: { message_id: rootId },
            data: {
              msg_type: "text",
              content: JSON.stringify({ text: sanitizeAtTags(text) }),
              reply_in_thread: true,
              uuid,
            },
          }),
        true,
        sleep,
      );
      const messageId = response.data?.message_id ?? rootId;
      const threadId = response.data?.thread_id;
      const chatId = response.data?.chat_id;
      if (chatId && threadId && threadIdPattern.test(threadId)) {
        rememberRoot(chatId, threadId, rootId);
      }
      return { messageId, threadId };
    },

    async replyCardInThread(rootId: string, card: Record<string, unknown>, key?: string) {
      const uuid = stableMessageUuid("reply-card", rootId, key);
      const response = await feishuRequest(
        "reply card in thread",
        () =>
          client.im.v1.message.reply({
            path: { message_id: rootId },
            data: {
              msg_type: "interactive",
              content: JSON.stringify(card),
              reply_in_thread: true,
              uuid,
            },
          }),
        true,
        sleep,
      );
      const messageId = response.data?.message_id ?? rootId;
      const threadId = response.data?.thread_id;
      const chatId = response.data?.chat_id;
      if (chatId && threadId && threadIdPattern.test(threadId)) {
        rememberRoot(chatId, threadId, rootId);
      }
      return { messageId, threadId };
    },

    async pinMessage(messageId: string) {
      await feishuRequest(
        "pin message",
        () =>
          client.im.v1.pin.create({
            data: { message_id: messageId },
          }),
        true,
        sleep,
      );
    },

    async unpinMessage(messageId: string) {
      await feishuRequest(
        "unpin message",
        () =>
          client.im.v1.pin.delete({
            path: { message_id: messageId },
          }),
        true,
        sleep,
      );
    },

    async addReaction(messageId: string, emojiType: string) {
      const response = await feishuRequest(
        "add reaction",
        () =>
          client.im.v1.messageReaction.create({
            path: { message_id: messageId },
            data: { reaction_type: { emoji_type: emojiType } },
          }),
        true,
        sleep,
        reactionReqOpts,
      );
      return response.data?.reaction_id;
    },

    async removeReaction(messageId: string, reactionId: string) {
      await feishuRequest(
        "remove reaction",
        () =>
          client.im.v1.messageReaction.delete({
            path: { message_id: messageId, reaction_id: reactionId },
          }),
        true,
        sleep,
        reactionReqOpts,
      );
    },

    async downloadImage(messageId: string, imageKey: string, destDir: string, index = 0) {
      if (
        !messageIdPattern.test(messageId) ||
        !imageKeyPattern.test(imageKey) ||
        !Number.isSafeInteger(index) ||
        index < 0 ||
        index >= maxImagesPerMessage
      ) {
        return undefined;
      }
      try {
        return await executeWithRetry(
          "download image",
          async () => {
            const resource = await client.im.v1.messageResource.get({
              path: { message_id: messageId, file_key: imageKey },
              params: { type: "image" },
            });
            return saveImage(resource.getReadableStream(), destDir, messageId, index, imageKey, MEDIA_TIMEOUT_MS);
          },
          true,
          sleep,
          RETRY_BASE_DELAYS_MS.length,
        );
      } catch {
        return undefined;
      }
    },

    async uploadImage(filePath: string): Promise<string | undefined> {
      try {
        const meta = await inspectLocalImageFile(filePath);
        if (!meta) return undefined;

        const cacheKey = `${filePath}:${meta.mtimeMs}:${meta.size}`;
        const cached = uploadedImageCache.get(cacheKey);
        if (cached) {
          uploadedImageCache.delete(cacheKey);
          uploadedImageCache.set(cacheKey, cached);
          return cached;
        }

        const res = await executeWithRetry(
          "upload image",
          () =>
            client.im.v1.image.create({
              data: {
                image_type: "message",
                image: createReadStream(filePath),
              },
            }),
          true,
          sleep,
          RETRY_BASE_DELAYS_MS.length,
        );
        const raw = res as { image_key?: string; data?: { image_key?: string } } | null | undefined;
        const imageKey =
          typeof raw?.image_key === "string"
            ? raw.image_key
            : typeof raw?.data?.image_key === "string"
              ? raw.data.image_key
              : undefined;
        if (!imageKey || !imageKeyPattern.test(imageKey)) {
          return undefined;
        }

        uploadedImageCache.set(cacheKey, imageKey);
        if (uploadedImageCache.size > UPLOAD_IMAGE_CACHE_MAX) {
          const oldest = uploadedImageCache.keys().next().value;
          if (oldest) uploadedImageCache.delete(oldest);
        }
        return imageKey;
      } catch {
        return undefined;
      }
    },

    async getChatInfo(chatId: string): Promise<ChatInfo | undefined> {
      const response = await feishuRequest(
        "get chat info",
        () => client.im.v1.chat.get({ path: { chat_id: chatId } }),
        true,
        sleep,
      );
      return response.data as ChatInfo | undefined;
    },

    async verifyCredentials(): Promise<{ botOpenId?: string; appName?: string }> {
      const response = await feishuRequest(
        "verify bot credentials",
        () =>
          client.request({
            method: "GET",
            url: "/open-apis/bot/v3/info",
          }) as Promise<{ code?: number; msg?: string; bot?: { open_id?: string; app_name?: string } }>,
        true,
        sleep,
      );
      return {
        botOpenId: response.bot?.open_id,
        appName: response.bot?.app_name,
      };
    },
  };
}
