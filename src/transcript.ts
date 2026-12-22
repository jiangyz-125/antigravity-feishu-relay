import { createHash } from "node:crypto";
import { open, readFile, stat, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";

export const MAX_DESKTOP_USER_CHARS = 800;
export const MAX_DESKTOP_USER_CHARS_WITH_QUOTES = 1600;
export const MAX_DESKTOP_USER_IMAGES = 4;
export const DESKTOP_USER_TRUNCATION_SUFFIX = "…（完整内容见桌面端）";
export const DEFAULT_MAX_FULL_ROUNDS = 5;
export const DEFAULT_KEEP_RECENT_ROUNDS = 3;

const INITIAL_TAIL_CHUNK_BYTES = 256 * 1024;
const INITIAL_MODEL_CHUNK_BYTES = 64 * 1024;
const BACKGROUND_TASK_TAIL_BYTES = 256 * 1024;
const DEFAULT_MAX_STALE_TASK_MS = 6 * 60 * 60 * 1000;
const TIMER_EXPIRY_GRACE_MS = 2 * 60 * 1000;
const MAX_TAIL_CHUNK_BYTES = 4 * 1024 * 1024;
const MODEL_CACHE_MAX_ENTRIES = 256;
const BG_TASK_CACHE_MAX_ENTRIES = 256;
const STEP_INDEX_RE = /"step_index"\s*:\s*(\d+)/;
const BG_TASK_START_RE = /Tool is running as a background task with task id:\s*([^\s\n"']+)/;
const BG_TASK_FINISHED_RE = /Task id "([^"]+)" finished with result:/g;
const BG_TASK_TERMINATED_RE = /Task(?: id)? "([^"]+)" (?:cancelled|canceled|killed|stopped)\b/gi;
const BG_TASK_KILLED_RE = /(?:Killed|Cancelled|Canceled) task(?: id)? "([^"]+)"/gi;
const BG_TASK_STATUS_DONE_RE =
  /Task:\s*([^\s\n]+)\r?\nStatus:\s*(?:DONE|FAILED|ERROR|CANCELLED|CANCELED|KILLED|STOPPED)\b/gi;
const BG_TASK_SYSTEM_SENDER_RE = /\[Message\][^\n]*\bsender=([^\s\n]+)/g;
const BG_TASK_TIMER_DESC_RE = /Task Description:\s*Timer:\s*([^\n,]+)/i;
const BG_TASK_SAFE_SHORT_ID_RE = /^[A-Za-z0-9._-]+$/;
const BG_TASK_NO_RUNNING_RE = /(?:^|\n)No background tasks are currently running\./;

interface ModelCacheEntry {
  size: number;
  mtimeMs: number;
  model: string | undefined;
}

interface BackgroundTaskCandidate {
  taskId: string;
  createdAtMs?: number;
  timerDurationMs?: number;
}

interface BackgroundTaskCacheEntry {
  size: number;
  mtimeMs: number;
  candidates: BackgroundTaskCandidate[];
}

const latestModelCache = new Map<string, ModelCacheEntry>();
const backgroundTaskCache = new Map<string, BackgroundTaskCacheEntry>();

export function clearTranscriptModelCache(): void {
  latestModelCache.clear();
  backgroundTaskCache.clear();
}

export function clearTranscriptBackgroundTaskCache(): void {
  backgroundTaskCache.clear();
}

const MODEL_EFFORT_LABELS: Record<string, string> = {
  xhigh: "XHigh",
  high: "High",
  medium: "Medium",
  low: "Low",
  max: "Max",
  minimal: "Minimal",
};

const MODEL_TOKEN_SPECIAL: Record<string, string> = {
  gpt: "GPT",
  o1: "o1",
  o3: "o3",
  o4: "o4",
};

export interface PlannerReply {
  text: string;
  stepIndex: number;
  createdAt?: string;
  model?: string;
}

export interface TranscriptEntry {
  kind: "user" | "assistant";
  stepIndex: number;
  text: string;
  hash: string;
  hasImage?: boolean;
  imagePaths?: string[];
  model?: string;
  createdAt?: string;
  fingerprint?: string;
}

export interface ExtractSyncBatchOptions {
  maxFullRounds?: number;
  keepRecentRounds?: number;
}

export interface SyncBatch {
  entries: TranscriptEntry[];
  omittedRounds: number;
  totalRounds: number;
  latestStepIndex: number;
}

interface RawTranscriptEntry {
  step_index?: unknown;
  source?: unknown;
  type?: unknown;
  status?: unknown;
  content?: unknown;
  response?: unknown;
  text?: unknown;
  model?: unknown;
  model_name?: unknown;
  modelName?: unknown;
  created_at?: unknown;
  truncated_fields?: unknown;
}

export function formatModelLabel(rawModel?: string): string | undefined {
  if (!rawModel) return undefined;
  let cleaned = rawModel.trim();
  if (!cleaned) return undefined;

  // Already human-formatted (e.g. "Gemini 4 Neon (High)").
  if (/[\s()]/.test(cleaned)) {
    return cleaned;
  }

  // Strip optional resource prefix like "models/".
  cleaned = cleaned.replace(/^models\//i, "").trim();
  if (!cleaned) return undefined;

  const rawTokens = cleaned.split(/[-_]+/).filter(Boolean);
  if (rawTokens.length === 0) return undefined;

  let effortLabel: string | undefined;
  if (rawTokens.length > 1) {
    const lastLower = rawTokens[rawTokens.length - 1].toLowerCase();
    if (lastLower in MODEL_EFFORT_LABELS) {
      effortLabel = MODEL_EFFORT_LABELS[lastLower];
      rawTokens.pop();
    }
  }

  const formattedTokens: string[] = [];
  for (let i = 0; i < rawTokens.length; i++) {
    const token = rawTokens[i];
    if (/^\d+$/.test(token)) {
      const numericParts = [token];
      while (i + 1 < rawTokens.length && /^\d+$/.test(rawTokens[i + 1])) {
        numericParts.push(rawTokens[++i]);
      }
      formattedTokens.push(numericParts.join("."));
      continue;
    }

    const lower = token.toLowerCase();
    if (lower in MODEL_TOKEN_SPECIAL) {
      formattedTokens.push(MODEL_TOKEN_SPECIAL[lower]);
    } else {
      formattedTokens.push(lower.charAt(0).toUpperCase() + lower.slice(1));
    }
  }

  const base = formattedTokens.join(" ");
  if (!base) return undefined;
  return effortLabel ? `${base} (${effortLabel})` : base;
}

function readModelName(entry: RawTranscriptEntry): string | undefined {
  for (const field of [entry.model, entry.model_name, entry.modelName]) {
    if (typeof field === "string" && field.trim().length > 0) {
      return field.trim();
    }
  }
  return undefined;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function getDefaultTranscriptPath(conversationId: string, dataDir?: string): string {
  const baseDir = dataDir || process.env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), ".gemini", "antigravity");
  return join(baseDir, "brain", conversationId, ".system_generated", "logs", "transcript.jsonl");
}

