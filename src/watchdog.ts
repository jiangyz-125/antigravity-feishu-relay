import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants as fsConstants, existsSync, readFileSync } from "node:fs";
import { appendFile, chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { getDefaultConfigDir } from "./config.js";

const execFileAsync = promisify(execFile);

export const WATCHDOG_LABEL = "com.agy-lark-relay.watchdog";
export const WATCHDOG_INTERVAL_SECONDS = 30;
export const WATCHDOG_COOLDOWN_MS = 90_000;
export const WATCHDOG_WINDOW_MS = 10 * 60_000;
export const WATCHDOG_MAX_LAUNCHES_IN_WINDOW = 3;
export const WATCHDOG_RECOVERY_NOTIFY_MAX_AGE_MS = 15 * 60_000;
export const WATCHDOG_LOG_MAX_BYTES = 512 * 1024;
export const DEFAULT_ANTIGRAVITY_APP_PATH = "/Applications/Antigravity.app";
export const WATCHDOG_PATH_ENV = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin";

export interface PendingRecoveryNotify {
  triggeredAt: string;
  reason: "app_not_running";
}

export interface WatchdogState {
  launchTimestamps: number[];
  lastLaunchAt?: string;
  lastAction?: string;
  pendingRecoveryNotify?: PendingRecoveryNotify;
}

export type WatchdogTickAction =
  | "skipped_inactive"
  | "ok_running"
  | "skipped_missing_app"
  | "skipped_cooldown"
  | "skipped_circuit_breaker"
  | "launched";

export interface WatchdogTickResult {
  action: WatchdogTickAction;
  triggeredAt?: string;
  launchesInWindow?: number;
  nextAllowedInMs?: number;
  appPath?: string;
}

export interface WatchdogTickOptions {
  configDir?: string;
  appPath?: string;
  logPath?: string;
  nowMs?: number;
  isAppRunning?: () => Promise<boolean> | boolean;
  appExists?: (appPath: string) => boolean;
  launchApp?: (appPath: string) => Promise<void> | void;
}

export interface WatchdogPlistOptions {
  nodePath: string;
  cliPath: string;
  configDir: string;
  logPath: string;
}

export type WatchdogCommandRunner = (
  command: string,
  args: string[],
) => Promise<{ stdout: string; stderr: string }>;

export interface InstallWatchdogOptions {
  cliPath: string;
  configDir?: string;
  nodePath?: string;
  homeDir?: string;
  plistPath?: string;
  logPath?: string;
  uid?: number;
  platform?: NodeJS.Platform;
  isExecutable?: (filePath: string) => boolean;
  runCommand?: WatchdogCommandRunner;
}

export interface InstallWatchdogResult {
  supported: boolean;
  installed: boolean;
  loaded: boolean;
  label: string;
  intervalSeconds: number;
  plistPath: string;
  logPath: string;
  nodePath?: string;
  cliPath?: string;
}

export interface UninstallWatchdogOptions {
  homeDir?: string;
  plistPath?: string;
  uid?: number;
  platform?: NodeJS.Platform;
  runCommand?: WatchdogCommandRunner;
}

export interface UninstallWatchdogResult {
  supported: boolean;
  uninstalled: boolean;
  removedPlist: boolean;
  label: string;
  plistPath: string;
}

export interface GetWatchdogStatusOptions {
  configDir?: string;
  homeDir?: string;
  plistPath?: string;
  logPath?: string;
  uid?: number;
  platform?: NodeJS.Platform;
  nowMs?: number;
  runCommand?: WatchdogCommandRunner;
}

export interface WatchdogStatus {
  supported: boolean;
  installed: boolean;
  loaded: boolean;
  label: string;
  intervalSeconds: number;
  plistPath: string;
  logPath: string;
  launchesInWindow: number;
  hasPendingRecoveryNotify: boolean;
  lastLaunchAt?: string;
  lastAction?: string;
}

export function getWatchdogStatePath(configDir = getDefaultConfigDir()): string {
  return join(configDir, "watchdog.json");
}

export function getWatchdogLogPath(configDir = getDefaultConfigDir()): string {
  return join(configDir, "watchdog.log");
}

export function getDefaultWatchdogPlistPath(homeDir = homedir()): string {
  return join(homeDir, "Library", "LaunchAgents", `${WATCHDOG_LABEL}.plist`);
}

function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveStableNodePath(
  isExecutable: (filePath: string) => boolean = isExecutableFile,
  fallback = process.execPath,
): string {
  const candidates = ["/opt/homebrew/bin/node", "/usr/local/bin/node"];
  for (const candidate of candidates) {
    if (isExecutable(candidate)) {
      return candidate;
    }
  }
  return fallback;
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function buildWatchdogPlist(options: WatchdogPlistOptions): string {
  const { nodePath, cliPath, configDir, logPath } = options;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(WATCHDOG_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(nodePath)}</string>
    <string>${xmlEscape(cliPath)}</string>
    <string>watchdog</string>
    <string>tick</string>
  </array>
  <key>StartInterval</key>
  <integer>${WATCHDOG_INTERVAL_SECONDS}</integer>
  <key>RunAtLoad</key>
  <false/>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xmlEscape(WATCHDOG_PATH_ENV)}</string>
    <key>AGY_LARK_RELAY_CONFIG_DIR</key>
    <string>${xmlEscape(configDir)}</string>
  </dict>
  <key>StandardOutPath</key>
  <string>${xmlEscape(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(logPath)}</string>
</dict>
</plist>
`;
}

function isRelayActiveSync(configDir: string): boolean {
  const statePath = join(configDir, "state.json");
  try {
    const parsed = JSON.parse(readFileSync(statePath, "utf8")) as { active?: unknown };
    return parsed?.active === true;
  } catch {
    return false;
  }
}

export function loadWatchdogStateSync(statePath: string): WatchdogState {
  try {
    const parsed = JSON.parse(readFileSync(statePath, "utf8")) as Partial<WatchdogState>;
    if (!parsed || typeof parsed !== "object") {
      return { launchTimestamps: [] };
    }
    const launchTimestamps = Array.isArray(parsed.launchTimestamps)
      ? parsed.launchTimestamps.filter((ts): ts is number => typeof ts === "number" && Number.isFinite(ts))
      : [];
    const rawNotify = parsed.pendingRecoveryNotify;
    const pendingRecoveryNotify: PendingRecoveryNotify | undefined =
      rawNotify &&
      typeof rawNotify === "object" &&
      typeof rawNotify.triggeredAt === "string" &&
      rawNotify.triggeredAt.length > 0 &&
      rawNotify.reason === "app_not_running"
        ? { triggeredAt: rawNotify.triggeredAt, reason: "app_not_running" }
        : undefined;

    return {
      launchTimestamps,
      ...(typeof parsed.lastLaunchAt === "string" && parsed.lastLaunchAt.length > 0
        ? { lastLaunchAt: parsed.lastLaunchAt }
        : {}),
      ...(typeof parsed.lastAction === "string" && parsed.lastAction.length > 0
        ? { lastAction: parsed.lastAction }
        : {}),
      ...(pendingRecoveryNotify ? { pendingRecoveryNotify } : {}),
    };
  } catch {
    return { launchTimestamps: [] };
  }
}

async function atomicWriteWatchdogJson(filePath: string, data: WatchdogState): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const tempPath = join(dir, `.watchdog.${randomUUID()}.tmp`);
  try {
    await writeFile(tempPath, `${JSON.stringify(data, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    await chmod(tempPath, 0o600);
    await rename(tempPath, filePath);
    await chmod(filePath, 0o600);
  } finally {
    await rm(tempPath, { force: true }).catch(() => undefined);
  }
}

async function atomicWritePlistFile(filePath: string, content: string): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tempPath = join(dir, `.${WATCHDOG_LABEL}.${randomUUID()}.tmp`);
  try {
    await writeFile(tempPath, content, { flag: "wx", mode: 0o644 });
    await chmod(tempPath, 0o644);
    await rename(tempPath, filePath);
    await chmod(filePath, 0o644);
  } finally {
    await rm(tempPath, { force: true }).catch(() => undefined);
  }
}

async function appendWatchdogLog(logPath: string, message: string, nowMs = Date.now()): Promise<void> {
  const dir = dirname(logPath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const line = `[agy-lark-relay-watchdog ${new Date(nowMs).toISOString()}] ${message}\n`;

  try {
    const info = await stat(logPath);
    if (info.size > WATCHDOG_LOG_MAX_BYTES) {
      const buf = await readFile(logPath);
      const keepBytes = Math.floor(WATCHDOG_LOG_MAX_BYTES / 4);
      let sliceStart = Math.max(0, buf.length - keepBytes);
      const nlIdx = buf.indexOf(0x0a, sliceStart);
      if (nlIdx !== -1 && nlIdx + 1 < buf.length) {
        sliceStart = nlIdx + 1;
      }
      const trimmed = Buffer.concat([buf.subarray(sliceStart), Buffer.from(line, "utf8")]);
      const tempPath = join(dir, `.watchdog-log.${randomUUID()}.tmp`);
      try {
        await writeFile(tempPath, trimmed, { flag: "wx", mode: 0o600 });
        await chmod(tempPath, 0o600);
        await rename(tempPath, logPath);
        await chmod(logPath, 0o600);
      } finally {
        await rm(tempPath, { force: true }).catch(() => undefined);
      }
      return;
    }
  } catch {
    // Log file does not exist yet.
  }

  await appendFile(logPath, line, { encoding: "utf8", mode: 0o600 });
  await chmod(logPath, 0o600).catch(() => undefined);
}

function pruneLaunchTimestamps(timestamps: number[], nowMs: number): number[] {
  return timestamps
    .filter(ts => Number.isFinite(ts) && nowMs - ts < WATCHDOG_WINDOW_MS)
    .sort((a, b) => a - b);
}

async function defaultIsAppRunning(): Promise<boolean> {
  // Pass `-a` on macOS so `pgrep` still finds Antigravity when `watchdog tick` is
  // invoked manually from a shell spawned inside Antigravity Desktop.
  const args = process.platform === "darwin" ? ["-a", "-x", "Antigravity"] : ["-x", "Antigravity"];
  try {
    await execFileAsync("pgrep", args, { timeout: 5_000 });
    return true;
  } catch (error) {
    const code = (error as { code?: number | string })?.code;
    if (code === 1) return false;
    throw error;
  }
}

async function defaultLaunchApp(appPath: string): Promise<void> {
  await execFileAsync("open", ["-g", "-a", appPath], { timeout: 15_000 });
}

async function defaultRunCommand(command: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync(command, args, { timeout: 15_000, encoding: "utf8" });
  return { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
}

function resolveUid(explicitUid?: number): number {
  if (typeof explicitUid === "number" && Number.isInteger(explicitUid) && explicitUid >= 0) {
    return explicitUid;
  }
  if (typeof process.getuid === "function") {
    return process.getuid();
  }
  return 0;
}

export async function runWatchdogTick(options: WatchdogTickOptions = {}): Promise<WatchdogTickResult> {
  const configDir = options.configDir ?? getDefaultConfigDir();

  // 1. Active-gated: skip immediately with ZERO writes and ZERO pgrep calls when relay is OFF or unconfigured.
  if (!isRelayActiveSync(configDir)) {
    return { action: "skipped_inactive" };
  }

  // 2. Check if Antigravity Desktop is alive; healthy ticks perform ZERO disk writes.
  const isAppRunning = options.isAppRunning ?? defaultIsAppRunning;
  if (await isAppRunning()) {
    return { action: "ok_running" };
  }

  const nowMs = options.nowMs ?? Date.now();
  const appPath = options.appPath ?? DEFAULT_ANTIGRAVITY_APP_PATH;
  const logPath = options.logPath ?? getWatchdogLogPath(configDir);
  const appExists = options.appExists ?? existsSync;

  // 3a. Verify application bundle exists before attempting launch.
  if (!appExists(appPath)) {
    await appendWatchdogLog(logPath, `skipped_missing_app: ${appPath} not found`, nowMs);
    return { action: "skipped_missing_app", appPath };
  }

  // 3b. Load state & apply cooldown + sliding-window circuit breaker.
  const statePath = getWatchdogStatePath(configDir);
  const state = loadWatchdogStateSync(statePath);
  const pruned = pruneLaunchTimestamps(state.launchTimestamps, nowMs);
  const mostRecent = pruned.length > 0 ? pruned[pruned.length - 1] : undefined;

  if (mostRecent !== undefined && nowMs - mostRecent < WATCHDOG_COOLDOWN_MS) {
    return {
      action: "skipped_cooldown",
      launchesInWindow: pruned.length,
      nextAllowedInMs: WATCHDOG_COOLDOWN_MS - (nowMs - mostRecent),
      appPath,
    };
  }

  if (pruned.length >= WATCHDOG_MAX_LAUNCHES_IN_WINDOW) {
    await appendWatchdogLog(
      logPath,
      `skipped_circuit_breaker: ${pruned.length} launches within ${Math.round(WATCHDOG_WINDOW_MS / 60_000)}m; skipping relaunch`,
      nowMs,
    );
    return {
      action: "skipped_circuit_breaker",
      launchesInWindow: pruned.length,
      appPath,
    };
  }

  // 3c. Launch Antigravity in background without stealing focus.
  const launchApp = options.launchApp ?? defaultLaunchApp;
  await launchApp(appPath);

  const triggeredAt = new Date(nowMs).toISOString();
  const nextTimestamps = [...pruned, nowMs];
  const nextState: WatchdogState = {
    launchTimestamps: nextTimestamps,
    lastLaunchAt: triggeredAt,
    lastAction: "launched",
    pendingRecoveryNotify: {
      triggeredAt,
      reason: "app_not_running",
    },
  };

  await atomicWriteWatchdogJson(statePath, nextState);
  await appendWatchdogLog(
    logPath,
    `launched: Antigravity not running while relay active; launched ${appPath} (${nextTimestamps.length}/${WATCHDOG_MAX_LAUNCHES_IN_WINDOW} in 10m)`,
    nowMs,
  );

  return {
    action: "launched",
    triggeredAt,
    launchesInWindow: nextTimestamps.length,
    appPath,
  };
}

export async function consumePendingRecoveryNotify(
  configDir = getDefaultConfigDir(),
  nowMs = Date.now(),
): Promise<PendingRecoveryNotify | undefined> {
  const statePath = getWatchdogStatePath(configDir);
  const state = loadWatchdogStateSync(statePath);
  const pending = state.pendingRecoveryNotify;
  if (!pending) {
    return undefined;
  }

  // Atomically clear pendingRecoveryNotify first so it is strictly one-shot.
  const nextState: WatchdogState = {
    launchTimestamps: state.launchTimestamps,
    ...(state.lastLaunchAt ? { lastLaunchAt: state.lastLaunchAt } : {}),
    ...(state.lastAction ? { lastAction: state.lastAction } : {}),
  };
  await atomicWriteWatchdogJson(statePath, nextState);

  const triggeredMs = Date.parse(pending.triggeredAt);
  if (!Number.isFinite(triggeredMs)) {
    return undefined;
  }
  const ageMs = nowMs - triggeredMs;
  if (ageMs > WATCHDOG_RECOVERY_NOTIFY_MAX_AGE_MS) {
    return undefined;
  }

  return pending;
}

export async function installWatchdog(options: InstallWatchdogOptions): Promise<InstallWatchdogResult> {
  const platform = options.platform ?? process.platform;
  const configDir = options.configDir ?? getDefaultConfigDir();
  const plistPath = options.plistPath ?? getDefaultWatchdogPlistPath(options.homeDir);
  const logPath = options.logPath ?? getWatchdogLogPath(configDir);

  if (platform !== "darwin") {
    return {
      supported: false,
      installed: false,
      loaded: false,
      label: WATCHDOG_LABEL,
      intervalSeconds: WATCHDOG_INTERVAL_SECONDS,
      plistPath,
      logPath,
    };
  }

  const uid = resolveUid(options.uid);
  const run = options.runCommand ?? defaultRunCommand;
  const nodePath = options.nodePath ?? resolveStableNodePath(options.isExecutable);
  const cliPath = options.cliPath;
  const plistXml = buildWatchdogPlist({ nodePath, cliPath, configDir, logPath });

  await mkdir(configDir, { recursive: true, mode: 0o700 });
  await chmod(configDir, 0o700).catch(() => undefined);
  await atomicWritePlistFile(plistPath, plistXml);

  const domainTarget = `gui/${uid}`;
  const serviceTarget = `${domainTarget}/${WATCHDOG_LABEL}`;

  // Cleanly unload any previous instance before bootstrapping (ignore errors if not loaded).
  await run("launchctl", ["bootout", serviceTarget]).catch(() => undefined);

  try {
    await run("launchctl", ["bootstrap", domainTarget, plistPath]);
  } catch {
    await run("launchctl", ["load", "-w", plistPath]);
  }

  return {
    supported: true,
    installed: true,
    loaded: true,
    label: WATCHDOG_LABEL,
    intervalSeconds: WATCHDOG_INTERVAL_SECONDS,
    plistPath,
    logPath,
    nodePath,
    cliPath,
  };
}

export async function uninstallWatchdog(options: UninstallWatchdogOptions = {}): Promise<UninstallWatchdogResult> {
  const platform = options.platform ?? process.platform;
  const plistPath = options.plistPath ?? getDefaultWatchdogPlistPath(options.homeDir);

  if (platform !== "darwin") {
    return {
      supported: false,
      uninstalled: false,
      removedPlist: false,
      label: WATCHDOG_LABEL,
      plistPath,
    };
  }

  const uid = resolveUid(options.uid);
  const run = options.runCommand ?? defaultRunCommand;
  const serviceTarget = `gui/${uid}/${WATCHDOG_LABEL}`;

  let bootedOut = true;
  try {
    await run("launchctl", ["bootout", serviceTarget]);
  } catch {
    bootedOut = false;
  }
  if (!bootedOut && existsSync(plistPath)) {
    await run("launchctl", ["unload", "-w", plistPath]).catch(() => undefined);
  }

  const existed = existsSync(plistPath);
  if (existed) {
    await rm(plistPath, { force: true });
  }

  return {
    supported: true,
    uninstalled: true,
    removedPlist: existed,
    label: WATCHDOG_LABEL,
    plistPath,
  };
}

export async function getWatchdogStatus(options: GetWatchdogStatusOptions = {}): Promise<WatchdogStatus> {
  const platform = options.platform ?? process.platform;
  const configDir = options.configDir ?? getDefaultConfigDir();
  const plistPath = options.plistPath ?? getDefaultWatchdogPlistPath(options.homeDir);
  const logPath = options.logPath ?? getWatchdogLogPath(configDir);
  const nowMs = options.nowMs ?? Date.now();

  if (platform !== "darwin") {
    return {
      supported: false,
      installed: false,
      loaded: false,
      label: WATCHDOG_LABEL,
      intervalSeconds: WATCHDOG_INTERVAL_SECONDS,
      plistPath,
      logPath,
      launchesInWindow: 0,
      hasPendingRecoveryNotify: false,
    };
  }

  const installed = existsSync(plistPath);
  const uid = resolveUid(options.uid);
  const run = options.runCommand ?? defaultRunCommand;
  const serviceTarget = `gui/${uid}/${WATCHDOG_LABEL}`;

  let loaded = false;
  try {
    await run("launchctl", ["print", serviceTarget]);
    loaded = true;
  } catch {
    loaded = false;
  }

  const state = loadWatchdogStateSync(getWatchdogStatePath(configDir));
  const launchesInWindow = pruneLaunchTimestamps(state.launchTimestamps, nowMs).length;

  return {
    supported: true,
    installed,
    loaded,
    label: WATCHDOG_LABEL,
    intervalSeconds: WATCHDOG_INTERVAL_SECONDS,
    plistPath,
    logPath,
    launchesInWindow,
    hasPendingRecoveryNotify: Boolean(state.pendingRecoveryNotify),
    ...(state.lastLaunchAt ? { lastLaunchAt: state.lastLaunchAt } : {}),
    ...(state.lastAction ? { lastAction: state.lastAction } : {}),
  };
}
