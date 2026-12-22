import type { WSClient } from "@larksuiteoapi/node-sdk";
import type { CardActionResult, IncomingMessage, RelayCardAction } from "../types.js";

export const openIdPattern = /^ou_[A-Za-z0-9]+$/;
export const chatIdPattern = /^oc_[A-Za-z0-9]+$/;
export const messageIdPattern = /^om_[A-Za-z0-9]+$/;
export const threadIdPattern = /^omt_[A-Za-z0-9]+$/;
export const appIdPattern = /^cli_[A-Za-z0-9]+$/;
export const imageKeyPattern = /^img_[A-Za-z0-9_-]+$/;
export const conversationIdPattern = /^[A-Za-z0-9_-]{4,128}$/;
export const maxImagesPerMessage = 6;

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function matchId(value: unknown, pattern: RegExp): string | undefined {
  return typeof value === "string" && pattern.test(value) ? value : undefined;
}

export interface DecodedMessage {
  message: IncomingMessage;
  topic?: {
    id: string;
    sentAt?: number;
    fallbackParentId?: string;
  };
}

interface Mention {
  key?: string;
  openId?: string;
  name?: string;
  mentionedType?: string;
}

function readMentions(value: unknown) {
  const mentions: Mention[] = [];
  const byKey = new Map<string, Mention>();
  const byOpenId = new Map<string, Mention>();
  for (const valueEntry of Array.isArray(value) ? value : []) {
    const entry = fields(valueEntry);
    const mention: Mention = {
      key: typeof entry.key === "string" ? entry.key : undefined,
      openId: matchId(fields(entry.id).open_id, openIdPattern),
      name: typeof entry.name === "string" ? entry.name : undefined,
      mentionedType: typeof entry.mentioned_type === "string" ? entry.mentioned_type : undefined,
    };
    mentions.push(mention);
    if (mention.key) byKey.set(mention.key, mention);
    if (mention.openId) byOpenId.set(mention.openId, mention);
  }
  return { mentions, byKey, byOpenId };
}