export function normalizeUserTextForFingerprint(text: string): string {
  return text
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, "")
    .replace(/\r\n/g, "\n")
    .replace(/\s+/gu, " ")
    .trim();
}

export function computeUserTextFingerprint(text: string): string {
  return sha256(normalizeUserTextForFingerprint(text));
}

export function truncateDesktopUserInput(text: string, maxChars = MAX_DESKTOP_USER_CHARS): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  const suffixLen = Array.from(DESKTOP_USER_TRUNCATION_SUFFIX).length;
  const keepLen = Math.max(1, maxChars - suffixLen);
  return `${chars.slice(0, keepLen).join("").trimEnd()}${DESKTOP_USER_TRUNCATION_SUFFIX}`;
}

const BULLET_IMAGE_PATH_RE = /^[ \t]*[-*][ \t]+(\/[^\r\n<>"]+\.(?:png|jpe?g|gif|webp))[ \t]*$/gim;
const INLINE_IMAGE_PATH_RE = /(?:^|[\s"'`(,:;\[])(\/[^\s<>"'`()[\]]+\.(?:png|jpe?g|gif|webp))(?=$|[\s<>"'`()[\],;:])/gim;

function extractUploadedImagePathsFromMetadata(metadataBlocks: string[]): string[] {
  const seen = new Set<string>();
  const results: string[] = [];

  const addCandidate = (rawPath: string) => {
    const cleaned = rawPath.trim().replace(/[.,;:]+$/, "");
    if (!cleaned || !cleaned.startsWith("/") || seen.has(cleaned)) return;
    seen.add(cleaned);
    results.push(cleaned);
  };

  for (const block of metadataBlocks) {
    const inner = block
      .replace(/^<ADDITIONAL_METADATA>/i, "")
      .replace(/<\/ADDITIONAL_METADATA>$/i, "");

    for (const match of inner.matchAll(BULLET_IMAGE_PATH_RE)) {
      if (match[1]) addCandidate(match[1]);
      if (results.length >= MAX_DESKTOP_USER_IMAGES) return results;
    }
    for (const match of inner.matchAll(INLINE_IMAGE_PATH_RE)) {
      if (match[1]) addCandidate(match[1]);
      if (results.length >= MAX_DESKTOP_USER_IMAGES) return results;
    }
  }

  return results;
}

interface ParsedDesktopMention {
  token: string;
  kind: string;
  body: string;
}

const MENTION_SECTION_HEADER_RE =
  /The user has mentioned some items in the form @\[ITEM\]\.[^\n]*\n+/i;
const MENTION_ITEM_HEADER_RE = /^(@\[[^\]]+\]|\/[^\s]+) is a \[([^\]]+)\]:[ \t]*$/gm;
const MENTION_UPLOADED_IMAGES_BOUNDARY_RE = /\n[ \t]*\nThe user has uploaded \d+ image\(s\):[\s\S]*$/i;
const USER_MENTION_TOKEN_RE = /@\[([^\]]+)\]/g;
const QUOTE_FALLBACK_TEXT = "_（引用内容）_";

function parseDesktopMentionsFromMetadata(metadataBlocks: string[]): Map<string, ParsedDesktopMention[]> {
  const mentionsByToken = new Map<string, ParsedDesktopMention[]>();

  for (const block of metadataBlocks) {
    const inner = block
      .replace(/^<ADDITIONAL_METADATA>/i, "")
      .replace(/<\/ADDITIONAL_METADATA>$/i, "")
      .replace(/\r\n/g, "\n");
    const sectionMatch = MENTION_SECTION_HEADER_RE.exec(inner);
    if (!sectionMatch) continue;

    const section = inner.slice(sectionMatch.index + sectionMatch[0].length);
    const headers = [...section.matchAll(MENTION_ITEM_HEADER_RE)];
    for (let i = 0; i < headers.length; i++) {
      const header = headers[i];
      const token = header[1];
      const kind = (header[2] ?? "").trim();
      const bodyStart = (header.index ?? 0) + header[0].length;
      const bodyEnd = i + 1 < headers.length ? (headers[i + 1].index ?? section.length) : section.length;
      // Non-@[...] headers (e.g. /cmd Slash Command) still delimit preceding quotes,
      // but are not expanded in user text.
      if (!token.startsWith("@[")) continue;

      const rawBody = section
        .slice(bodyStart, bodyEnd)
        .replace(/^\n/, "")
        .replace(MENTION_UPLOADED_IMAGES_BOUNDARY_RE, "")
        .trim();

      const queue = mentionsByToken.get(token);
      if (queue) queue.push({ token, kind, body: rawBody });
      else mentionsByToken.set(token, [{ token, kind, body: rawBody }]);
    }
  }

  return mentionsByToken;
}

function compactQuoteText(rawBody: string, maxChars: number): string {
  const lines = rawBody
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map(line => line.trim())
    .filter(line => line.length > 0 && !/^(`{3,}|~{3,})/.test(line));

  const withoutFenceLabels = lines.length > 1 ? lines.filter(line => !/^text$/i.test(line)) : lines;
  const effectiveLines = withoutFenceLabels.length > 0 ? withoutFenceLabels : lines;

  const compacted = effectiveLines
    .map(line => line.replace(/^(?:>+[ \t]*|#{1,6}(?:[ \t]+|$))+/, "").replace(/`{3,}/g, "").trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/gu, " ")
    .trim();

  if (!compacted) return "";
  const chars = Array.from(compacted);
  if (chars.length <= maxChars) return compacted;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join("").trimEnd()}…`;
}

function formatMentionBasename(pathSpec: string): string {
  return posix.basename(pathSpec).replace(/`/g, "'").trim() || "file";
}

function expandDesktopMentions(
  rawUserText: string,
  metadataBlocks: string[],
): { text: string; hasExpandedQuotes: boolean } {
  if (!rawUserText.includes("@[")) {
    return { text: rawUserText, hasExpandedQuotes: false };
  }

  const mentionsByToken = parseDesktopMentionsFromMetadata(metadataBlocks);
  const matches = [...rawUserText.matchAll(USER_MENTION_TOKEN_RE)];
  if (matches.length === 0) {
    return { text: rawUserText, hasExpandedQuotes: false };
  }

  const resolved: Array<{
    start: number;
    end: number;
    rawToken: string;
    inner: string;
    item?: ParsedDesktopMention;
    renderKind: "quote" | "path_quote" | "file" | "literal";
  }> = [];
  let quoteCount = 0;

  for (const match of matches) {
    const rawToken = match[0];
    const inner = (match[1] ?? "").trim();
    const start = match.index ?? 0;
    const end = start + rawToken.length;
    const item = mentionsByToken.get(rawToken)?.shift();

    let renderKind: "quote" | "path_quote" | "file" | "literal" = "literal";
    if (inner === "Quote") {
      renderKind = "quote";
      quoteCount++;
    } else if (item?.kind.toLowerCase() === "text block") {
      renderKind = inner.startsWith("/") ? "path_quote" : "quote";
      quoteCount++;
    } else if (item?.kind.toLowerCase() === "file") {
      renderKind = "file";
    } else if (inner.startsWith("/")) {
      if (/:L\d+(?:-L?\d+)?$/i.test(inner)) {
        renderKind = "path_quote";
        quoteCount++;
      } else {
        renderKind = "file";
      }
    }

    resolved.push({ start, end, rawToken, inner, item, renderKind });
  }

  const quoteMaxChars = quoteCount <= 2 ? 110 : quoteCount <= 5 ? 60 : 40;
  let out = "";
  let cursor = 0;
  let hasExpandedQuotes = false;

  for (const entry of resolved) {
    let prefix = rawUserText.slice(cursor, entry.start);
    cursor = entry.end;

    if (entry.renderKind === "literal") {
      out += prefix + entry.rawToken;
      continue;
    }

    if (entry.renderKind === "file") {
      const target = entry.item?.body && entry.item.body.startsWith("/") ? entry.item.body : entry.inner;
      out += `${prefix}📎 \`${formatMentionBasename(target)}\``;
      continue;
    }

    hasExpandedQuotes = true;
    const compact = entry.item?.body ? compactQuoteText(entry.item.body, quoteMaxChars) : "";
    const blockLine =
      entry.renderKind === "path_quote"
        ? `> 📄 \`${formatMentionBasename(entry.inner)}\`：${compact || QUOTE_FALLBACK_TEXT}`
        : `> ${compact || QUOTE_FALLBACK_TEXT}`;

    prefix = prefix.replace(/[ \t]+$/, "");
    out = out.replace(/[ \t]+$/, "");
    out += prefix;
    out = out.replace(/[ \t]+$/, "");
    out += `\n\n${blockLine}\n\n`;
    while (cursor < rawUserText.length && (rawUserText[cursor] === " " || rawUserText[cursor] === "\t")) {
      cursor++;
    }
  }

  out += rawUserText.slice(cursor);
  const normalized = out.replace(/\n{3,}/g, "\n\n").trim();
  return { text: normalized, hasExpandedQuotes };
}

export function cleanDesktopUserInput(raw: string): {
  text: string;
  fullText: string;
  hasImage: boolean;
  imagePaths: string[];
} {
  const metadataBlocks: string[] = raw.match(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi) ?? [];
  if (metadataBlocks.length === 0) {
    const unclosedMeta = raw.match(/<ADDITIONAL_METADATA>[\s\S]*$/i);
    if (unclosedMeta) metadataBlocks.push(unclosedMeta[0]);
  }
  const imagePaths = extractUploadedImagePathsFromMetadata(metadataBlocks);
  const hasImage =
    imagePaths.length > 0 ||
    metadataBlocks.some(block => /The user has uploaded\b|\.user_uploaded\//i.test(block)) ||
    /\.user_uploaded\//i.test(raw);

  const userRequestMatches = [...raw.matchAll(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/gi)];
  let extracted: string;
  if (userRequestMatches.length > 0) {
    extracted = userRequestMatches
      .map(match => match[1] ?? "")
      .join("\n\n")
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
      .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, "");
  } else {
    extracted = raw
      .replace(
        /The following is a <SYSTEM_MESSAGE> not actually sent by the user\.[^\n]*\n*/gi,
        "",
      )
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?(?:<\/ADDITIONAL_METADATA>|$)/gi, "")
      .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, "")
      .replace(/<\/?USER_REQUEST>/gi, "");
  }

  // Keep fullText based on raw <USER_REQUEST> (pre-quote-expansion) so Feishu loopback
  // fingerprint dedup remains 100% deterministic.
  const fullText = extracted
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, "")
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  const expanded = expandDesktopMentions(fullText, metadataBlocks);
  const maxChars = expanded.hasExpandedQuotes ? MAX_DESKTOP_USER_CHARS_WITH_QUOTES : MAX_DESKTOP_USER_CHARS;
  const text = truncateDesktopUserInput(expanded.text, maxChars);
  return { text, fullText, hasImage, imagePaths };
}

