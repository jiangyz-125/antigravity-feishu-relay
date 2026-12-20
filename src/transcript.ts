import { createHash } from "node:crypto";
import { open, readFile, stat, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const MAX_DESKTOP_USER_CHARS = 800;
export const MAX_DESKTOP_USER_IMAGES = 4;
export const DESKTOP_USER_TRUNCATION_SUFFIX = "…（完整内容见桌面端）";
export const DEFAULT_MAX_FULL_ROUNDS = 5;
export const DEFAULT_KEEP_RECENT_ROUNDS = 3;

const INITIAL_TAIL_CHUNK_BYTES = 256 * 1024;
const INITIAL_MODEL_CHUNK_BYTES = 64 * 1024;
const MAX_TAIL_CHUNK_BYTES = 4 * 1024 * 1024;
const MODEL_CACHE_MAX_ENTRIES = 256;
const STEP_INDEX_RE = /"step_index"\s*:\s*(\d+)/;

interface ModelCacheEntry {
  size: number;
  mtimeMs: number;
  model: string | undefined;
}

const latestModelCache = new Map<string, ModelCacheEntry>();

export function clearTranscriptModelCache(): void {
  latestModelCache.clear();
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

export function cleanDesktopUserInput(raw: string): {
  text: string;
  fullText: string;
  hasImage: boolean;
  imagePaths: string[];
} {
  const metadataBlocks = raw.match(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi) ?? [];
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
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
      .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, "")
      .replace(/<\/?USER_REQUEST>/gi, "");
  }

  const fullText = extracted
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, "")
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  const text = truncateDesktopUserInput(fullText, MAX_DESKTOP_USER_CHARS);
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
): Promise<boolean> {
  let fh: FileHandle | undefined;
  try {
    fh = await open(filePath, "r");
    const st = await fh.stat();
    if (st.size <= 0) return true;

    let cursor = st.size;
    let chunkSize = initialChunkBytes;
    let carry: Buffer = Buffer.alloc(0);

    while (cursor > 0) {
      const readSize = Math.min(chunkSize, cursor);
      const readStart = cursor - readSize;
      const buf = Buffer.allocUnsafe(readSize);
      const bytesRead = await readExact(fh, buf, readStart, readSize);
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