function mentionKeysPattern(keys: string[]): string {
  const escaped = keys
    .sort((left, right) => right.length - left.length)
    .map(key => key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return `(?:${escaped.join("|")})(?!\\d)`;
}

function readContent(
  content: unknown,
  messageType: unknown,
  rawMentions: unknown,
  botOpenId?: string,
) {
  const parsed = fields(content);
  const imageKeys = new Set<string>();
  let mentionedBot = false;

  const addImage = (value: unknown) => {
    const key = matchId(value, imageKeyPattern);
    if (key && imageKeys.size < maxImagesPerMessage) imageKeys.add(key);
  };

  const { mentions, byKey, byOpenId } = readMentions(rawMentions);
  const isBot = (entry?: Mention) =>
    Boolean(entry && entry.key !== "@_all" && (botOpenId ? entry.openId === botOpenId : entry.mentionedType === "bot"));
  let mentionedOther = mentions.some(mention => !isBot(mention));

  const botKeys = [...byKey].filter(([, mention]) => isBot(mention)).map(([key]) => key);
  const namedKeys = [...byKey].filter(([, mention]) => !isBot(mention) && mention.name).map(([key]) => key);
  const botPattern = botKeys.length ? mentionKeysPattern(botKeys) : undefined;
  const stripBots = botPattern ? new RegExp(`[ \\t]*${botPattern}(?:[ \\t]*${botPattern})*[ \\t]*`, "g") : undefined;
  const namedPattern = namedKeys.length ? new RegExp(mentionKeysPattern(namedKeys), "g") : undefined;

  function withMentions(text: string, inline = false): string {
    const stripped = stripBots
      ? text.replace(stripBots, (span, offset: number) => {
          mentionedBot = true;
          const end = offset + span.length;
          const betweenWords =
            offset > 0 &&
            end < text.length &&
            !/[\r\n]/.test(text[offset - 1]) &&
            !/[\r\n]/.test(text[end]);
          return (inline || betweenWords) && /[ \t]/.test(span) ? " " : "";
        })
      : text;
    return namedPattern ? stripped.replace(namedPattern, key => `@${byKey.get(key)?.name}`) : stripped;
  }

  function postMention(userId: unknown) {
    if (typeof userId !== "string" || !userId) return undefined;
    const known = byKey.get(userId) ?? byOpenId.get(userId);
    const addressedToBot = userId !== "all" && userId !== "@_all" && (userId === botOpenId || isBot(known));
    return { userId, known, addressedToBot };
  }

  let text = "";
  if (messageType === "text") {
    if (typeof parsed.text !== "string") return undefined;
    text = withMentions(parsed.text);
  } else if (messageType === "image") {
    addImage(parsed.image_key);
    if (!imageKeys.size) return undefined;
  } else if (messageType === "post") {
    const variants = [parsed, fields(parsed.zh_cn), ...Object.values(parsed).map(fields)];
    const post = variants.find(value => Array.isArray(value.content));
    if (!post) return undefined;
    const lines: string[] = [];
    if (typeof post.title === "string" && post.title.trim()) {
      lines.push(withMentions(post.title).trim());
    }
    for (const paragraph of post.content as unknown[]) {
      if (!Array.isArray(paragraph)) continue;
      let line = "";
      const flush = () => {
        if (line.trim()) lines.push(line.replace(/[ \t]{2,}/g, " ").trim());
        line = "";
      };
      for (const part of paragraph) {
        const el = fields(part);
        const label = typeof el.text === "string" ? el.text : "";
        if (el.tag === "text") {
          line += withMentions(label, true);
        } else if (el.tag === "a") {
          line += withMentions(label, true);
          if (typeof el.href === "string" && el.href && el.href !== label) line += ` (${el.href})`;
        } else if (el.tag === "code_block") {
          flush();
          const language = el.language ?? el.lang;
          const info = typeof language === "string" && /^[A-Za-z0-9_+.-]+$/.test(language) ? language : "";
          const fenceLength = (label.match(/`{3,}/g) ?? []).reduce(
            (longest, ticks) => Math.max(longest, ticks.length + 1),
            3,
          );
          const fence = "`".repeat(fenceLength);
          lines.push(`${fence}${info}\n${label}\n${fence}`);
        } else if (el.tag === "at") {
          const mention = postMention(el.user_id);
          if (mention?.addressedToBot) {
            mentionedBot = true;
          } else {
            if (mention) mentionedOther = true;
            const name =
              (typeof el.user_name === "string" && el.user_name) ||
              mention?.known?.name ||
              mention?.userId;
            if (name) line += `@${name}`;
          }
        } else if (el.tag === "img") {
          addImage(el.image_key);
        }
      }
      flush();
    }
    text = lines.join("\n");
    mentionedOther ||= variants.some(
      variant =>
        variant !== post &&
        Array.isArray(variant.content) &&
        variant.content.some(
          paragraph =>
            Array.isArray(paragraph) &&
            paragraph.some(part => {
              const el = fields(part);
              return el.tag === "at" && postMention(el.user_id)?.addressedToBot === false;
            }),
        ),
    );
  } else {
    return undefined;
  }

  return {
    text: text.trim(),
    imageKeys: [...imageKeys],
    mentionedBot,
    mentionedOther,
  };
}

export function decodeMessage(raw: unknown, appId: string, botOpenId?: string): DecodedMessage | undefined {
  const envelope = fields(raw);
  const sender = fields(envelope.sender);
  const message = fields(envelope.message);
  const openId = matchId(fields(sender.sender_id).open_id, openIdPattern);
  const messageId = matchId(message.message_id, messageIdPattern);
  const chatId = matchId(message.chat_id, chatIdPattern);
  const eventId = envelope.event_id;
  if (
    envelope.app_id !== appId ||
    typeof eventId !== "string" ||
    !eventId ||
    sender.sender_type !== "user" ||
    !openId ||
    !messageId ||
    !chatId
  ) {
    return undefined;
  }
  if (message.chat_type !== "p2p" && message.chat_type !== "group" && message.chat_type !== "topic") {
    return undefined;
  }
  if (typeof message.content !== "string" || !["text", "post", "image"].includes(String(message.message_type))) {
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(message.content);
  } catch {
    return undefined;
  }

  const input = readContent(parsed, message.message_type, message.mentions, botOpenId);
  if (!input) return undefined;

  const parentId = matchId(message.parent_id, messageIdPattern);
  const explicitRoot = matchId(message.root_id, messageIdPattern);
  const rootId = explicitRoot ?? parentId ?? messageId;
  const topicId = matchId(message.thread_id, threadIdPattern);
  if (message.thread_id && !topicId && rootId === messageId) return undefined;

  const sentAt = typeof message.create_time === "string" ? Number(message.create_time) : NaN;
  const group = message.chat_type !== "p2p";
  if (!input.text && !input.imageKeys.length) return undefined;

  return {
    message: {
      eventId,
      messageId,
      rootId,
      ...(topicId ? { threadId: topicId } : {}),
      openId,
      chatId,
      text: input.text,
      group,
      mentionedBot: input.mentionedBot,
      mentionedOther: input.mentionedOther,
      ...(input.imageKeys.length ? { imageKeys: input.imageKeys } : {}),
      ...(parentId && parentId !== rootId ? { replyToMessageId: parentId } : {}),
    },
    ...(topicId
      ? {
          topic: {
            id: topicId,
            sentAt: Number.isSafeInteger(sentAt) && sentAt > 0 ? sentAt : undefined,
            ...(group && !explicitRoot && parentId ? { fallbackParentId: parentId } : {}),
          },
        }
      : {}),
  };
}

export function decodeCardAction(raw: unknown, appId: string): RelayCardAction | undefined {
  const envelope = fields(raw);
  const action = fields(envelope.action);
  const value = fields(action.value);
  const context = fields(envelope.context);
  const openId = matchId(fields(envelope.operator).open_id, openIdPattern);
  const messageId = matchId(context.open_message_id ?? envelope.open_message_id, messageIdPattern);
  const chatId = matchId(context.open_chat_id ?? envelope.open_chat_id, chatIdPattern);
  const eventId = envelope.event_id;

  if (
    envelope.app_id !== appId ||
    typeof eventId !== "string" ||
    !eventId ||
    !openId ||
    !messageId ||
    !chatId
  ) {
    return undefined;
  }
  if (action.tag !== "button" || value.kind !== "agy_relay") {
    return undefined;
  }

  if (value.action === "open_conv") {
    const conversationId = matchId(value.conversationId, conversationIdPattern);
    if (!conversationId) return undefined;
    return {
      kind: "open_conv",
      conversationId,
      eventId,
      messageId,
      chatId,
      openId,
    };
  }
  if (value.action === "refresh_dir") {
    return { kind: "refresh_dir", eventId, messageId, chatId, openId };
  }
  if (value.action === "toggle_relay") {
    const target = value.target === "on" || value.target === "off" ? value.target : undefined;
    return {
      kind: "toggle_relay",
      ...(target ? { target } : {}),
      eventId,
      messageId,
      chatId,
      openId,
    };
  }
  return undefined;
}

export function buildCardActionReply(result: CardActionResult): Record<string, unknown> {
  return {
    ...(result.toast ? { toast: result.toast } : {}),
    ...(result.card ? { card: { type: "raw", data: result.card } } : {}),
  };
}

type FrameHeader = { key: string; value: string };
export interface WsFrame {
  headers: FrameHeader[];
  payload: Uint8Array;
}
interface FrameHandlers {
  handleEventData(frame: WsFrame): Promise<void>;
  sendMessage(frame: WsFrame): void;
}

// SDK 1.77.0 only admits type=event. Dispatch card frames through the SDK's
// existing reassembly/ack path, keeping the original header on the response.
export function enableCardFrames(ws: WSClient): void {
  const transport = ws as unknown as FrameHandlers;
  if (typeof transport.handleEventData !== "function" || typeof transport.sendMessage !== "function") {
    throw new Error("Current Feishu SDK WebSocket frame interface is incompatible with card frames");
  }
  const receive = transport.handleEventData.bind(transport);
  const send = transport.sendMessage.bind(transport);
  const rewritten = new WeakSet<FrameHeader>();
  transport.handleEventData = frame =>
    receive({
      ...frame,
      headers: frame.headers.map(header => {
        if (header.key !== "type" || header.value !== "card") return header;
        const normalized = { ...header, value: "event" };
        rewritten.add(normalized);
        return normalized;
      }),
    });
  transport.sendMessage = frame =>
    send({
      ...frame,
      headers: frame.headers.map(header => (rewritten.has(header) ? { ...header, value: "card" } : header)),
    });
}

export function sanitizeAtTags(text: string): string {
  return text.replace(/<(?=\/?at\b)/gi, "＜");
}

export function splitMessageChunks(text: string, maxChars = 3500): string[] {
  const normalized = text.trim();
  if (!normalized) return [];
  const chars = Array.from(normalized);
  if (chars.length <= maxChars) return [normalized];

  const chunks: string[] = [];
  let remaining = normalized;
  while (Array.from(remaining).length > maxChars) {
    const slice = Array.from(remaining).slice(0, maxChars).join("");
    let cut = slice.lastIndexOf("\n\n");
    if (cut < Math.floor(slice.length * 0.4)) cut = slice.lastIndexOf("\n");
    if (cut < Math.floor(slice.length * 0.4)) cut = slice.length;
    const part = slice.slice(0, cut).trimEnd();
    if (part) chunks.push(part);
    remaining = remaining.slice(cut).trimStart();
  }
  if (remaining.trim()) chunks.push(remaining.trim());
  return chunks;
}