function readReplyText(entry: RawTranscriptEntry): string | undefined {
  for (const field of [entry.content, entry.response, entry.text]) {
    if (typeof field === "string" && field.trim().length > 0) {
      return field.trim();
    }
  }
  return undefined;
}

function readUserText(entry: RawTranscriptEntry): string | undefined {
  for (const field of [entry.content, entry.text]) {
    if (typeof field === "string" && field.trim().length > 0) {
      return field;
    }
  }
  return undefined;
}

function isAllowedUserSource(source: unknown): boolean {
  if (source === undefined || source === null) return true;
  if (typeof source !== "string") return false;
  return source.trim().toUpperCase().startsWith("USER");
}

function hasTruncatedContent(entry: RawTranscriptEntry): boolean {
  if (!Array.isArray(entry.truncated_fields)) return false;
  return entry.truncated_fields.some(
    field => field === "content" || field === "response" || field === "text",
  );
}

type RawCandidate =
  | {
      kind: "user";
      stepIndex: number;
      rawText: string;
      truncated: boolean;
      createdAt?: string;
    }
  | {
      kind: "assistant";
      stepIndex: number;
      rawText: string;
      truncated: boolean;
      model?: string;
      createdAt?: string;
    };

function extractQuickStepIndex(line: string): number | undefined {
  const head = line.length > 256 ? line.slice(0, 256) : line;
  const match = STEP_INDEX_RE.exec(head) ?? (line.length > 256 ? STEP_INDEX_RE.exec(line) : null);
  if (!match) return undefined;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

async function readExact(fh: FileHandle, buffer: Buffer, offset: number, length: number): Promise<number> {
  let total = 0;
  while (total < length) {
    const { bytesRead } = await fh.read(buffer, total, length - total, offset + total);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  return total;
}

async function forEachLineFromTail(
  filePath: string,
  visitor: (line: string) => boolean | void,
  initialChunkBytes = INITIAL_TAIL_CHUNK_BYTES,
  maxBytesToRead?: number,
): Promise<boolean> {
  let fh: FileHandle | undefined;
  try {
    fh = await open(filePath, "r");
    const st = await fh.stat();
    if (st.size <= 0) return true;

    let cursor = st.size;
    let totalRead = 0;
    let chunkSize = initialChunkBytes;
    let carry: Buffer = Buffer.alloc(0);

    while (cursor > 0) {
      const remaining = maxBytesToRead !== undefined ? maxBytesToRead - totalRead : cursor;
      if (remaining <= 0) break;
      const readSize = Math.min(chunkSize, cursor, remaining);
      const readStart = cursor - readSize;
      const buf = Buffer.allocUnsafe(readSize);
      const bytesRead = await readExact(fh, buf, readStart, readSize);
      totalRead += bytesRead;
      const slice = bytesRead === readSize ? buf : buf.subarray(0, bytesRead);
      const window = carry.length > 0 ? Buffer.concat([slice, carry]) : slice;

      let completeBuf: Buffer;
      if (readStart > 0) {
        const firstNewline = window.indexOf(0x0a);
        if (firstNewline === -1) {
          carry = window;
          cursor = readStart;
          chunkSize = Math.min(chunkSize * 2, MAX_TAIL_CHUNK_BYTES);
          continue;
        }
        // Slice at raw 0x0a byte before UTF-8 decoding so multi-byte characters never split across chunks.
        carry = window.subarray(0, firstNewline);
        completeBuf = window.subarray(firstNewline + 1);
      } else {
        carry = Buffer.alloc(0);
        completeBuf = window;
      }

      if (completeBuf.length > 0) {
        const lines = completeBuf.toString("utf8").split(/\r?\n/);
        for (let i = lines.length - 1; i >= 0; i--) {
          const line = lines[i]?.trim();
          if (!line) continue;
          if (visitor(line) === false) {
            return true;
          }
        }
      }

      cursor = readStart;
      chunkSize = Math.min(chunkSize * 2, MAX_TAIL_CHUNK_BYTES);
    }

    return true;
  } catch {
    return false;
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

function getFullTranscriptPath(transcriptPath: string): string | undefined {
  const fullPath = join(dirname(transcriptPath), "transcript_full.jsonl");
  if (resolve(transcriptPath) === resolve(fullPath)) {
    return undefined;
  }
  return fullPath;
}

async function resolveFullEntryTexts(
  transcriptPath: string,
  targets: Map<number, "PLANNER_RESPONSE" | "USER_INPUT">,
): Promise<Map<number, string>> {
  const resolved = new Map<number, string>();
  if (targets.size === 0) return resolved;

  const fullPath = getFullTranscriptPath(transcriptPath);
  if (!fullPath) return resolved;

  const remaining = new Map(targets);
  let minStep = Infinity;
  for (const step of remaining.keys()) {
    if (step < minStep) minStep = step;
  }

  await forEachLineFromTail(fullPath, line => {
    const maybePlanner = line.includes('"PLANNER_RESPONSE"');
    const maybeUser = line.includes('"USER_INPUT"');
    if (!maybePlanner && !maybeUser) {
      const quickStep = extractQuickStepIndex(line);
      if (quickStep !== undefined && quickStep < minStep) {
        return false;
      }
      return;
    }

    let parsed: RawTranscriptEntry;
    try {
      parsed = JSON.parse(line) as RawTranscriptEntry;
    } catch {
      return;
    }

    if (typeof parsed.step_index !== "number" || !Number.isSafeInteger(parsed.step_index)) {
      return;
    }

    const expectedType = remaining.get(parsed.step_index);
    if (expectedType && parsed.type === expectedType) {
      const text = expectedType === "USER_INPUT" ? readUserText(parsed) : readReplyText(parsed);
      if (text) resolved.set(parsed.step_index, text);
      remaining.delete(parsed.step_index);
      if (remaining.size === 0) return false;
      return;
    }

    if (parsed.step_index < minStep) {
      return false;
    }
  });

  return resolved;
}

function materializeCandidates(
  candidates: RawCandidate[],
  fullTextByStep: Map<number, string>,
): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  for (const candidate of candidates) {
    const resolvedText = candidate.truncated ? (fullTextByStep.get(candidate.stepIndex) ?? candidate.rawText) : candidate.rawText;
    if (candidate.kind === "user") {
      const cleaned = cleanDesktopUserInput(resolvedText);
      if (!cleaned.text && !cleaned.hasImage) continue;
      const hashInput = cleaned.text || (cleaned.hasImage ? "[desktop_image]" : "");
      entries.push({
        kind: "user",
        stepIndex: candidate.stepIndex,
        text: cleaned.text,
        hash: sha256(hashInput),
        ...(cleaned.hasImage ? { hasImage: true } : {}),
        ...(cleaned.imagePaths.length > 0 ? { imagePaths: cleaned.imagePaths } : {}),
        ...(candidate.createdAt ? { createdAt: candidate.createdAt } : {}),
        ...(cleaned.fullText ? { fingerprint: computeUserTextFingerprint(cleaned.fullText) } : {}),
      });
    } else {
      const finalText = resolvedText.trim();
      if (!finalText) continue;
      entries.push({
        kind: "assistant",
        stepIndex: candidate.stepIndex,
        text: finalText,
        hash: sha256(finalText),
        ...(candidate.model ? { model: candidate.model } : {}),
        ...(candidate.createdAt ? { createdAt: candidate.createdAt } : {}),
      });
    }
  }
  return entries;
}

function lookupFullEntryTextFromLines(
  fullLines: string[],
  targetType: "PLANNER_RESPONSE" | "USER_INPUT",
  targetLineIndex: number,
  targetStepIndex: number,
): string | undefined {
  const readFn = targetType === "USER_INPUT" ? readUserText : readReplyText;

  if (targetLineIndex >= 0 && targetLineIndex < fullLines.length && fullLines[targetLineIndex]?.trim()) {
    try {
      const parsed = JSON.parse(fullLines[targetLineIndex]) as RawTranscriptEntry;
      if (parsed.type === targetType && (parsed.step_index === targetStepIndex || typeof parsed.step_index !== "number")) {
        const text = readFn(parsed);
        if (text) return text;
      }
    } catch {
      // Fallback to scan below.
    }
  }

  for (let i = fullLines.length - 1; i >= 0; i--) {
    const line = fullLines[i]?.trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line) as RawTranscriptEntry;
      if (parsed.type === targetType && parsed.step_index === targetStepIndex) {
        return readFn(parsed);
      }
    } catch {
      // Ignore malformed line.
    }
  }
  return undefined;
}

async function readFullLines(transcriptPath: string): Promise<string[] | undefined> {
  const fullPath = getFullTranscriptPath(transcriptPath);
  if (!fullPath) return undefined;
  try {
    const raw = await readFile(fullPath, "utf8");
    return raw.split(/\r?\n/);
  } catch {
    return undefined;
  }
}

export async function extractTranscriptEntries(transcriptPath: string): Promise<TranscriptEntry[]> {
  let raw: string;
  try {
    raw = await readFile(transcriptPath, "utf8");
  } catch {
    return [];
  }

  const lines = raw.split(/\r?\n/);
  let fullLinesPromise: Promise<string[] | undefined> | undefined;
  const getFullLines = () => {
    fullLinesPromise ??= readFullLines(transcriptPath);
    return fullLinesPromise;
  };

  const entries: TranscriptEntry[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]?.trim();
    if (!line) continue;
    if (!line.includes('"USER_INPUT"') && !line.includes('"PLANNER_RESPONSE"')) continue;

    let parsed: RawTranscriptEntry;
    try {
      parsed = JSON.parse(line) as RawTranscriptEntry;
    } catch {
      continue;
    }

    const stepIndex =
      typeof parsed.step_index === "number" && Number.isSafeInteger(parsed.step_index)
        ? parsed.step_index
        : i;
    const createdAt = typeof parsed.created_at === "string" ? parsed.created_at : undefined;

    if (parsed.type === "USER_INPUT") {
      if (!isAllowedUserSource(parsed.source)) continue;
      let rawText = readUserText(parsed);
      if (!rawText) continue;
      if (hasTruncatedContent(parsed)) {
        const fullLines = await getFullLines();
        if (fullLines) {
          rawText = lookupFullEntryTextFromLines(fullLines, "USER_INPUT", i, stepIndex) ?? rawText;
        }
      }

      const cleaned = cleanDesktopUserInput(rawText);
      if (!cleaned.text && !cleaned.hasImage) continue;

      const hashInput = cleaned.text || (cleaned.hasImage ? "[desktop_image]" : "");
      entries.push({
        kind: "user",
        stepIndex,
        text: cleaned.text,
        hash: sha256(hashInput),
        ...(cleaned.hasImage ? { hasImage: true } : {}),
        ...(cleaned.imagePaths.length > 0 ? { imagePaths: cleaned.imagePaths } : {}),
        ...(createdAt ? { createdAt } : {}),
        ...(cleaned.fullText ? { fingerprint: computeUserTextFingerprint(cleaned.fullText) } : {}),
      });
      continue;
    }

    if (parsed.type === "PLANNER_RESPONSE") {
      const text = readReplyText(parsed);
      if (!text) continue;
      let finalText = text;
      if (hasTruncatedContent(parsed)) {
        const fullLines = await getFullLines();
        if (fullLines) {
          finalText = lookupFullEntryTextFromLines(fullLines, "PLANNER_RESPONSE", i, stepIndex) ?? text;
        }
      }
      const model = readModelName(parsed);
      entries.push({
        kind: "assistant",
        stepIndex,
        text: finalText,
        hash: sha256(finalText),
        ...(model ? { model } : {}),
        ...(createdAt ? { createdAt } : {}),
      });
    }
  }

  entries.sort((a, b) => a.stepIndex - b.stepIndex);
  return entries;
}

