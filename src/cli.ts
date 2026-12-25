#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { cp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  APP_ID_PATTERN,
  CHAT_ID_PATTERN,
  getDefaultConfigDir,
  loadConfigSync,
  normalizeDomain,
  parseOpenIdList,
  saveEnvValues,
  validateConfigCredentials,
} from "./config.js";
import { callControlApi, loadRuntimeInfoSync } from "./control.js";
import type { HandoverSummary, RelayDomain, RelayStatusSnapshot } from "./types.js";
import {
  WATCHDOG_LABEL,
  getDefaultWatchdogPlistPath,
  getWatchdogStatus,
  installWatchdog,
  runWatchdogTick,
  uninstallWatchdog,
  type WatchdogStatus,
} from "./watchdog.js";

const PLUGIN_NAME = "agy-lark-relay";
const __dirname = dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = resolve(__dirname, "..");

export function getDefaultPluginDir(): string {
  return process.env.AGY_LARK_RELAY_PLUGIN_DIR || join(homedir(), ".gemini", "config", "plugins", PLUGIN_NAME);
}

function shellQuoteIfNeeded(value: string): string {
  return /[\s"'\\$`]/.test(value) ? `"${value.replace(/(["\\$`])/g, "\\$1")}"` : value;
}

function resolvePackageDir(pkgName: string, fromPkgDir: string): string | undefined {
  try {
    const req = createRequire(join(fromPkgDir, "package.json"));
    try {
      return dirname(req.resolve(`${pkgName}/package.json`));
    } catch {
      // Package `exports` may block `./package.json`; resolve the entry point and walk up to its package root.
      try {
        let dir = dirname(req.resolve(pkgName));
        while (true) {
          const pkgJsonPath = join(dir, "package.json");
          if (existsSync(pkgJsonPath)) {
            try {
              const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as { name?: string };
              if (pkg.name === pkgName) return dir;
            } catch {
              // Keep walking up.
            }
          }
          const parent = dirname(dir);
          if (parent === dir) break;
          dir = parent;
        }
      } catch {
        // Fall through to parent node_modules walk for ESM-only or subpath-only packages.
      }
    }
  } catch {
    // Fall through to parent node_modules walk.
  }

  let dir = resolve(fromPkgDir);
  while (true) {
    const candidate = join(dir, "node_modules", ...pkgName.split("/"));
    if (existsSync(join(candidate, "package.json"))) {
      return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

async function copyProdDependencies(packageRoot: string, destPluginDir: string): Promise<void> {
  const rootPkgPath = join(packageRoot, "package.json");
  const rootPkg = JSON.parse(await readFile(rootPkgPath, "utf8")) as {
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
  };

  interface DepTask {
    pkgName: string;
    fromSrcDir: string;
    fromDestDir: string;
  }

  const rootDeps = new Set<string>([
    ...Object.keys(rootPkg.dependencies ?? {}),
    ...Object.keys(rootPkg.optionalDependencies ?? {}),
  ]);
  const queue: DepTask[] = [...rootDeps].map(pkgName => ({
    pkgName,
    fromSrcDir: packageRoot,
    fromDestDir: destPluginDir,
  }));

  // Map top-level package name -> real source directory already copied into destPluginDir/node_modules.
  const topLevelCopied = new Map<string, string>();
  const visitedDest = new Set<string>();

  while (queue.length > 0) {
    const { pkgName, fromSrcDir, fromDestDir } = queue.shift()!;
    const resolvedDir = resolvePackageDir(pkgName, fromSrcDir);
    if (!resolvedDir) continue;

    let realSrcDir = resolvedDir;
    try {
      realSrcDir = realpathSync(resolvedDir);
    } catch {
      // Keep resolvedDir if realpath fails.
    }

    let targetDir: string;
    const existingTopLevel = topLevelCopied.get(pkgName);
    if (!existingTopLevel) {
      targetDir = join(destPluginDir, "node_modules", ...pkgName.split("/"));
      topLevelCopied.set(pkgName, realSrcDir);
    } else if (existingTopLevel === realSrcDir) {
      continue;
    } else {
      // Nested version conflict: place under the requiring package's own node_modules.
      targetDir = join(fromDestDir, "node_modules", ...pkgName.split("/"));
    }

    const destKey = `${targetDir}::${realSrcDir}`;
    if (visitedDest.has(destKey)) continue;
    visitedDest.add(destKey);

    await mkdir(dirname(targetDir), { recursive: true });
    const nestedNodeModules = join(realSrcDir, "node_modules");
    await cp(realSrcDir, targetDir, {
      recursive: true,
      dereference: true,
      filter: src => src !== nestedNodeModules,
    });

    try {
      const depPkg = JSON.parse(await readFile(join(realSrcDir, "package.json"), "utf8")) as {
        dependencies?: Record<string, string>;
        optionalDependencies?: Record<string, string>;
        bundledDependencies?: string[];
        bundleDependencies?: string[];
      };
      const childNames = new Set<string>([
        ...Object.keys(depPkg.dependencies ?? {}),
        ...Object.keys(depPkg.optionalDependencies ?? {}),
        ...(Array.isArray(depPkg.bundledDependencies) ? depPkg.bundledDependencies : []),
        ...(Array.isArray(depPkg.bundleDependencies) ? depPkg.bundleDependencies : []),
      ]);
      for (const child of childNames) {
        queue.push({
          pkgName: child,
          fromSrcDir: realSrcDir,
          fromDestDir: targetDir,
        });
      }
    } catch {
      // Ignore unreadable nested package.json.
    }
  }
}

export interface InstallPluginOptions {
  packageRoot?: string;
  pluginDir?: string;
  nodePath?: string;
}

export async function installPluginFiles(options: InstallPluginOptions = {}): Promise<string> {
  const packageRoot = options.packageRoot ?? PACKAGE_ROOT;
  const pluginDir = options.pluginDir ?? getDefaultPluginDir();
  const nodePath = options.nodePath ?? process.execPath;

  const templateDir = join(packageRoot, "plugin");
  const distDir = join(packageRoot, "dist");
  if (!existsSync(join(templateDir, "plugin.json"))) {
    throw new Error(`Plugin template not found at ${templateDir}`);
  }
  if (!existsSync(join(distDir, "sidecar.js"))) {
    throw new Error(`Compiled dist files not found at ${distDir}. Run \`npm run build\` first.`);
  }

  const parentDir = dirname(pluginDir);
  const pluginBase = basename(pluginDir);
  const nonce = `${process.pid}-${randomBytes(4).toString("hex")}`;
  const stagingDir = join(parentDir, `.${pluginBase}.tmp-${nonce}`);
  const backupDir = join(parentDir, `.${pluginBase}.bak-${nonce}`);

  await mkdir(parentDir, { recursive: true });
  await mkdir(stagingDir, { recursive: true });

  let movedExistingToBackup = false;
  try {
    await cp(join(templateDir, "plugin.json"), join(stagingDir, "plugin.json"));
    await cp(join(templateDir, "assets"), join(stagingDir, "assets"), { recursive: true });
    await cp(join(templateDir, "skills"), join(stagingDir, "skills"), { recursive: true });
    await cp(distDir, join(stagingDir, "dist"), { recursive: true });

    await writeFile(
      join(stagingDir, "package.json"),
      `${JSON.stringify({ name: "agy-lark-relay-runtime", private: true, type: "module" }, null, 2)}\n`,
      "utf8",
    );

    await copyProdDependencies(packageRoot, stagingDir);

    await mkdir(join(stagingDir, "sidecars", "relay"), { recursive: true });
    const sidecarManifest = {
      command: nodePath,
      args: [join(pluginDir, "dist", "sidecar.js")],
      restart_policy: "always",
      display_name: "AGY Lark Relay",
      description:
        "Bidirectional 1v1 Feishu/Lark relay for Antigravity 2.0 with a pinned directory card, live status cards, and headless Markdown replies.",
    };
    await writeFile(
      join(stagingDir, "sidecars", "relay", "sidecar.json"),
      `${JSON.stringify(sidecarManifest, null, 2)}\n`,
      "utf8",
    );

    const nodeCmd = shellQuoteIfNeeded(nodePath);
    const hooksManifest = {
      "agy-lark-relay": {
        PreInvocation: [{ command: `${nodeCmd} dist/hooks/pre-invocation.js` }],
        Stop: [{ command: `${nodeCmd} dist/hooks/stop.js` }],
        PreToolUse: [
          {
            matcher: "ask_question",
            hooks: [{ command: `${nodeCmd} dist/hooks/ask-question.js` }],
          },
        ],
      },
    };
    await writeFile(join(stagingDir, "hooks.json"), `${JSON.stringify(hooksManifest, null, 2)}\n`, "utf8");

    if (existsSync(pluginDir)) {
      await rename(pluginDir, backupDir);
      movedExistingToBackup = true;
    }
    await rename(stagingDir, pluginDir);
  } catch (error) {
    if (movedExistingToBackup && !existsSync(pluginDir) && existsSync(backupDir)) {
      await rename(backupDir, pluginDir).catch(() => undefined);
    }
    throw error;
  } finally {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
  }

  return pluginDir;
}

export async function uninstallPluginFiles(options: {
  pluginDir?: string;
  configDir?: string;
  purgeConfig?: boolean;
} = {}): Promise<void> {
  const pluginDir = options.pluginDir ?? getDefaultPluginDir();
  const configDir = options.configDir ?? getDefaultConfigDir();
  await rm(pluginDir, { recursive: true, force: true });
  if (options.purgeConfig) {
    await rm(configDir, { recursive: true, force: true });
  }
}

async function waitForSidecarReady(runtimePath: string, timeoutMs = 15_000): Promise<RelayStatusSnapshot | undefined> {
  const deadline = Date.now() + timeoutMs;
  let lastStatus: RelayStatusSnapshot | undefined;
  while (Date.now() < deadline) {
    try {
      const status = await callControlApi<RelayStatusSnapshot>(runtimePath, "GET", "/status", undefined, 2000);
      lastStatus = status;
      if (status.feishuConnected) return status;
    } catch {
      // Sidecar not yet started or restarting.
    }
    await delay(500);
  }
  return lastStatus;
}

async function waitForSidecarStopped(runtimePath: string, timeoutMs = 8_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await callControlApi(runtimePath, "GET", "/health", undefined, 1000);
    } catch {
      return true;
    }
    await delay(400);
  }
  return false;
}

const VALUE_FLAGS = new Set([
  "app-id",
  "app-secret",
  "domain",
  "plugin-dir",
  "config-dir",
  "default-model",
  "allowed-open-ids",
  "relay-chat-id",
  "app-path",
]);

export function parseFlags(argv: string[]) {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 0) {
        flags.set(arg.slice(2, eq), arg.slice(eq + 1));
      } else {
        const key = arg.slice(2);
        if (VALUE_FLAGS.has(key)) {
          const next = argv[i + 1];
          if (next === undefined || next.startsWith("--")) {
            throw new Error(`Missing value for --${key}`);
          }
          flags.set(key, next);
          i++;
        } else {
          flags.set(key, true);
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { command: positionals[0] ?? "help", subcommand: positionals[1], positionals, flags };
}

interface InstallFlagOverrides {
  appId?: string;
  appSecret?: string;
  domain?: string;
  allowedOpenIds?: string;
  relayChatId?: string;
  defaultModel?: string;
}

function getStringFlag(flags: Map<string, string | boolean>, key: string): string | undefined {
  const value = flags.get(key);
  return typeof value === "string" ? value : undefined;
}

function parseRelayChatIdFlag(raw: string | undefined, fallback: string | undefined): string | undefined {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "clear") return undefined;
  if (!CHAT_ID_PATTERN.test(trimmed)) {
    throw new Error("Invalid Chat ID format (expected oc_...).");
  }
  return trimmed;
}

function createPromptReader() {
  if (process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    return {
      async ask(prompt: string): Promise<string> {
        try {
          return await rl.question(prompt);
        } catch {
          return "";
        }
      },
      close() {
        rl.close();
      },
    };
  }

  // Non-TTY piped stdin: buffer incoming lines so multi-line chunks never drop lines or leave unsettled promises at EOF.
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const lines: string[] = [];
  const waiters: Array<(line: string) => void> = [];
  let closed = false;

  rl.on("line", line => {
    const waiter = waiters.shift();
    if (waiter) {
      waiter(line);
    } else {
      lines.push(line);
    }
  });
  rl.on("close", () => {
    closed = true;
    while (waiters.length > 0) {
      waiters.shift()!("");
    }
  });

  return {
    async ask(prompt: string): Promise<string> {
      process.stdout.write(prompt);
      if (lines.length > 0) return lines.shift()!;
      if (closed) return "";
      return await new Promise<string>(resolveLine => {
        waiters.push(resolveLine);
      });
    },
    close() {
      rl.close();
    },
  };
}

async function promptInteractiveConfig(configDir: string, overrides: InstallFlagOverrides = {}) {
  const existing = loadConfigSync(configDir);
  const reader = createPromptReader();
  try {
    const defaultDomain: RelayDomain = overrides.domain ? normalizeDomain(overrides.domain) : existing.domain;
    const domainInput = await reader.ask(`Platform [feishu/lark] (${defaultDomain}): `);
    const domain = normalizeDomain(domainInput.trim() || defaultDomain);

    const defaultAppId = (overrides.appId ?? existing.appId).trim();
    const appIdPrompt = defaultAppId ? `App ID (${defaultAppId}): ` : "App ID (cli_...): ";
    const appIdInput = (await reader.ask(appIdPrompt)).trim() || defaultAppId;
    if (!APP_ID_PATTERN.test(appIdInput)) {
      throw new Error("Invalid App ID format (expected cli_...).");
    }

    const defaultSecret = (overrides.appSecret ?? existing.appSecret).trim();
    const secretPrompt = defaultSecret ? "App Secret (Enter to keep existing): " : "App Secret: ";
    const appSecretInput = (await reader.ask(secretPrompt)).trim() || defaultSecret;
    if (!appSecretInput) {
      throw new Error("App Secret cannot be empty.");
    }

    let allowedOpenIds: string[];
    if (overrides.allowedOpenIds !== undefined) {
      allowedOpenIds = parseOpenIdList(overrides.allowedOpenIds);
    } else if (existing.allowedOpenIds.length > 0) {
      const openIdsInput = (
        await reader.ask(
          `Allowed owner Open ID(s) (Enter to keep ${existing.allowedOpenIds.length} configured, or 'clear'): `,
        )
      ).trim();
      allowedOpenIds =
        openIdsInput.toLowerCase() === "clear"
          ? []
          : openIdsInput
            ? parseOpenIdList(openIdsInput)
            : existing.allowedOpenIds;
    } else {
      allowedOpenIds = [];
    }

    let relayChatId: string | undefined;
    if (overrides.relayChatId !== undefined) {
      relayChatId = parseRelayChatIdFlag(overrides.relayChatId, existing.relayChatId);
    } else if (existing.relayChatId) {
      const chatIdInput = (
        await reader.ask(`Relay Chat ID (Enter to keep ${existing.relayChatId}, or 'clear' to re-pair): `)
      ).trim();
      relayChatId = parseRelayChatIdFlag(chatIdInput || undefined, existing.relayChatId);
    } else {
      relayChatId = undefined;
    }

    const defaultModel =
      overrides.defaultModel !== undefined ? overrides.defaultModel.trim() || undefined : existing.defaultModel;
    const botOpenId = appIdInput === existing.appId ? existing.botOpenId : undefined;

    return {
      appId: appIdInput,
      appSecret: appSecretInput,
      domain,
      botOpenId,
      allowedOpenIds,
      relayChatId,
      defaultModel,
    };
  } finally {
    reader.close();
  }
}

async function cmdInstall(flags: Map<string, string | boolean>): Promise<void> {
  const nonInteractive = flags.get("non-interactive") === true;
  const skipWait = flags.get("skip-wait") === true;
  const skipVerify = flags.get("skip-verify") === true;
  const configDir = getStringFlag(flags, "config-dir") ?? getDefaultConfigDir();
  const pluginDir = getStringFlag(flags, "plugin-dir") ?? getDefaultPluginDir();

  const overrides: InstallFlagOverrides = {
    appId: getStringFlag(flags, "app-id"),
    appSecret: getStringFlag(flags, "app-secret"),
    domain: getStringFlag(flags, "domain"),
    allowedOpenIds: getStringFlag(flags, "allowed-open-ids"),
    relayChatId: getStringFlag(flags, "relay-chat-id"),
    defaultModel: getStringFlag(flags, "default-model"),
  };

  const existing = loadConfigSync(configDir);
  const input = nonInteractive
    ? (() => {
        const appId = (overrides.appId ?? existing.appId).trim();
        return {
          appId,
          appSecret: (overrides.appSecret ?? existing.appSecret).trim(),
          domain: overrides.domain ? normalizeDomain(overrides.domain) : existing.domain,
          botOpenId: appId === existing.appId ? existing.botOpenId : undefined,
          allowedOpenIds:
            overrides.allowedOpenIds !== undefined
              ? parseOpenIdList(overrides.allowedOpenIds)
              : existing.allowedOpenIds,
          relayChatId: parseRelayChatIdFlag(overrides.relayChatId, existing.relayChatId),
          defaultModel:
            overrides.defaultModel !== undefined ? overrides.defaultModel.trim() || undefined : existing.defaultModel,
        };
      })()
    : await promptInteractiveConfig(configDir, overrides);

  const credError = validateConfigCredentials(input);
  if (credError) {
    throw new Error(`${credError}. Pass --app-id/--app-secret, configure ${existing.envPath}, or run interactively.`);
  }

  let botOpenId = input.botOpenId;
  if (!skipVerify) {
    const { createFeishuGateway } = await import("./feishu/gateway.js");
    const gateway = createFeishuGateway({
      appId: input.appId,
      appSecret: input.appSecret,
      domain: input.domain,
      botOpenId,
    });
    const verified = await gateway.verifyCredentials();
    if (!botOpenId && verified.botOpenId) {
      botOpenId = verified.botOpenId;
    }
    console.log(`✔ Credentials verified (${input.domain}${verified.appName ? ` · ${verified.appName}` : ""})`);
  }

  await saveEnvValues(existing.envPath, {
    FEISHU_APP_ID: input.appId,
    FEISHU_APP_SECRET: input.appSecret,
    FEISHU_BOT_OPEN_ID: botOpenId ?? "",
    FEISHU_DOMAIN: input.domain,
    ALLOWED_OPEN_IDS: input.allowedOpenIds.join(","),
    RELAY_CHAT_ID: input.relayChatId ?? "",
    ...(input.defaultModel !== undefined || overrides.defaultModel !== undefined
      ? { DEFAULT_MODEL: input.defaultModel ?? "" }
      : {}),
  });
  console.log(`✔ Saved configuration to ${existing.envPath} (0600)`);

  const installedDir = await installPluginFiles({ pluginDir });
  console.log(`✔ Installed Antigravity plugin to ${installedDir}`);

  if (process.platform === "darwin") {
    const watchdogPlistPath = getDefaultWatchdogPlistPath();
    if (existsSync(watchdogPlistPath)) {
      try {
        await installWatchdog({
          configDir,
          cliPath: join(installedDir, "dist", "cli.js"),
          plistPath: watchdogPlistPath,
        });
        console.log(`✔ Refreshed macOS LaunchAgent watchdog (${WATCHDOG_LABEL})`);
      } catch (error) {
        console.log(
          `⚠ Failed to refresh macOS LaunchAgent watchdog: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  if (skipWait) return;

  const existingRuntime = loadRuntimeInfoSync(existing.runtimePath);
  if (existingRuntime && existingRuntime.pid > 0 && existingRuntime.pid !== process.pid) {
    try {
      process.kill(existingRuntime.pid, "SIGTERM");
      await waitForSidecarStopped(existing.runtimePath, 5_000);
    } catch {
      // Sidecar may already have exited or be restarting.
    }
  }

  const waitTimeoutMs = existingRuntime ? 15_000 : 8_000;
  console.log("⏳ Waiting for Antigravity to load the sidecar and connect to Feishu/Lark...");
  const status = await waitForSidecarReady(existing.runtimePath, waitTimeoutMs);
  if (status?.feishuConnected) {
    console.log(
      `✔ Sidecar running (pid=${status.pid}) · WebSocket connected (${status.domain}) · ${
        status.paired ? "paired" : "awaiting 1v1 P2P pairing"
      }`,
    );
    if (!status.paired) {
      console.log("Next step: open a 1v1 chat with your bot in Feishu / Lark and send `/ls` to auto-pair.");
    }
  } else if (status) {
    console.log(`ℹ Sidecar is running (pid=${status.pid}), still connecting to Feishu/Lark WebSocket.`);
    console.log("  Run `agy-lark-relay status` in a few seconds to verify the connection.");
  } else {
    console.log("ℹ Plugin installed. Antigravity Desktop does not appear to be running yet.");
    console.log("");
    console.log("Next steps:");
    console.log("  1. Open Antigravity Desktop (it will auto-start the bundled sidecar).");
    console.log("  2. Open a 1v1 chat with your bot in Feishu / Lark and send `/ls` to auto-pair.");
    console.log("  3. Run `agy-lark-relay status` anytime to check connection health.");
  }
}

async function cmdUninstall(flags: Map<string, string | boolean>): Promise<void> {
  const purgeConfig = flags.get("purge-config") === true;
  const skipWait = flags.get("skip-wait") === true;
  const configDir = typeof flags.get("config-dir") === "string" ? String(flags.get("config-dir")) : getDefaultConfigDir();
  const pluginDir = typeof flags.get("plugin-dir") === "string" ? String(flags.get("plugin-dir")) : getDefaultPluginDir();
  const runtimePath = join(configDir, "runtime.json");

  await uninstallPluginFiles({ pluginDir, configDir, purgeConfig });
  console.log(`✔ Removed plugin directory ${pluginDir}`);
  if (purgeConfig) {
    console.log(`✔ Purged configuration directory ${configDir}`);
  }

  if (!skipWait) {
    const stopped = await waitForSidecarStopped(runtimePath, 8_000);
    console.log(stopped ? "✔ Sidecar exited cleanly" : "⚠ Sidecar still responding after 8s");
  }
}

function formatWatchdogStatusLine(watchdog: WatchdogStatus): string {
  if (!watchdog.supported) {
    return `unsupported (${process.platform})`;
  }
  if (watchdog.installed && watchdog.loaded) {
    return `active (launchd ${watchdog.intervalSeconds}s, active-gated)`;
  }
  if (watchdog.installed) {
    return "installed (not loaded)";
  }
  return "not installed";
}

function resolveWatchdogCliPath(pluginDir: string): string {
  const installedCliPath = join(pluginDir, "dist", "cli.js");
  if (existsSync(installedCliPath)) {
    return installedCliPath;
  }
  return resolve(__dirname, "cli.js");
}

async function cmdStatus(flags: Map<string, string | boolean>): Promise<void> {
  const asJson = flags.get("json") === true;
  const configDir = typeof flags.get("config-dir") === "string" ? String(flags.get("config-dir")) : getDefaultConfigDir();
  const pluginDir = typeof flags.get("plugin-dir") === "string" ? String(flags.get("plugin-dir")) : getDefaultPluginDir();
  const config = loadConfigSync(configDir);
  const installed = existsSync(join(pluginDir, "plugin.json"));

  const runtimeInfo = loadRuntimeInfoSync(config.runtimePath);
  let sidecarStatus: RelayStatusSnapshot | undefined;
  try {
    sidecarStatus = await callControlApi<RelayStatusSnapshot>(config.runtimePath, "GET", "/status", undefined, 3000);
  } catch {
    sidecarStatus = undefined;
  }
  const watchdog = await getWatchdogStatus({ configDir });

  const report = {
    installed,
    pluginDir,
    configDir,
    ...(runtimeInfo?.version ? { version: runtimeInfo.version } : {}),
    ...(sidecarStatus ?? {
      sidecarRunning: false,
      feishuConnected: false,
      paired: Boolean(config.relayChatId && config.allowedOpenIds.length > 0),
      domain: config.domain,
      relayChatId: config.relayChatId,
      allowedOpenIdCount: config.allowedOpenIds.length,
      active: false,
      mappedCount: 0,
      mappings: [],
    }),
    watchdog,
  };

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`Plugin installed : ${report.installed ? "yes" : "no"} (${report.pluginDir})`);
  console.log(
    `Sidecar          : ${
      report.sidecarRunning
        ? `running (pid=${report.pid}${runtimeInfo?.version ? `, v${runtimeInfo.version}` : ""})`
        : "stopped"
    }`,
  );
  console.log(`Feishu/Lark WS   : ${report.feishuConnected ? `connected (${report.domain})` : "disconnected"}`);
  console.log(`Pairing          : ${report.paired ? `paired (chat=${report.relayChatId}, owners=${report.allowedOpenIdCount})` : "not paired yet (send any message in 1v1 bot chat)"}`);
  console.log(`Relay switch     : ${report.active ? "ON (handover active)" : "OFF (desktop local)"}`);
  console.log(`Directory card   : ${report.directoryCardMessageId ?? "none"}`);
  console.log(`Live/mapped convs: ${report.mappedCount}`);
  console.log(`Watchdog         : ${formatWatchdogStatusLine(watchdog)}`);
}

async function cmdWatchdog(subcommand: string | undefined, flags: Map<string, string | boolean>): Promise<void> {
  const asJson = flags.get("json") === true;
  const configDir = getStringFlag(flags, "config-dir") ?? getDefaultConfigDir();
  const pluginDir = getStringFlag(flags, "plugin-dir") ?? getDefaultPluginDir();

  switch (subcommand) {
    case "install": {
      const cliPath = resolveWatchdogCliPath(pluginDir);
      const res = await installWatchdog({ configDir, cliPath });
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (!res.supported) {
        console.log(`ℹ Watchdog LaunchAgent is only supported on macOS (current platform: ${process.platform}).`);
        return;
      }
      console.log(
        `✔ Installed macOS LaunchAgent watchdog (${res.label}, launchd ${res.intervalSeconds}s, active-gated)`,
      );
      console.log(`  Plist: ${res.plistPath}`);
      console.log(`  CLI  : ${res.cliPath}`);
      console.log(`  Log  : ${res.logPath}`);
      return;
    }
    case "uninstall": {
      const res = await uninstallWatchdog();
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (!res.supported) {
        console.log(`ℹ Watchdog LaunchAgent is only supported on macOS (current platform: ${process.platform}).`);
        return;
      }
      console.log(
        `✔ Uninstalled macOS LaunchAgent watchdog (${res.label})${res.removedPlist ? ` · removed ${res.plistPath}` : ""}`,
      );
      return;
    }
    case "status": {
      const status = await getWatchdogStatus({ configDir });
      if (asJson) {
        console.log(JSON.stringify(status, null, 2));
        return;
      }
      console.log(`Watchdog         : ${formatWatchdogStatusLine(status)}`);
      console.log(`Label            : ${status.label}`);
      console.log(`Plist            : ${status.plistPath}`);
      console.log(`Log              : ${status.logPath}`);
      console.log(`Launches (10m)   : ${status.launchesInWindow}`);
      if (status.lastLaunchAt) {
        console.log(`Last launch      : ${status.lastLaunchAt}`);
      }
      if (status.hasPendingRecoveryNotify) {
        console.log("Pending notify   : yes (will send on next sidecar Feishu connect)");
      }
      return;
    }
    case "tick": {
      const appPath = getStringFlag(flags, "app-path");
      const result = await runWatchdogTick({
        configDir,
        ...(appPath ? { appPath } : {}),
      });
      if (asJson) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      if (process.stdout.isTTY) {
        console.log(`Watchdog tick: ${result.action}${result.triggeredAt ? ` (${result.triggeredAt})` : ""}`);
      }
      return;
    }
    case undefined:
    case "help":
    case "--help":
    case "-h":
      console.log(`Usage:
  agy-lark-relay watchdog install [--config-dir <dir>] [--plugin-dir <dir>] [--json]
  agy-lark-relay watchdog uninstall [--json]
  agy-lark-relay watchdog status [--config-dir <dir>] [--json]
  agy-lark-relay watchdog tick [--config-dir <dir>] [--app-path <path>] [--json]
`);
      return;
    default:
      throw new Error(`Unknown watchdog subcommand: ${subcommand} (expected install, uninstall, status, or tick)`);
  }
}

async function cmdHandover(flags: Map<string, string | boolean>): Promise<void> {
  const asJson = flags.get("json") === true;
  const configDir = typeof flags.get("config-dir") === "string" ? String(flags.get("config-dir")) : getDefaultConfigDir();
  const config = loadConfigSync(configDir);
  const summary = await callControlApi<HandoverSummary>(config.runtimePath, "POST", "/handover", undefined, 60_000);
  if (asJson) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }
  const cardParts: string[] = [];
  if ((summary.createdCards ?? 0) > 0) cardParts.push(`created ${summary.createdCards}`);
  cardParts.push(`patched ${summary.patchedCards}`);
  console.log(
    `✔ Handover ON: directory card ${summary.directoryAction}, ${cardParts.join(" & ")} live card(s), ${summary.pinnedCount} pinned / ${summary.totalCount} total conversation(s).`,
  );
}

async function cmdHandback(flags: Map<string, string | boolean>): Promise<void> {
  const asJson = flags.get("json") === true;
  const configDir = typeof flags.get("config-dir") === "string" ? String(flags.get("config-dir")) : getDefaultConfigDir();
  const config = loadConfigSync(configDir);
  const result = await callControlApi<{ active: false; patchedCards?: number }>(
    config.runtimePath,
    "POST",
    "/handback",
    undefined,
    10_000,
  );
  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log("✔ Handover OFF: directory & live cards greyed out in place; conversations handed back to desktop.");
}

async function cmdLs(flags: Map<string, string | boolean>): Promise<void> {
  const asJson = flags.get("json") === true;
  const configDir = typeof flags.get("config-dir") === "string" ? String(flags.get("config-dir")) : getDefaultConfigDir();
  const config = loadConfigSync(configDir);
  const result = await callControlApi<{ directoryCardMessageId: string; conversationsCount: number; pinnedCount: number }>(
    config.runtimePath,
    "POST",
    "/ls",
    undefined,
    30_000,
  );
  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(
    `✔ Summoned pinned directory card (${result.directoryCardMessageId}) with ${result.pinnedCount} pinned / ${result.conversationsCount} total conversations.`,
  );
}

async function cmdReset(flags: Map<string, string | boolean>): Promise<void> {
  const asJson = flags.get("json") === true;
  const configDir = typeof flags.get("config-dir") === "string" ? String(flags.get("config-dir")) : getDefaultConfigDir();
  const config = loadConfigSync(configDir);
  const summary = await callControlApi<HandoverSummary & { clearedMappings?: number }>(
    config.runtimePath,
    "POST",
    "/control/reset",
    undefined,
    60_000,
  );
  if (asJson) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }
  console.log(
    `✔ Reset complete: cleared ${summary.clearedMappings ?? 0} stale mapping(s), created ${summary.createdCards} live card(s) & ${summary.directoryAction} directory card (${summary.pinnedCount} pinned / ${summary.totalCount} total).`,
  );
}

async function cmdReload(flags: Map<string, string | boolean>): Promise<void> {
  const configDir = typeof flags.get("config-dir") === "string" ? String(flags.get("config-dir")) : getDefaultConfigDir();
  const config = loadConfigSync(configDir);
  const status = await callControlApi<RelayStatusSnapshot>(config.runtimePath, "POST", "/reload", undefined, 15_000);
  console.log(`✔ Reloaded (ws=${status.feishuConnected ? "connected" : "disconnected"}, paired=${status.paired})`);
}

function printHelp(): void {
  let version = "2.7.4";
  try {
    const pkg = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8")) as { version?: string };
    if (pkg.version) version = pkg.version;
  } catch {
    // Ignore.
  }
  console.log(`agy-lark-relay v${version}

Usage:
  agy-lark-relay install [--non-interactive] [--domain feishu|lark]
                         [--app-id <id>] [--app-secret <secret>]
                         [--allowed-open-ids <ids>] [--relay-chat-id <id>]
                         [--default-model <model>]
                         [--plugin-dir <dir>] [--config-dir <dir>]
                         [--skip-verify] [--skip-wait]
  agy-lark-relay uninstall [--purge-config]
  agy-lark-relay status [--json]
  agy-lark-relay ls [--json]
  agy-lark-relay handover [--json]
  agy-lark-relay handback [--json]
  agy-lark-relay reset [--json]
  agy-lark-relay reload
  agy-lark-relay watchdog <install|uninstall|status|tick> [--json]
`);
}

export async function runCli(argv: string[]): Promise<void> {
  const { command, subcommand, flags } = parseFlags(argv);
  if (flags.get("help") === true) {
    printHelp();
    return;
  }
  switch (command) {
    case "install":
      await cmdInstall(flags);
      break;
    case "uninstall":
      await cmdUninstall(flags);
      break;
    case "status":
      await cmdStatus(flags);
      break;
    case "ls":
      await cmdLs(flags);
      break;
    case "handover":
      await cmdHandover(flags);
      break;
    case "handback":
      await cmdHandback(flags);
      break;
    case "reset":
      await cmdReset(flags);
      break;
    case "reload":
      await cmdReload(flags);
      break;
    case "watchdog":
      await cmdWatchdog(subcommand, flags);
      break;
    case "help":
    case "--help":
    case "-h":
      printHelp();
      break;
    default:
      throw new Error(`Unknown command: ${command}`);
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return entry.endsWith("cli.js") || entry.endsWith("cli.ts");
  }
}

if (isMainModule()) {
  void runCli(process.argv.slice(2)).catch(error => {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
