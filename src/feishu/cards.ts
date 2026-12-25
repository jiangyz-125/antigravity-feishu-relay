import { createHash } from "node:crypto";
import { formatModelLabel } from "../transcript.js";
import type { AgyConversation, ConversationCardStatus, ConversationMapping } from "../types.js";

const MAX_CARD_BYTES = 24_000;
const MAX_REPLY_CARD_BYTES = 20_000;
const MAX_DIRECTORY_ROWS = 30;
const MAX_RECENT_CONVERSATIONS = 8;
const VALID_IMAGE_KEY_RE = /^img_[A-Za-z0-9_-]+$/;
const MARKDOWN_IMAGE_RE = /!\[([^\]]*)\]\(([^)\r\n]+)\)/g;
const VALID_MARKDOWN_IMAGE_RE = /!\[([^\]]*)\]\((img_[A-Za-z0-9_-]+)\)/g;

export function stripControlChars(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, "");
}

export function sanitizeMarkdown(text: string): string {
  return stripControlChars(text)
    .replace(/<(?=\/?at\b)/gi, "＜")
    .replace(MARKDOWN_IMAGE_RE, (_full, alt: string, rawTarget: string) => {
      const target = rawTarget.trim();
      if (VALID_IMAGE_KEY_RE.test(target)) {
        return `![${alt}](${target})`;
      }
      const label = alt.trim();
      return label ? `[图片: ${label}]` : "[图片]";
    });
}