async function extractSyncBatchFallback(
  transcriptPath: string,
  afterStepIndex: number,
  maxFullRounds: number,
  keepRecentRounds: number,
): Promise<SyncBatch> {
  const allEntries = await extractTranscriptEntries(transcriptPath);
  const missed = allEntries.filter(entry => entry.stepIndex > afterStepIndex);

  if (missed.length === 0) {
    return {
      entries: [],
      omittedRounds: 0,
      totalRounds: 0,
      latestStepIndex: afterStepIndex,
    };
  }

  const rounds: TranscriptEntry[][] = [];
  for (const entry of missed) {
    if (entry.kind === "user") {
      rounds.push([entry]);
    } else if (rounds.length === 0) {
      rounds.push([entry]);
    } else {
      rounds[rounds.length - 1].push(entry);
    }
  }

  const totalRounds = rounds.length;
  const latestStepIndex = missed[missed.length - 1].stepIndex;

  if (totalRounds <= maxFullRounds) {
    return {
      entries: missed,
      omittedRounds: 0,
      totalRounds,
      latestStepIndex,
    };
  }

  const keptRounds = Math.max(1, Math.min(keepRecentRounds, totalRounds));
  const keptEntries = rounds.slice(-keptRounds).flat();
  return {
    entries: keptEntries,
    omittedRounds: totalRounds - keptRounds,
    totalRounds,
    latestStepIndex,
  };
}

