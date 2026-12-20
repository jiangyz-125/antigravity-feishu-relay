import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { RelayConfig, RelayDomain } from "./types.js";

export const APP_ID_PATTERN = /^cli_[A-Za-z0-9]+$/;
export const OPEN_ID_PATTERN = /^ou_[A-Za-z0-9]+$/;
export const CHAT_ID_PATTERN = /^oc_[A-Za-z0-9]+$/;

const CANONICAL_KEYS = [
  "FEISHU_APP_ID",
  "FEISHU_APP_SECRET",
  "FEISHU_BOT_OPEN_ID",
  "FEISHU_DOMAIN",
  "ALLOWED_OPEN_IDS",
  "RELAY_CHAT_ID",
  "DEFAULT_MODEL",
] as const;

export function getDefaultConfigDir(): string {
  return process.env.AGY_LARK_RELAY_CONFIG_DIR || join(homedir(), ".config", "agy-lark-relay");
}

export function normalizeDomain(value?: string): RelayDomain {
  return value?.trim().toLowerCase() === "lark" ? "lark" : "feishu";
}

export function parseEnvContent(raw: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const cleaned = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eqIdx = cleaned.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = cleaned.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = cleaned.slice(eqIdx + 1).trim();
    if (
      (value.startsWith("\"") && value.endsWith("\"") && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

export function serializeEnvContent(values: Record<string, string>): string {
  const lines: string[] = [];
  const emitted = new Set<string>();
  const formatValue = (v: string): string => {
    if (/[\s#"'\\]/.test(v)) {
      return `"${v.replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"`;
    }
    return v;
  };
  for (const key of CANONICAL_KEYS) {
    if (key in values) {
      lines.push(`${key}=${formatValue(values[key] ?? "")}`);
      emitted.add(key);
    }
  }
  for (const [key, value] of Object.entries(values)) {
    if (emitted.has(key)) continue;
    lines.push(`${key}=${formatValue(value ?? "")}`);
  }
  return `${lines.join("\n")}\n`;
}

export function parseOpenIdList(raw?: string): string[] {
  if (!raw) return [];
  return [...new Set(
    raw
      .split(",")
      .map(item => item.trim())
      .filter(item => OPEN_ID_PATTERN.test(item)),
  )];
}

export function loadConfigSync(configDir = getDefaultConfigDir()): RelayConfig {
  const envPath = join(configDir, ".env");
  let parsed: Record<string, string> = {};
  try {
    parsed = parseEnvContent(readFileSync(envPath, "utf8"));
  } catch {
    // Missing .env is allowed until install/configuration completes.
  }

  const appId = (parsed.FEISHU_APP_ID ?? process.env.FEISHU_APP_ID ?? "").trim();
  const appSecret = (parsed.FEISHU_APP_SECRET ?? process.env.FEISHU_APP_SECRET ?? "").trim();
  const botOpenIdRaw = (parsed.FEISHU_BOT_OPEN_ID ?? process.env.FEISHU_BOT_OPEN_ID ?? "").trim();
  const botOpenId = OPEN_ID_PATTERN.test(botOpenIdRaw) ? botOpenIdRaw : undefined;
  const domain = normalizeDomain(parsed.FEISHU_DOMAIN ?? process.env.FEISHU_DOMAIN);
  const allowedOpenIds = parseOpenIdList(parsed.ALLOWED_OPEN_IDS ?? process.env.ALLOWED_OPEN_IDS);
  const relayChatIdRaw = (parsed.RELAY_CHAT_ID ?? process.env.RELAY_CHAT_ID ?? "").trim();
  const relayChatId = CHAT_ID_PATTERN.test(relayChatIdRaw) ? relayChatIdRaw : undefined;
  const defaultModelRaw = (parsed.DEFAULT_MODEL ?? process.env.DEFAULT_MODEL ?? "").trim();
  const defaultModel = defaultModelRaw || undefined;

  return {
    appId,
    appSecret,
    botOpenId,
    domain,
    allowedOpenIds,
    relayChatId,
    defaultModel,
    configDir,
    envPath,
    statePath: join(configDir, "state.json"),
    runtimePath: join(configDir, "runtime.json"),
    mediaDir: join(configDir, "media"),
  };
}

export async function saveEnvValues(
  envPath: string,
  updates: Record<string, string | undefined>,
): Promise<void> {
  const dir = dirname(envPath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);

  let existing: Record<string, string> = {};
  try {
    existing = parseEnvContent(await readFile(envPath, "utf8"));
  } catch {
    // Start fresh if file does not exist yet.
  }

  for (const [key, value] of Object.entries(updates)) {
    if (value === undefined) continue;
    existing[key] = value;
  }

  const tempPath = join(dir, `.env.${randomUUID()}.tmp`);
  const content = serializeEnvContent(existing);
  try {
    await writeFile(tempPath, content, { flag: "wx", mode: 0o600 });
    await chmod(tempPath, 0o600);
    await rename(tempPath, envPath);
    await chmod(envPath, 0o600);
  } finally {
    await rm(tempPath, { force: true }).catch(() => undefined);
  }
}

export function validateConfigCredentials(config: Pick<RelayConfig, "appId" | "appSecret">): string | undefined {
  if (!APP_ID_PATTERN.test(config.appId)) {
    return "Invalid or missing FEISHU_APP_ID (expected format: cli_...)";
  }
  if (!config.appSecret.trim()) {
    return "Missing FEISHU_APP_SECRET";
  }
  return undefined;
}
