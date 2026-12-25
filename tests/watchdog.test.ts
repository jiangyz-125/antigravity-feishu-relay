import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  WATCHDOG_COOLDOWN_MS,
  WATCHDOG_INTERVAL_SECONDS,
  WATCHDOG_LABEL,
  WATCHDOG_LOG_MAX_BYTES,
  WATCHDOG_MAX_LAUNCHES_IN_WINDOW,
  WATCHDOG_RECOVERY_NOTIFY_MAX_AGE_MS,
  WATCHDOG_WINDOW_MS,
  buildWatchdogPlist,
  consumePendingRecoveryNotify,
  getWatchdogLogPath,
  getWatchdogStatePath,
  getWatchdogStatus,
  installWatchdog,
  loadWatchdogStateSync,
  resolveStableNodePath,
  runWatchdogTick,
  uninstallWatchdog,
} from "../src/watchdog.js";

async function writeRelayState(configDir: string, active: boolean): Promise<void> {
  await mkdir(configDir, { recursive: true });
  await writeFile(
    join(configDir, "state.json"),
    `${JSON.stringify({ version: 2, active, updatedAt: new Date().toISOString(), mappings: {} }, null, 2)}\n`,
    "utf8",
  );
}

describe("macOS LaunchAgent watchdog", () => {
  let rootDir = "";

  before(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "agy-lark-relay-watchdog-"));
  });

  after(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  it("skips immediately with zero writes and zero pgrep calls when state.json is missing or inactive", async () => {
    const missingDir = join(rootDir, "missing-state");
    let pgrepCalls = 0;
    let launchCalls = 0;

    const r1 = await runWatchdogTick({
      configDir: missingDir,
      isAppRunning: () => {
        pgrepCalls++;
        return false;
      },
      launchApp: () => {
        launchCalls++;
      },
    });
    assert.equal(r1.action, "skipped_inactive");
    assert.equal(pgrepCalls, 0);
    assert.equal(launchCalls, 0);
    assert.equal(existsSync(missingDir), false);

    const inactiveDir = join(rootDir, "inactive-state");
    await writeRelayState(inactiveDir, false);
    const r2 = await runWatchdogTick({
      configDir: inactiveDir,
      isAppRunning: () => {
        pgrepCalls++;
        return false;
      },
      launchApp: () => {
        launchCalls++;
      },
    });
    assert.equal(r2.action, "skipped_inactive");
    assert.equal(pgrepCalls, 0);
    assert.equal(launchCalls, 0);
    assert.equal(existsSync(getWatchdogStatePath(inactiveDir)), false);
    assert.equal(existsSync(getWatchdogLogPath(inactiveDir)), false);
  });

  it("returns ok_running with zero disk writes on healthy ticks", async () => {
    const cfgDir = join(rootDir, "healthy-running");
    await writeRelayState(cfgDir, true);
    let pgrepCalls = 0;
    let launchCalls = 0;

    const res = await runWatchdogTick({
      configDir: cfgDir,
      isAppRunning: () => {
        pgrepCalls++;
        return true;
      },
      launchApp: () => {
        launchCalls++;
      },
    });
    assert.equal(res.action, "ok_running");
    assert.equal(pgrepCalls, 1);
    assert.equal(launchCalls, 0);
    assert.equal(existsSync(getWatchdogStatePath(cfgDir)), false);
    assert.equal(existsSync(getWatchdogLogPath(cfgDir)), false);
  });

  it("logs and returns skipped_missing_app without launching when Antigravity.app is absent", async () => {
    const cfgDir = join(rootDir, "missing-app");
    await writeRelayState(cfgDir, true);
    let launchCalls = 0;

    const res = await runWatchdogTick({
      configDir: cfgDir,
      appPath: "/Applications/NonExistentAntigravity.app",
      nowMs: Date.parse("2026-12-25T05:00:00.000Z"),
      isAppRunning: () => false,
      appExists: () => false,
      launchApp: () => {
        launchCalls++;
      },
    });
    assert.equal(res.action, "skipped_missing_app");
    assert.equal(launchCalls, 0);
    assert.equal(existsSync(getWatchdogStatePath(cfgDir)), false);
    const logContent = await readFile(getWatchdogLogPath(cfgDir), "utf8");
    assert.match(logContent, /skipped_missing_app/);
  });

  it("launches once, records 0600 watchdog.json + pendingRecoveryNotify, enforces 90s cooldown, trips circuit breaker after 3 launches, and resets after 10m window", async () => {
    const cfgDir = join(rootDir, "launch-lifecycle");
    await writeRelayState(cfgDir, true);
    const launchedPaths: string[] = [];
    const baseMs = Date.parse("2026-12-25T05:00:00.000Z");

    // Launch #1 at t = 0
    const t1 = await runWatchdogTick({
      configDir: cfgDir,
      appPath: "/Applications/Antigravity.app",
      nowMs: baseMs,
      isAppRunning: () => false,
      appExists: () => true,
      launchApp: p => {
        launchedPaths.push(p);
      },
    });
    assert.equal(t1.action, "launched");
    assert.equal(t1.triggeredAt, "2026-12-25T05:00:00.000Z");
    assert.equal(t1.launchesInWindow, 1);
    assert.deepEqual(launchedPaths, ["/Applications/Antigravity.app"]);

    const statePath = getWatchdogStatePath(cfgDir);
    const st = await stat(statePath);
    assert.equal(st.mode & 0o777, 0o600);
    const saved = loadWatchdogStateSync(statePath);
    assert.deepEqual(saved.launchTimestamps, [baseMs]);
    assert.equal(saved.lastLaunchAt, "2026-12-25T05:00:00.000Z");
    assert.equal(saved.lastAction, "launched");
    assert.deepEqual(saved.pendingRecoveryNotify, {
      triggeredAt: "2026-12-25T05:00:00.000Z",
      reason: "app_not_running",
    });

    // Cooldown check at t = +30s and t = +89s
    const c1 = await runWatchdogTick({
      configDir: cfgDir,
      nowMs: baseMs + 30_000,
      isAppRunning: () => false,
      appExists: () => true,
      launchApp: p => {
        launchedPaths.push(p);
      },
    });
    assert.equal(c1.action, "skipped_cooldown");
    assert.equal(c1.nextAllowedInMs, WATCHDOG_COOLDOWN_MS - 30_000);
    assert.equal(launchedPaths.length, 1);

    const c2 = await runWatchdogTick({
      configDir: cfgDir,
      nowMs: baseMs + WATCHDOG_COOLDOWN_MS - 1,
      isAppRunning: () => false,
      appExists: () => true,
      launchApp: p => {
        launchedPaths.push(p);
      },
    });
    assert.equal(c2.action, "skipped_cooldown");
    assert.equal(launchedPaths.length, 1);

    // Launch #2 at t = +90s
    const t2 = await runWatchdogTick({
      configDir: cfgDir,
      nowMs: baseMs + WATCHDOG_COOLDOWN_MS,
      isAppRunning: () => false,
      appExists: () => true,
      launchApp: p => {
        launchedPaths.push(p);
      },
    });
    assert.equal(t2.action, "launched");
    assert.equal(t2.launchesInWindow, 2);
    assert.equal(launchedPaths.length, 2);

    // Launch #3 at t = +180s
    const t3 = await runWatchdogTick({
      configDir: cfgDir,
      nowMs: baseMs + WATCHDOG_COOLDOWN_MS * 2,
      isAppRunning: () => false,
      appExists: () => true,
      launchApp: p => {
        launchedPaths.push(p);
      },
    });
    assert.equal(t3.action, "launched");
    assert.equal(t3.launchesInWindow, WATCHDOG_MAX_LAUNCHES_IN_WINDOW);
    assert.equal(launchedPaths.length, 3);

    // Attempt #4 at t = +270s (past 90s cooldown, inside 10m window) -> circuit breaker trips!
    const cb = await runWatchdogTick({
      configDir: cfgDir,
      nowMs: baseMs + WATCHDOG_COOLDOWN_MS * 3,
      isAppRunning: () => false,
      appExists: () => true,
      launchApp: p => {
        launchedPaths.push(p);
      },
    });
    assert.equal(cb.action, "skipped_circuit_breaker");
    assert.equal(cb.launchesInWindow, 3);
    assert.equal(launchedPaths.length, 3);

    const logText = await readFile(getWatchdogLogPath(cfgDir), "utf8");
    assert.match(logText, /skipped_circuit_breaker/);

    // Window expiry reset: at t = +10m (600_000ms), launch #1 expires -> only 2 remain -> launch #4 succeeds!
    const t4 = await runWatchdogTick({
      configDir: cfgDir,
      nowMs: baseMs + WATCHDOG_WINDOW_MS,
      isAppRunning: () => false,
      appExists: () => true,
      launchApp: p => {
        launchedPaths.push(p);
      },
    });
    assert.equal(t4.action, "launched");
    assert.equal(t4.launchesInWindow, 3);
    assert.equal(launchedPaths.length, 4);
  });

  it("consumePendingRecoveryNotify is strictly one-shot and drops notices older than 15m", async () => {
    const cfgDir = join(rootDir, "recovery-notify");
    await writeRelayState(cfgDir, true);
    const t0 = Date.parse("2026-12-25T05:00:00.000Z");

    // Empty initially
    assert.equal(await consumePendingRecoveryNotify(cfgDir, t0), undefined);

    // Trigger launch
    await runWatchdogTick({
      configDir: cfgDir,
      nowMs: t0,
      isAppRunning: () => false,
      appExists: () => true,
      launchApp: () => {},
    });

    // Consume within 15m -> returns notice and clears marker while keeping timestamps
    const notice = await consumePendingRecoveryNotify(cfgDir, t0 + 60_000);
    assert.deepEqual(notice, {
      triggeredAt: "2026-12-25T05:00:00.000Z",
      reason: "app_not_running",
    });

    // Second consume returns undefined (one-shot!)
    assert.equal(await consumePendingRecoveryNotify(cfgDir, t0 + 61_000), undefined);
    const persisted = loadWatchdogStateSync(getWatchdogStatePath(cfgDir));
    assert.equal(persisted.pendingRecoveryNotify, undefined);
    assert.deepEqual(persisted.launchTimestamps, [t0]);

    // Trigger another launch and expire it past 15m
    const t1 = t0 + WATCHDOG_COOLDOWN_MS;
    await runWatchdogTick({
      configDir: cfgDir,
      nowMs: t1,
      isAppRunning: () => false,
      appExists: () => true,
      launchApp: () => {},
    });
    const expired = await consumePendingRecoveryNotify(cfgDir, t1 + WATCHDOG_RECOVERY_NOTIFY_MAX_AGE_MS + 1);
    assert.equal(expired, undefined);
    assert.equal(loadWatchdogStateSync(getWatchdogStatePath(cfgDir)).pendingRecoveryNotify, undefined);
  });

  it("rotates watchdog.log when exceeding 512 KB", async () => {
    const cfgDir = join(rootDir, "log-rotate");
    await writeRelayState(cfgDir, true);
    const logPath = getWatchdogLogPath(cfgDir);
    await writeFile(logPath, `${"x".repeat(WATCHDOG_LOG_MAX_BYTES + 20_000)}\n`, "utf8");

    const res = await runWatchdogTick({
      configDir: cfgDir,
      nowMs: Date.parse("2026-12-25T06:00:00.000Z"),
      isAppRunning: () => false,
      appExists: () => false,
    });
    assert.equal(res.action, "skipped_missing_app");
    const info = await stat(logPath);
    assert.ok(info.size < WATCHDOG_LOG_MAX_BYTES, `Expected rotated log < 512 KB, got ${info.size}`);
    const content = await readFile(logPath, "utf8");
    assert.match(content, /skipped_missing_app/);
  });

  it("generates valid LaunchAgent XML plist and resolves stable node path", () => {
    assert.equal(
      resolveStableNodePath(p => p === "/opt/homebrew/bin/node", "/fallback/node"),
      "/opt/homebrew/bin/node",
    );
    assert.equal(
      resolveStableNodePath(p => p === "/usr/local/bin/node", "/fallback/node"),
      "/usr/local/bin/node",
    );
    assert.equal(
      resolveStableNodePath(() => false, "/fallback/node"),
      "/fallback/node",
    );

    const plist = buildWatchdogPlist({
      nodePath: "/opt/homebrew/bin/node",
      cliPath: "/Users/example/.gemini/config/plugins/agy-lark-relay/dist/cli.js",
      configDir: "/Users/example/.config/agy-lark-relay",
      logPath: "/Users/example/.config/agy-lark-relay/watchdog.log",
    });

    assert.match(plist, /<key>Label<\/key>\s*<string>com\.agy-lark-relay\.watchdog<\/string>/);
    assert.match(
      plist,
      /<key>ProgramArguments<\/key>\s*<array>\s*<string>\/opt\/homebrew\/bin\/node<\/string>\s*<string>\/Users\/example\/\.gemini\/config\/plugins\/agy-lark-relay\/dist\/cli\.js<\/string>\s*<string>watchdog<\/string>\s*<string>tick<\/string>\s*<\/array>/,
    );
    assert.match(plist, new RegExp(`<key>StartInterval</key>\\s*<integer>${WATCHDOG_INTERVAL_SECONDS}</integer>`));
    assert.match(plist, /<key>RunAtLoad<\/key>\s*<false\/>/);
    assert.match(plist, /<key>LimitLoadToSessionType<\/key>\s*<string>Aqua<\/string>/);
    assert.match(plist, /<key>PATH<\/key>\s*<string>\/opt\/homebrew\/bin:\/usr\/local\/bin:\/usr\/bin:\/bin<\/string>/);
    assert.match(plist, /<key>StandardOutPath<\/key>\s*<string>\/Users\/example\/\.config\/agy-lark-relay\/watchdog\.log<\/string>/);
    assert.match(plist, /<key>StandardErrorPath<\/key>\s*<string>\/Users\/example\/\.config\/agy-lark-relay\/watchdog\.log<\/string>/);

    // Special XML characters are escaped cleanly
    const escaped = buildWatchdogPlist({
      nodePath: "/opt/a&b/node",
      cliPath: "/tmp/<cli>/cli.js",
      configDir: "/tmp/cfg",
      logPath: "/tmp/cfg/watchdog.log",
    });
    assert.match(escaped, /\/opt\/a&amp;b\/node/);
    assert.match(escaped, /\/tmp\/&lt;cli&gt;\/cli\.js/);
  });

  it("installWatchdog, getWatchdogStatus, and uninstallWatchdog isolate only our plist and handle non-macOS cleanly", async () => {
    const fakeHome = join(rootDir, "launchd-home");
    const cfgDir = join(fakeHome, ".config", "agy-lark-relay");
    const agentsDir = join(fakeHome, "Library", "LaunchAgents");
    await mkdir(agentsDir, { recursive: true });
    // Sibling plist that MUST NEVER be touched.
    const siblingPlist = join(agentsDir, "com.other.unrelated.plist");
    await writeFile(siblingPlist, "<plist>untouched</plist>\n", "utf8");

    // Non-macOS returns supported: false cleanly without executing launchctl
    const linuxInstall = await installWatchdog({
      cliPath: "/tmp/cli.js",
      configDir: cfgDir,
      homeDir: fakeHome,
      platform: "linux",
      runCommand: async () => {
        throw new Error("should not call launchctl on linux");
      },
    });
    assert.equal(linuxInstall.supported, false);
    assert.equal(linuxInstall.installed, false);

    const linuxStatus = await getWatchdogStatus({
      configDir: cfgDir,
      homeDir: fakeHome,
      platform: "linux",
    });
    assert.equal(linuxStatus.supported, false);

    const linuxUninstall = await uninstallWatchdog({
      homeDir: fakeHome,
      platform: "linux",
    });
    assert.equal(linuxUninstall.supported, false);

    // macOS install with bootout + bootstrap
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const macInstall = await installWatchdog({
      cliPath: "/tmp/plugin/dist/cli.js",
      configDir: cfgDir,
      homeDir: fakeHome,
      uid: 501,
      platform: "darwin",
      nodePath: "/opt/homebrew/bin/node",
      runCommand: async (cmd, args) => {
        calls.push({ cmd, args });
        if (args[0] === "bootout") {
          throw new Error("No such process");
        }
        return { stdout: "", stderr: "" };
      },
    });
    assert.equal(macInstall.supported, true);
    assert.equal(macInstall.installed, true);
    assert.equal(macInstall.loaded, true);
    assert.equal(macInstall.label, WATCHDOG_LABEL);
    assert.ok(existsSync(macInstall.plistPath));
    assert.deepEqual(calls, [
      { cmd: "launchctl", args: ["bootout", `gui/501/${WATCHDOG_LABEL}`] },
      { cmd: "launchctl", args: ["bootstrap", "gui/501", macInstall.plistPath] },
    ]);

    // Fallback to `launchctl load -w` if `bootstrap` fails
    const fallbackCalls: Array<{ cmd: string; args: string[] }> = [];
    await installWatchdog({
      cliPath: "/tmp/plugin/dist/cli.js",
      configDir: cfgDir,
      homeDir: fakeHome,
      uid: 501,
      platform: "darwin",
      nodePath: "/opt/homebrew/bin/node",
      runCommand: async (cmd, args) => {
        fallbackCalls.push({ cmd, args });
        if (args[0] === "bootstrap") {
          throw new Error("Bootstrap failed: 5");
        }
        return { stdout: "", stderr: "" };
      },
    });
    assert.deepEqual(fallbackCalls, [
      { cmd: "launchctl", args: ["bootout", `gui/501/${WATCHDOG_LABEL}`] },
      { cmd: "launchctl", args: ["bootstrap", "gui/501", macInstall.plistPath] },
      { cmd: "launchctl", args: ["load", "-w", macInstall.plistPath] },
    ]);

    // Status when loaded
    const loadedStatus = await getWatchdogStatus({
      configDir: cfgDir,
      homeDir: fakeHome,
      uid: 501,
      platform: "darwin",
      runCommand: async () => ({ stdout: "state = waiting", stderr: "" }),
    });
    assert.equal(loadedStatus.supported, true);
    assert.equal(loadedStatus.installed, true);
    assert.equal(loadedStatus.loaded, true);

    // Uninstall removes only our plist and leaves sibling plist intact
    const uninstallCalls: Array<{ cmd: string; args: string[] }> = [];
    const un = await uninstallWatchdog({
      homeDir: fakeHome,
      uid: 501,
      platform: "darwin",
      runCommand: async (cmd, args) => {
        uninstallCalls.push({ cmd, args });
        return { stdout: "", stderr: "" };
      },
    });
    assert.equal(un.supported, true);
    assert.equal(un.uninstalled, true);
    assert.equal(un.removedPlist, true);
    assert.equal(existsSync(macInstall.plistPath), false);
    assert.equal(await readFile(siblingPlist, "utf8"), "<plist>untouched</plist>\n");
    assert.deepEqual(uninstallCalls, [{ cmd: "launchctl", args: ["bootout", `gui/501/${WATCHDOG_LABEL}`] }]);
  });
});