export async function extractSyncBatch(
  transcriptPath: string,
  afterStepIndex: number,
  opts: ExtractSyncBatchOptions = {},
): Promise<SyncBatch> {
  const maxFullRounds = opts.maxFullRounds ?? DEFAULT_MAX_FULL_ROUNDS;
  const keepRecentRounds = opts.keepRecentRounds ?? DEFAULT_KEEP_RECENT_ROUNDS;

  const collectedReversed: RawCandidate[] = [];
  let sawMissingStepIndex = false;
  let extraOlderUserCount = 0;
  let earliestOlderKind: "user" | "assistant" | undefined;
  let collectedUserCount = 0;
  const countOnlyThreshold = Math.max(maxFullRounds + 1, keepRecentRounds);

  const ok = await forEachLineFromTail(transcriptPath, line => {
    const maybeUser = line.includes('"USER_INPUT"');
    const maybePlanner = line.includes('"PLANNER_RESPONSE"');

    if (!maybeUser && !maybePlanner) {
      if (afterStepIndex >= 0) {
        const quickStep = extractQuickStepIndex(line);
        if (quickStep !== undefined && quickStep <= afterStepIndex) {
          return false;
        }
      }
      return;
    }

    // For initial backfill (afterStepIndex < 0), once we have collected enough user turns from the tail
    // to exceed maxFullRounds and satisfy keepRecentRounds, only count older rounds without retaining
    // historical payloads or resolving their truncated_fields.
    if (afterStepIndex < 0 && collectedUserCount >= countOnlyThreshold) {
      if (maybeUser) {
        let parsed: RawTranscriptEntry;
        try {
          parsed = JSON.parse(line) as RawTranscriptEntry;
        } catch {
          return;
        }
        if (parsed.type === "USER_INPUT" && isAllowedUserSource(parsed.source)) {
          const rawText = readUserText(parsed);
          if (rawText) {
            const cleaned = hasTruncatedContent(parsed) ? undefined : cleanDesktopUserInput(rawText);
            if (!cleaned || cleaned.text || cleaned.hasImage) {
              extraOlderUserCount++;
              earliestOlderKind = "user";
            }
          }
        }
      } else if (maybePlanner && earliestOlderKind !== "assistant") {
        let parsed: RawTranscriptEntry;
        try {
          parsed = JSON.parse(line) as RawTranscriptEntry;
        } catch {
          return;
        }
        if (parsed.type === "PLANNER_RESPONSE" && readReplyText(parsed)) {
          earliestOlderKind = "assistant";
        }
      }
      return;
    }

    let parsed: RawTranscriptEntry;
    try {
      parsed = JSON.parse(line) as RawTranscriptEntry;
    } catch {
      return;
    }

    if (parsed.type !== "USER_INPUT" && parsed.type !== "PLANNER_RESPONSE") {
      if (afterStepIndex >= 0 && typeof parsed.step_index === "number" && parsed.step_index <= afterStepIndex) {
        return false;
      }
      return;
    }

    if (typeof parsed.step_index !== "number" || !Number.isSafeInteger(parsed.step_index)) {
      sawMissingStepIndex = true;
      return false;
    }

    const stepIndex = parsed.step_index;
    if (afterStepIndex >= 0 && stepIndex <= afterStepIndex) {
      return false;
    }

    const createdAt = typeof parsed.created_at === "string" ? parsed.created_at : undefined;
    const truncated = hasTruncatedContent(parsed);

    if (parsed.type === "USER_INPUT") {
      if (!isAllowedUserSource(parsed.source)) return;
      const rawText = readUserText(parsed);
      if (!rawText) return;
      if (!truncated) {
        const cleaned = cleanDesktopUserInput(rawText);
        if (!cleaned.text && !cleaned.hasImage) return;
      }
      collectedReversed.push({ kind: "user", stepIndex, rawText, truncated, createdAt });
      collectedUserCount++;
      return;
    }

    const rawText = readReplyText(parsed);
    if (!rawText) return;
    const model = readModelName(parsed);
    collectedReversed.push({ kind: "assistant", stepIndex, rawText, truncated, model, createdAt });
  });

  if (!ok) {
    return {
      entries: [],
      omittedRounds: 0,
      totalRounds: 0,
      latestStepIndex: afterStepIndex,
    };
  }

  if (sawMissingStepIndex) {
    return extractSyncBatchFallback(transcriptPath, afterStepIndex, maxFullRounds, keepRecentRounds);
  }

  if (collectedReversed.length === 0) {
    return {
      entries: [],
      omittedRounds: 0,
      totalRounds: 0,
      latestStepIndex: afterStepIndex,
    };
  }

  const collected = collectedReversed.reverse();
  collected.sort((a, b) => a.stepIndex - b.stepIndex);

  const rounds: RawCandidate[][] = [];
  for (const candidate of collected) {
    if (candidate.kind === "user") {
      rounds.push([candidate]);
    } else if (rounds.length === 0) {
      rounds.push([candidate]);
    } else {
      rounds[rounds.length - 1].push(candidate);
    }
  }

  const olderRounds = extraOlderUserCount + (earliestOlderKind === "assistant" ? 1 : 0);
  const totalRounds = olderRounds + rounds.length;
  const latestStepIndex = collected[collected.length - 1].stepIndex;

  let keptCandidates: RawCandidate[];
  let omittedRounds: number;
  if (totalRounds <= maxFullRounds) {
    keptCandidates = collected;
    omittedRounds = 0;
  } else {
    const keptRounds = Math.max(1, Math.min(keepRecentRounds, totalRounds));
    keptCandidates = rounds.slice(-keptRounds).flat();
    omittedRounds = totalRounds - keptRounds;
  }

  // Only resolve truncated_fields from transcript_full.jsonl for actually-emitted entries.
  const truncatedTargets = new Map<number, "PLANNER_RESPONSE" | "USER_INPUT">();
  for (const candidate of keptCandidates) {
    if (candidate.truncated) {
      truncatedTargets.set(candidate.stepIndex, candidate.kind === "user" ? "USER_INPUT" : "PLANNER_RESPONSE");
    }
  }
  const fullTextByStep = await resolveFullEntryTexts(transcriptPath, truncatedTargets);
  const entries = materializeCandidates(keptCandidates, fullTextByStep);

  return {
    entries,
    omittedRounds,
    totalRounds,
    latestStepIndex,
  };
}