function escapeInlineMarkdown(text: string): string {
  return sanitizeMarkdown(text)
    .replace(/\r?\n+/g, " ")
    .replace(/([\\*_`~[\]])/g, "\\$1")
    .trim();
}

export function clipChars(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  if (maxChars <= 1) return chars.slice(0, maxChars).join("");
  return `${chars.slice(0, maxChars - 1).join("").trimEnd()}…`;
}

export function makePlainSummary(markdownText: string, maxChars = 60): string {
  const plain = stripControlChars(markdownText)
    .replace(/```[\s\S]*?```/g, " [代码块] ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, (_m, alt: string) => (alt.trim() ? `[图片: ${alt.trim()}]` : "[图片]"))
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+>]\s+/gm, "")
    .replace(/(\*\*|\*|~~)/g, "")
    .replace(/(^|[^\p{L}\p{N}_])_+|_+([^\p{L}\p{N}_]|$)/gu, "$1$2")
    .replace(/\s+/gu, " ")
    .trim();
  return clipChars(plain || "新消息", maxChars);
}

export function formatRelativeTime(isoTime?: string, nowMs = Date.now()): string {
  if (!isoTime) return "";
  const ts = Date.parse(isoTime);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}小时前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return `${diffDay}天前`;
  const d = new Date(ts);
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${month}-${day}`;
}

export function formatTimeShort(isoTime?: string): string {
  const d = isoTime ? new Date(isoTime) : new Date();
  if (Number.isNaN(d.getTime())) return "";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

export function formatTimeHHMM(isoTime?: string): string {
  const d = isoTime ? new Date(isoTime) : new Date();
  if (Number.isNaN(d.getTime())) return "";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function buildMarkdownCardElements(sanitizedMarkdown: string): Array<Record<string, unknown>> {
  const elements: Array<Record<string, unknown>> = [];
  let textLines: string[] = [];
  let inCodeBlock = false;
  let fenceChar = "";
  let fenceLen = 0;

  const flushText = () => {
    const joined = textLines.join("\n").trim();
    textLines = [];
    if (joined) {
      elements.push({ tag: "markdown", content: joined });
    }
  };

  for (const line of sanitizedMarkdown.split("\n")) {
    if (inCodeBlock) {
      textLines.push(line);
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
      textLines.push(line);
      continue;
    }

    const matches = [...line.matchAll(VALID_MARKDOWN_IMAGE_RE)];
    if (matches.length === 0) {
      textLines.push(line);
      continue;
    }

    let cursor = 0;
    for (const match of matches) {
      const start = match.index ?? 0;
      const before = line.slice(cursor, start);
      if (before.trim()) {
        textLines.push(before.trimEnd());
      }
      flushText();
      const alt = (match[1] ?? "").trim();
      const imgKey = match[2];
      elements.push({
        tag: "img",
        img_key: imgKey,
        preview: true,
        alt: {
          tag: "plain_text",
          content: clipChars(alt || "图片", 100),
        },
      });
      cursor = start + match[0].length;
    }

    const after = line.slice(cursor);
    if (after.trim()) {
      textLines.push(after.trimStart());
    }
  }

  flushText();
  return elements.length > 0 ? elements : [{ tag: "markdown", content: " " }];
}

export function buildHeadlessMarkdownCard(markdownText: string): Record<string, unknown> {
  const content = sanitizeMarkdown(markdownText).trim() || " ";
  return {
    schema: "2.0",
    config: {
      width_mode: "fill",
      summary: {
        content: makePlainSummary(content, 60),
      },
    },
    body: {
      elements: buildMarkdownCardElements(content),
    },
  };
}

export interface DesktopUserCardOptions {
  hasImage?: boolean;
  imageKeys?: string[];
}

export function buildDesktopUserCard(
  text: string,
  options?: DesktopUserCardOptions | boolean,
): Record<string, unknown> {
  const opts: DesktopUserCardOptions =
    typeof options === "boolean" ? { hasImage: options } : (options ?? {});
  const cleaned = sanitizeMarkdown(text).replace(/\r\n/g, "\n").trim();
  const validImageKeys = (opts.imageKeys ?? []).filter(key => VALID_IMAGE_KEY_RE.test(key));
  const hasImage = Boolean(opts.hasImage) || validImageKeys.length > 0;

  const elements: Array<Record<string, unknown>> = [
    {
      tag: "markdown",
      content: "💻 **你在桌面端**",
    },
  ];

  if (cleaned) {
    elements.push({
      tag: "markdown",
      content: cleaned,
    });
  }

  for (const imgKey of validImageKeys) {
    elements.push({
      tag: "img",
      img_key: imgKey,
      preview: true,
      alt: {
        tag: "plain_text",
        content: "桌面端图片",
      },
    });
  }

  if (hasImage && validImageKeys.length === 0) {
    elements.push({
      tag: "markdown",
      content: "📎 _（桌面端附带图片）_",
    });
  }

  const summarySource = cleaned
    .split("\n")
    .filter(line => !/^\s*>/.test(line))
    .join("\n")
    .trim();
  const summaryBody = makePlainSummary(summarySource || cleaned || (hasImage ? "附带图片" : "新消息"), 48);

  return {
    schema: "2.0",
    config: {
      width_mode: "fill",
      summary: {
        content: clipChars(`💻 你在桌面端: ${summaryBody}`, 60),
      },
    },
    body: {
      elements,
    },
  };
}

export function buildOmittedHistoryNotice(omittedRounds: number, keptRounds = 3): Record<string, unknown> {
  const notice = `… 已省略更早的 ${omittedRounds} 轮桌面记录，以下为最近 ${keptRounds} 轮 …`;
  return {
    schema: "2.0",
    config: {
      width_mode: "fill",
      summary: {
        content: clipChars(notice, 60),
      },
    },
    body: {
      elements: [
        {
          tag: "markdown",
          content: `_${notice}_`,
        },
      ],
    },
  };
}

function splitChunkBalanceFences(text: string, maxChars: number): string[] {
  const normalized = sanitizeMarkdown(text).trim();
  if (!normalized) return [];

  const chunks: string[] = [];
  let remaining = normalized;
  let openFenceHeader: string | undefined;

  while (remaining.length > 0) {
    const prefix = openFenceHeader ? `${openFenceHeader}\n` : "";
    const effectiveLimit = Math.max(200, maxChars - prefix.length - 16);
    const chars = Array.from(remaining);
    let partRaw: string;

    if (chars.length <= effectiveLimit) {
      partRaw = remaining;
      remaining = "";
    } else {
      const slice = chars.slice(0, effectiveLimit).join("");
      let cut = slice.lastIndexOf("\n\n");
      if (cut < Math.floor(slice.length * 0.4)) cut = slice.lastIndexOf("\n");
      if (cut < Math.floor(slice.length * 0.4)) cut = slice.length;
      partRaw = slice.slice(0, cut).trimEnd();
      remaining = remaining.slice(cut).trimStart();
    }

    let body = `${prefix}${partRaw}`.trim();
    const fenceLines = body.match(/^[ \t]*```[^\n]*$/gm) ?? [];
    if (fenceLines.length % 2 === 1) {
      // Find the last opening fence header so the next chunk reopens cleanly.
      const lastFence = fenceLines[fenceLines.length - 1].trim();
      openFenceHeader = lastFence === "```" ? "```" : lastFence;
      body = `${body}\n\`\`\``;
    } else {
      openFenceHeader = undefined;
    }
    if (body) chunks.push(body);
  }
  return chunks;
}

export function splitMarkdownChunks(
  markdownText: string,
  maxChars = 3500,
  maxBytes = MAX_REPLY_CARD_BYTES,
): string[] {
  const trimmed = sanitizeMarkdown(markdownText).trim();
  if (!trimmed) return [];

  let charBudget = maxChars;
  while (charBudget >= 400) {
    const textChunks = splitChunkBalanceFences(trimmed, charBudget);
    const allFit = textChunks.every(
      chunk => Buffer.byteLength(JSON.stringify(buildHeadlessMarkdownCard(chunk))) <= maxBytes,
    );
    if (allFit) return textChunks;
    charBudget = Math.floor(charBudget * 0.65);
  }

  // Last-resort hard split for extreme multi-byte payloads.
  return splitChunkBalanceFences(trimmed, 400);
}

export function splitMarkdownCards(
  markdownText: string,
  maxChars = 3500,
  maxBytes = MAX_REPLY_CARD_BYTES,
): Array<Record<string, unknown>> {
  return splitMarkdownChunks(markdownText, maxChars, maxBytes).map(chunk => buildHeadlessMarkdownCard(chunk));
}

function directoryDot(conv: AgyConversation, mapping?: ConversationMapping): string {
  if (conv.running || mapping?.status === "running") return "🔵";
  if (mapping?.status === "waiting") return "🟠";
  if (mapping?.status === "error") return "🔴";
  return "🟢";
}

function formatConversationLine(
  conv: AgyConversation,
  mapping: ConversationMapping | undefined,
  titleMaxChars: number,
  nowMs: number,
): string {
  const dot = directoryDot(conv, mapping);
  const title = escapeInlineMarkdown(clipChars(conv.title || conv.conversationId, titleMaxChars));
  const rel = formatRelativeTime(conv.updateTime ?? mapping?.lastUpdatedAt, nowMs);
  return `${dot} **${title}**${rel ? ` · ${rel}` : ""}`;
}

function buildPullIntoChatRow(
  conv: AgyConversation,
  mapping: ConversationMapping | undefined,
  titleMaxChars: number,
  nowMs: number,
): Record<string, unknown> {
  const label = formatConversationLine(conv, mapping, titleMaxChars, nowMs);

  return {
    tag: "column_set",
    flex_mode: "none",
    horizontal_spacing: "small",
    columns: [
      {
        tag: "column",
        width: "weighted",
        weight: 1,
        vertical_align: "center",
        elements: [
          {
            tag: "markdown",
            content: label,
          },
        ],
      },
      {
        tag: "column",
        width: "auto",
        vertical_align: "center",
        elements: [
          {
            tag: "button",
            text: { tag: "plain_text", content: "拉入聊天" },
            type: "primary",
            size: "small",
            behaviors: [
              {
                type: "callback",
                value: {
                  kind: "agy_relay",
                  action: "open_conv",
                  conversationId: conv.conversationId,
                },
              },
            ],
          },
        ],
      },
    ],
  };
}

export interface DirectoryCardInput {
  active: boolean;
  conversations: AgyConversation[];
  mappings: Record<string, ConversationMapping>;
  openedConversationIds?: ReadonlySet<string>;
  updatedAt?: string;
  nowMs?: number;
}

function selectDirectoryBuckets(
  input: Pick<DirectoryCardInput, "conversations" | "mappings" | "openedConversationIds">,
) {
  const nonArchived = input.conversations
    .filter(c => !c.archived)
    .slice()
    .sort((a, b) => {
      const ta = a.updateTime ? Date.parse(a.updateTime) : 0;
      const tb = b.updateTime ? Date.parse(b.updateTime) : 0;
      return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
    });

  const pinnedAll = nonArchived.filter(c => c.pinned);
  const recentAll = nonArchived.filter(c => !c.pinned).slice(0, MAX_RECENT_CONVERSATIONS);

  const isOpened = (conversationId: string): boolean => {
    if (input.openedConversationIds !== undefined) {
      return input.openedConversationIds.has(conversationId);
    }
    return input.mappings[conversationId]?.hasLiveCard === true;
  };

  return { pinnedAll, recentAll, isOpened };
}

export function computeDirectoryFingerprint(
  input: Pick<DirectoryCardInput, "active" | "conversations" | "mappings" | "openedConversationIds">,
): string {
  const { pinnedAll, recentAll, isOpened } = selectDirectoryBuckets(input);
  const payload = {
    active: input.active,
    pinned: pinnedAll.map(c => ({
      id: c.conversationId,
      title: c.title,
    })),
    recent: recentAll.map(c => ({
      id: c.conversationId,
      title: c.title,
      opened: isOpened(c.conversationId),
    })),
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export function buildDirectoryCard(input: DirectoryCardInput): Record<string, unknown> {
  const nowMs = input.nowMs ?? Date.now();
  const { pinnedAll, recentAll, isOpened } = selectDirectoryBuckets(input);

  const renderWithLimits = (
    maxPinnedRows: number,
    maxRecentRows: number,
    titleMaxChars: number,
  ): Record<string, unknown> => {
    const pinnedShown = pinnedAll.slice(0, maxPinnedRows);
    const recentShown = recentAll.slice(0, maxRecentRows);
    const omittedPinned = Math.max(0, pinnedAll.length - pinnedShown.length);
    const timeStr = formatTimeShort(input.updatedAt);

    const elements: Array<Record<string, unknown>> = [
      {
        tag: "markdown",
        content: input.active
          ? `全局接力已开启${timeStr ? ` · 同步于 ${timeStr}` : ""}。所有置顶对话已自动拉入并 Pin 到右上角列表（每 30 秒自动同步）；非置顶对话可点击 **拉入聊天**；主输入框直发将开启新对话。`
          : `桌面端控制中（静音）${timeStr ? ` · 同步于 ${timeStr}` : ""}。点击 **▶ 开启交接**、点击 **拉入聊天**，或直接发消息即可自动唤醒。`,
      },
      { tag: "hr" },
      { tag: "markdown", content: `**📌 置顶对话**（${pinnedAll.length}）` },
    ];

    if (pinnedShown.length === 0) {
      elements.push({ tag: "markdown", content: "_暂无置顶对话_" });
    } else {
      const pinnedLines = pinnedShown.map(conv =>
        formatConversationLine(conv, input.mappings[conv.conversationId], titleMaxChars, nowMs),
      );
      elements.push({ tag: "markdown", content: pinnedLines.join("\n") });
      if (omittedPinned > 0) {
        elements.push({ tag: "markdown", content: `_另有 ${omittedPinned} 个置顶对话未展示_` });
      }
    }

    elements.push({ tag: "hr" });
    elements.push({ tag: "markdown", content: `**💬 最近对话**（${recentAll.length}）` });

    if (recentShown.length === 0) {
      elements.push({ tag: "markdown", content: "_暂无最近非置顶对话_" });
    } else {
      for (const conv of recentShown) {
        if (isOpened(conv.conversationId)) {
          elements.push({
            tag: "markdown",
            content: `${formatConversationLine(conv, input.mappings[conv.conversationId], titleMaxChars, nowMs)} · 已在聊天中`,
          });
        } else {
          elements.push(
            buildPullIntoChatRow(
              conv,
              input.mappings[conv.conversationId],
              titleMaxChars,
              nowMs,
            ),
          );
        }
      }
    }

    elements.push({ tag: "hr" });
    elements.push({
      tag: "button",
      text: {
        tag: "plain_text",
        content: input.active ? "⏸ 关闭交接" : "▶ 开启交接",
      },
      type: input.active ? "default" : "primary",
      width: "fill",
      behaviors: [
        {
          type: "callback",
          value: {
            kind: "agy_relay",
            action: "toggle_relay",
            target: input.active ? "off" : "on",
          },
        },
      ],
    });

    const headerTitle = input.active
      ? "🟢 接力中 · Antigravity 全部对话目录"
      : "⚪ 未交接 · Antigravity 全部对话目录";

    return {
      schema: "2.0",
      config: {
        update_multi: true,
        width_mode: "fill",
        summary: {
          content: `${headerTitle}（置顶 ${pinnedAll.length} / 最近 ${recentAll.length}）`,
        },
      },
      header: {
        template: input.active ? "green" : "grey",
        title: {
          tag: "plain_text",
          content: headerTitle,
        },
      },
      body: {
        elements,
      },
    };
  };

  let maxPinned = Math.min(pinnedAll.length, MAX_DIRECTORY_ROWS);
  let maxRecent = Math.min(recentAll.length, Math.max(0, MAX_DIRECTORY_ROWS - maxPinned));
  if (pinnedAll.length < MAX_DIRECTORY_ROWS) {
    maxRecent = Math.min(recentAll.length, MAX_DIRECTORY_ROWS - maxPinned);
  }
  let titleLimit = 44;

  let card = renderWithLimits(maxPinned, maxRecent, titleLimit);
  while (Buffer.byteLength(JSON.stringify(card)) > MAX_CARD_BYTES) {
    if (maxRecent > 0) {
      maxRecent = Math.max(0, maxRecent - 2);
    } else if (titleLimit > 20) {
      titleLimit -= 8;
    } else if (maxPinned > 1) {
      maxPinned = Math.max(1, maxPinned - 2);
    } else {
      break;
    }
    card = renderWithLimits(maxPinned, maxRecent, titleLimit);
  }
  return card;
}

export interface LiveStatusCardInput {
  conversationId: string;
  title: string;
  status: ConversationCardStatus;
  runningDetail?: string;
  modelName?: string;
  errorDetail?: string;
  excerpt?: string;
  updatedAt?: string;
  pinned?: boolean;
}

const LIVE_STATUS_META: Record<
  ConversationCardStatus,
  { template: string; label: string }
> = {
  running: {
    template: "blue",
    label: "🔵 运行中",
  },
  idle: {
    template: "green",
    label: "🟢 空闲",
  },
  waiting: {
    template: "orange",
    label: "🟠 等待你回复",
  },
  error: {
    template: "red",
    label: "🔴 执行异常",
  },
  inactive: {
    template: "grey",
    label: "⚪ 未交接",
  },
  superseded: {
    template: "grey",
    label: "⚪ 已归档",
  },
};

function normalizeLiveCardFields(input: LiveStatusCardInput) {
  const meta = LIVE_STATUS_META[input.status];
  const rawTitle =
    stripControlChars(input.title || input.conversationId).replace(/\s+/g, " ").trim() || input.conversationId;
  const safeTitle = clipChars(rawTitle, 60);
  const cleanRunningDetail =
    input.status === "running" && input.runningDetail
      ? clipChars(stripControlChars(input.runningDetail).replace(/\s+/g, " ").trim(), 40)
      : undefined;
  const statusLabel = cleanRunningDetail ? `🔵 ${cleanRunningDetail}` : meta.label;
  const modelLabel = formatModelLabel(input.modelName);
  const timeStr = formatTimeHHMM(input.updatedAt);
  const cleanError =
    input.status === "error" && input.errorDetail
      ? clipChars(sanitizeMarkdown(input.errorDetail).replace(/\s+/g, " ").trim(), 160)
      : undefined;
  return {
    template: meta.template,
    safeTitle,
    statusLabel,
    cleanRunningDetail,
    modelLabel,
    timeStr,
    cleanError,
    pinned: Boolean(input.pinned),
  };
}

export function computeLiveCardFingerprint(input: LiveStatusCardInput): string {
  const fields = normalizeLiveCardFields(input);
  const payload = {
    title: fields.safeTitle,
    status: input.status,
    runningDetail: fields.cleanRunningDetail ?? "",
    modelName: fields.modelLabel ?? "",
    pinned: fields.pinned,
    errorDetail: fields.cleanError ?? "",
    updatedHHMM: fields.timeStr,
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export function buildLiveStatusCard(input: LiveStatusCardInput): Record<string, unknown> {
  const fields = normalizeLiveCardFields(input);
  const badge = fields.pinned ? "📌 置顶" : "💬 普通对话";

  const metaParts = [fields.statusLabel, badge];
  if (fields.modelLabel) metaParts.push(fields.modelLabel);
  if (fields.timeStr) metaParts.push(`更新 ${fields.timeStr}`);

  let bodyLine = metaParts.join(" · ");
  if (fields.cleanError) {
    bodyLine = `${bodyLine}\n⚠️ ${fields.cleanError}`;
  }

  const summaryText = fields.statusLabel ? `${fields.safeTitle} · ${fields.statusLabel}` : fields.safeTitle;

  return {
    schema: "2.0",
    config: {
      update_multi: true,
      width_mode: "fill",
      summary: {
        content: clipChars(summaryText, 60),
      },
    },
    header: {
      template: fields.template,
      title: {
        tag: "plain_text",
        content: fields.safeTitle,
      },
    },
    body: {
      elements: [
        {
          tag: "markdown",
          content: bodyLine,
        },
      ],
    },
  };
}