function getCachedLatestModel(transcriptPath: string, size: number, mtimeMs: number): { hit: boolean; model?: string } {
  const cached = latestModelCache.get(transcriptPath);
  if (!cached || cached.size !== size || cached.mtimeMs !== mtimeMs) {
    return { hit: false };
  }
  // Refresh LRU order.
  latestModelCache.delete(transcriptPath);
  latestModelCache.set(transcriptPath, cached);
  return { hit: true, model: cached.model };
}

function setCachedLatestModel(transcriptPath: string, size: number, mtimeMs: number, model: string | undefined): void {
  latestModelCache.delete(transcriptPath);
  latestModelCache.set(transcriptPath, { size, mtimeMs, model });
  if (latestModelCache.size > MODEL_CACHE_MAX_ENTRIES) {
    const oldestKey = latestModelCache.keys().next().value;
    if (oldestKey !== undefined) {
      latestModelCache.delete(oldestKey);
    }
  }
}

export async function extractLatestModelName(transcriptPath: string): Promise<string | undefined> {
  let fileStat;
  try {
    fileStat = await stat(transcriptPath);
  } catch {
    return undefined;
  }

  const cached = getCachedLatestModel(transcriptPath, fileStat.size, fileStat.mtimeMs);
  if (cached.hit) {
    return cached.model;
  }

  let foundModel: string | undefined;
  const ok = await forEachLineFromTail(
    transcriptPath,
    line => {
      if (!line.includes('"PLANNER_RESPONSE"')) return;
      let parsed: RawTranscriptEntry;
      try {
        parsed = JSON.parse(line) as RawTranscriptEntry;
      } catch {
        return;
      }
      if (parsed.type !== "PLANNER_RESPONSE") return;
      const model = readModelName(parsed);
      if (model) {
        foundModel = model;
        return false;
      }
    },
    INITIAL_MODEL_CHUNK_BYTES,
  );

  if (!ok) return undefined;
  setCachedLatestModel(transcriptPath, fileStat.size, fileStat.mtimeMs, foundModel);
  return foundModel;
}

export async function extractLatestPlannerReply(transcriptPath: string): Promise<PlannerReply | undefined> {
  let matched:
    | {
        text: string;
        stepIndex: number;
        truncated: boolean;
        model?: string;
        createdAt?: string;
      }
    | undefined;
  let missingStepIndex = false;

  const ok = await forEachLineFromTail(transcriptPath, line => {
    if (!line.includes('"PLANNER_RESPONSE"')) return;
    let parsed: RawTranscriptEntry;
    try {
      parsed = JSON.parse(line) as RawTranscriptEntry;
    } catch {
      return;
    }
    if (parsed.type !== "PLANNER_RESPONSE") return;
    const text = readReplyText(parsed);
    if (!text) return;

    if (typeof parsed.step_index !== "number" || !Number.isSafeInteger(parsed.step_index)) {
      missingStepIndex = true;
      return false;
    }

    matched = {
      text,
      stepIndex: parsed.step_index,
      truncated: hasTruncatedContent(parsed),
      model: readModelName(parsed),
      createdAt: typeof parsed.created_at === "string" ? parsed.created_at : undefined,
    };
    return false;
  });

  if (!ok) return undefined;

  if (missingStepIndex) {
    // Legacy fallback when transcript lines lack step_index.
    const entries = await extractTranscriptEntries(transcriptPath);
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (entry.kind === "assistant") {
        return {
          text: entry.text,
          stepIndex: entry.stepIndex,
          ...(entry.model ? { model: entry.model } : {}),
          createdAt: entry.createdAt,
        };
      }
    }
    return undefined;
  }

  if (!matched) return undefined;

  let finalText = matched.text;
  if (matched.truncated) {
    const resolved = await resolveFullEntryTexts(
      transcriptPath,
      new Map([[matched.stepIndex, "PLANNER_RESPONSE"]]),
    );
    finalText = resolved.get(matched.stepIndex) ?? matched.text;
  }

  return {
    text: finalText,
    stepIndex: matched.stepIndex,
    ...(matched.model ? { model: matched.model } : {}),
    createdAt: matched.createdAt,
  };
}

export interface CountActiveBackgroundTasksOptions {
  minCreatedAtMs?: number;
  maxStaleMs?: number;
  nowMs?: number;
}

function parseTimerDurationMs(spec: string): number | undefined {
  let totalMs = 0;
  let matched = false;
  for (const m of spec.matchAll(/(\d+)\s*(h|m|s)\b/gi)) {
    const value = Number(m[1]);
    const unit = m[2].toLowerCase();
    if (!Number.isFinite(value) || value < 0) continue;
    matched = true;
    if (unit === "h") totalMs += value * 3600_000;
    else if (unit === "m") totalMs += value * 60_000;
    else if (unit === "s") totalMs += value * 1000;
  }
  return matched && totalMs > 0 ? totalMs : undefined;
}

function getTaskLogPath(transcriptPath: string, taskId: string): string | undefined {
  const slashIdx = taskId.lastIndexOf("/");
  const shortId = slashIdx >= 0 ? taskId.slice(slashIdx + 1) : taskId;
  if (!shortId || shortId === "." || shortId === ".." || !BG_TASK_SAFE_SHORT_ID_RE.test(shortId)) {
    return undefined;
  }
  return join(dirname(dirname(transcriptPath)), "tasks", `${shortId}.log`);
}

function getCachedBackgroundTaskCandidates(
  transcriptPath: string,
  size: number,
  mtimeMs: number,
): BackgroundTaskCandidate[] | undefined {
  const cached = backgroundTaskCache.get(transcriptPath);
  if (!cached || cached.size !== size || cached.mtimeMs !== mtimeMs) {
    return undefined;
  }
  backgroundTaskCache.delete(transcriptPath);
  backgroundTaskCache.set(transcriptPath, cached);
  return cached.candidates;
}

function setCachedBackgroundTaskCandidates(
  transcriptPath: string,
  size: number,
  mtimeMs: number,
  candidates: BackgroundTaskCandidate[],
): void {
  backgroundTaskCache.delete(transcriptPath);
  backgroundTaskCache.set(transcriptPath, { size, mtimeMs, candidates });
  if (backgroundTaskCache.size > BG_TASK_CACHE_MAX_ENTRIES) {
    const oldestKey = backgroundTaskCache.keys().next().value;
    if (oldestKey !== undefined) {
      backgroundTaskCache.delete(oldestKey);
    }
  }
}

export async function countActiveBackgroundTasks(
  transcriptPath: string,
  options: CountActiveBackgroundTasksOptions = {},
): Promise<number> {
  let fileStat;
  try {
    fileStat = await stat(transcriptPath);
  } catch {
    return 0;
  }

  let candidates = getCachedBackgroundTaskCandidates(transcriptPath, fileStat.size, fileStat.mtimeMs);
  if (candidates === undefined) {
    const closedTaskIds = new Set<string>();
    const firedSenderTaskIds = new Set<string>();
    const seenTaskIds = new Set<string>();
    const collected: BackgroundTaskCandidate[] = [];

    const ok = await forEachLineFromTail(
      transcriptPath,
      line => {
        const isGeneric = line.includes('"GENERIC"');
        const isSystem = line.includes('"SYSTEM_MESSAGE"');
        if (!isGeneric && !isSystem) return;
        if (
          !line.includes("background task") &&
          !line.includes("Task id") &&
          !line.includes("Task ") &&
          !line.includes("Task:") &&
          !line.includes("task ") &&
          !line.includes("/task-")
        ) {
          return;
        }

        let parsed: RawTranscriptEntry;
        try {
          parsed = JSON.parse(line) as RawTranscriptEntry;
        } catch {
          return;
        }

        if (parsed.type !== "GENERIC" && parsed.type !== "SYSTEM_MESSAGE") return;
        const content = typeof parsed.content === "string" ? parsed.content : undefined;
        if (!content) return;

        // Global barriers: everything before a restart notice or an empty task list is dead.
        if (
          parsed.type === "SYSTEM_MESSAGE" &&
          (content.includes("All your subagents and background tasks have been stopped") ||
            content.includes("All your background tasks have been stopped"))
        ) {
          return false;
        }
        if (parsed.type === "GENERIC" && parsed.status !== "RUNNING" && BG_TASK_NO_RUNNING_RE.test(content)) {
          return false;
        }

        // Collect task completions / kills / cancellations observed newer than any start.
        for (const match of content.matchAll(BG_TASK_FINISHED_RE)) {
          if (match[1]) closedTaskIds.add(match[1]);
        }
        for (const match of content.matchAll(BG_TASK_TERMINATED_RE)) {
          if (match[1]) closedTaskIds.add(match[1]);
        }
        for (const match of content.matchAll(BG_TASK_KILLED_RE)) {
          if (match[1]) closedTaskIds.add(match[1]);
        }
        for (const match of content.matchAll(BG_TASK_STATUS_DONE_RE)) {
          if (match[1]) closedTaskIds.add(match[1]);
        }

        if (parsed.type === "SYSTEM_MESSAGE" && !/is still running/i.test(content)) {
          for (const match of content.matchAll(BG_TASK_SYSTEM_SENDER_RE)) {
            if (match[1]) firedSenderTaskIds.add(match[1]);
          }
        }

        if (parsed.type === "GENERIC" && parsed.status === "RUNNING") {
          const startMatch = BG_TASK_START_RE.exec(content);
          if (!startMatch?.[1]) return;
          const taskId = startMatch[1];
          if (closedTaskIds.has(taskId) || seenTaskIds.has(taskId)) return;

          const timerMatch = BG_TASK_TIMER_DESC_RE.exec(content);
          if (timerMatch && firedSenderTaskIds.has(taskId)) {
            return;
          }

          const createdAtMs =
            typeof parsed.created_at === "string" ? Date.parse(parsed.created_at) : Number.NaN;
          seenTaskIds.add(taskId);
          collected.push({
            taskId,
            ...(Number.isFinite(createdAtMs) ? { createdAtMs } : {}),
            ...(timerMatch?.[1] ? { timerDurationMs: parseTimerDurationMs(timerMatch[1]) } : {}),
          });
        }
      },
      BACKGROUND_TASK_TAIL_BYTES,
      BACKGROUND_TASK_TAIL_BYTES,
    );

    if (!ok) return 0;
    candidates = collected;
    setCachedBackgroundTaskCandidates(transcriptPath, fileStat.size, fileStat.mtimeMs, candidates);
  }

  if (candidates.length === 0) return 0;

  const minCreatedAtMs =
    options.minCreatedAtMs !== undefined && Number.isFinite(options.minCreatedAtMs)
      ? options.minCreatedAtMs
      : undefined;
  const maxStaleMs =
    options.maxStaleMs !== undefined && Number.isFinite(options.maxStaleMs) && options.maxStaleMs > 0
      ? options.maxStaleMs
      : DEFAULT_MAX_STALE_TASK_MS;
  const nowMs = options.nowMs !== undefined && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();

  let activeCount = 0;
  for (const candidate of candidates) {
    if (
      minCreatedAtMs !== undefined &&
      candidate.createdAtMs !== undefined &&
      candidate.createdAtMs < minCreatedAtMs
    ) {
      continue;
    }

    // One-shot timers past their scheduled duration + grace were either fired or silently cancelled.
    if (
      candidate.timerDurationMs !== undefined &&
      candidate.createdAtMs !== undefined &&
      nowMs - candidate.createdAtMs > candidate.timerDurationMs + TIMER_EXPIRY_GRACE_MS
    ) {
      continue;
    }

    const isOld = candidate.createdAtMs !== undefined && nowMs - candidate.createdAtMs > maxStaleMs;
    if (isOld || candidate.createdAtMs === undefined) {
      const logPath = getTaskLogPath(transcriptPath, candidate.taskId);
      let logMtimeMs: number | undefined;
      if (logPath) {
        try {
          const logStat = await stat(logPath);
          logMtimeMs = logStat.mtimeMs;
        } catch {
          logMtimeMs = undefined;
        }
      }
      if (isOld) {
        if (logMtimeMs === undefined || nowMs - logMtimeMs > maxStaleMs) {
          continue;
        }
      } else if (logMtimeMs !== undefined && nowMs - logMtimeMs > maxStaleMs) {
        continue;
      }
    }

    activeCount++;
  }

  return activeCount;
}

export function makeExcerpt(text: string, maxChars = 250): string {
  const cleaned = text
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, "")
    .replace(/\r\n/g, "\n")
    .replace(/!\[([^\]]*)\]\([^)\r\n]+\)/g, (_m, alt: string) => (alt.trim() ? `[图片: ${alt.trim()}]` : "[图片]"))
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const chars = Array.from(cleaned);
  if (chars.length <= maxChars) return cleaned;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join("").trimEnd()}…`;
}
