import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { installPluginFiles, parseFlags, uninstallPluginFiles } from "../src/cli.js";
import { parseEnvContent, saveEnvValues } from "../src/config.js";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST_CLI_PATH = join(REPO_ROOT, "dist", "cli.js");

function runProcessWithStdin(
  command: string,
  args: string[],
  options: { stdinText?: string; env?: NodeJS.ProcessEnv; cwd?: string } = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      stdout += chunk;
    });
    child.stderr.on("data", chunk => {
      stderr += chunk;
    });
    child.on("error", rejectPromise);
    child.on("close", code => resolvePromise({ code, stdout, stderr }));
    if (options.stdinText !== undefined) {
      child.stdin.write(options.stdinText);
    }
    child.stdin.end();
  });
}

describe("CLI plugin installer and uninstaller", () => {
  let rootDir = "";

  before(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "agy-lark-relay-cli-"));
  });

  after(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  it("installs a self-contained v2 plugin that passes `agy plugin validate --strict` and uninstalls cleanly", async () => {
    const pluginDir = join(rootDir, "plugin-out");
    const configDir = join(rootDir, "config-out");

    await installPluginFiles({ pluginDir });

    assert.ok(existsSync(join(pluginDir, "plugin.json")));
    assert.ok(existsSync(join(pluginDir, "assets", "logo.svg")));
    assert.ok(existsSync(join(pluginDir, "hooks.json")));
    assert.ok(existsSync(join(pluginDir, "sidecars", "relay", "sidecar.json")));
    assert.ok(existsSync(join(pluginDir, "skills", "handover", "SKILL.md")));
    assert.ok(existsSync(join(pluginDir, "skills", "handback", "SKILL.md")));
    assert.ok(existsSync(join(pluginDir, "dist", "sidecar.js")));
    assert.ok(existsSync(join(pluginDir, "dist", "hooks", "pre-invocation.js")));
    assert.ok(existsSync(join(pluginDir, "dist", "hooks", "stop.js")));
    assert.ok(existsSync(join(pluginDir, "dist", "hooks", "ask-question.js")));
    assert.ok(existsSync(join(pluginDir, "node_modules", "@larksuiteoapi", "node-sdk", "package.json")));

    const hooksJson = JSON.parse(await readFile(join(pluginDir, "hooks.json"), "utf8")) as {
      "agy-lark-relay": { PreInvocation?: unknown[]; Stop?: unknown[]; PreToolUse?: unknown[] };
    };
    assert.equal(hooksJson["agy-lark-relay"].PreInvocation?.length, 1);
    assert.equal(hooksJson["agy-lark-relay"].Stop?.length, 1);
    assert.equal(hooksJson["agy-lark-relay"].PreToolUse?.length, 1);

    const sidecarJson = JSON.parse(await readFile(join(pluginDir, "sidecars", "relay", "sidecar.json"), "utf8"));
    assert.equal(sidecarJson.restart_policy, "always");
    assert.equal("arguments" in sidecarJson, false);
    assert.equal("agent_permissions" in sidecarJson, false);

    try {
      const { stdout } = await execFileAsync("agy", ["plugin", "validate", "--strict", pluginDir], { timeout: 15_000 });
      assert.match(stdout, /Validation passed/);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT") throw error;
    }

    // Re-installing over an existing plugin directory swaps atomically with no leftover temp/backup siblings.
    await installPluginFiles({ pluginDir });
    const siblings = await readdir(rootDir);
    assert.equal(siblings.some(name => name.includes(".tmp-") || name.includes(".bak-")), false);
    const reinstalledSidecar = JSON.parse(await readFile(join(pluginDir, "sidecars", "relay", "sidecar.json"), "utf8"));
    assert.equal(reinstalledSidecar.args[0], join(pluginDir, "dist", "sidecar.js"));

    await uninstallPluginFiles({ pluginDir, configDir, purgeConfig: true });
    assert.equal(existsSync(pluginDir), false);
    assert.equal(existsSync(configDir), false);
  });

  it("executes cleanly when invoked through a bin symlink (npx / npm install -g layout)", async () => {
    const binDir = join(rootDir, "symlink-test", ".bin");
    const binLink = join(binDir, "agy-lark-relay");
    await mkdir(binDir, { recursive: true });
    await symlink(DIST_CLI_PATH, binLink);

    const { stdout } = await execFileAsync(binLink, ["--help"], {
      timeout: 15_000,
      env: { ...process.env, HOME: join(rootDir, "symlink-test") },
    });
    assert.match(stdout, /agy-lark-relay v/);
    assert.match(stdout, /Usage:/);
    assert.match(stdout, /--app-id/);
  });

  it("parses space-separated and equals-separated CLI flags and installs non-interactively", async () => {
    const parsed = parseFlags([
      "install",
      "--non-interactive",
      "--skip-verify",
      "--skip-wait",
      "--app-id",
      "cli_flagtest123",
      "--app-secret=secret_value_abc",
      "--domain",
      "lark",
      "--default-model=gemini-pro",
      "--allowed-open-ids",
      "ou_owner1,ou_owner2",
      "--relay-chat-id=oc_chat999",
    ]);
    assert.equal(parsed.command, "install");
    assert.equal(parsed.flags.get("non-interactive"), true);
    assert.equal(parsed.flags.get("app-id"), "cli_flagtest123");
    assert.equal(parsed.flags.get("app-secret"), "secret_value_abc");
    assert.equal(parsed.flags.get("domain"), "lark");
    assert.equal(parsed.flags.get("default-model"), "gemini-pro");
    assert.equal(parsed.flags.get("allowed-open-ids"), "ou_owner1,ou_owner2");
    assert.equal(parsed.flags.get("relay-chat-id"), "oc_chat999");

    const fakeHome = join(rootDir, "flag-install-home");
    const pluginDir = join(fakeHome, ".gemini", "config", "plugins", "agy-lark-relay");
    const configDir = join(fakeHome, ".config", "agy-lark-relay");

    const res = await runProcessWithStdin(
      process.execPath,
      [
        DIST_CLI_PATH,
        "install",
        "--non-interactive",
        "--skip-verify",
        "--skip-wait",
        "--app-id",
        "cli_flagtest123",
        "--app-secret",
        "secret_flag_xyz",
        "--domain",
        "lark",
        "--plugin-dir",
        pluginDir,
        "--config-dir",
        configDir,
      ],
      { env: { ...process.env, HOME: fakeHome } },
    );

    assert.equal(res.code, 0, res.stderr);
    assert.ok(existsSync(join(pluginDir, "plugin.json")));
    const envRaw = await readFile(join(configDir, ".env"), "utf8");
    const env = parseEnvContent(envRaw);
    assert.equal(env.FEISHU_APP_ID, "cli_flagtest123");
    assert.equal(env.FEISHU_APP_SECRET, "secret_flag_xyz");
    assert.equal(env.FEISHU_DOMAIN, "lark");
  });

  it("fresh interactive install asks only 3 questions and writes 0600 .env inside 0700 config dir", async () => {
    const fakeHome = join(rootDir, "interactive-fresh-home");
    const pluginDir = join(fakeHome, ".gemini", "config", "plugins", "agy-lark-relay");
    const configDir = join(fakeHome, ".config", "agy-lark-relay");

    const res = await runProcessWithStdin(
      process.execPath,
      [
        DIST_CLI_PATH,
        "install",
        "--skip-verify",
        "--skip-wait",
        "--plugin-dir",
        pluginDir,
        "--config-dir",
        configDir,
      ],
      {
        stdinText: "feishu\ncli_fresh123456\nmy_fresh_secret\n",
        env: { ...process.env, HOME: fakeHome },
      },
    );

    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /Platform \[feishu\/lark\] \(feishu\): /);
    assert.match(res.stdout, /App ID \(cli_\.\.\.\): /);
    assert.match(res.stdout, /App Secret: /);
    assert.doesNotMatch(res.stdout, /Allowed owner Open ID/i);
    assert.doesNotMatch(res.stdout, /Relay Chat ID/i);

    const dirStat = await stat(configDir);
    assert.equal(dirStat.mode & 0o777, 0o700);
    const envPath = join(configDir, ".env");
    const envStat = await stat(envPath);
    assert.equal(envStat.mode & 0o777, 0o600);

    const env = parseEnvContent(await readFile(envPath, "utf8"));
    assert.equal(env.FEISHU_APP_ID, "cli_fresh123456");
    assert.equal(env.FEISHU_APP_SECRET, "my_fresh_secret");
    assert.equal(env.FEISHU_DOMAIN, "feishu");
    assert.equal(env.ALLOWED_OPEN_IDS, "");
    assert.equal(env.RELAY_CHAT_ID, "");
  });

  it("quotes node paths containing spaces in hooks.json while preserving unquoted command in sidecar.json", async () => {
    const pluginDir = join(rootDir, "spaces-plugin");
    const spacedNodePath = "/tmp/my node/node";

    await installPluginFiles({ pluginDir, nodePath: spacedNodePath });

    const hooksJson = JSON.parse(await readFile(join(pluginDir, "hooks.json"), "utf8")) as {
      "agy-lark-relay": {
        PreInvocation: Array<{ command: string }>;
        Stop: Array<{ command: string }>;
        PreToolUse: Array<{ hooks: Array<{ command: string }> }>;
      };
    };
    assert.equal(hooksJson["agy-lark-relay"].PreInvocation[0].command, `"/tmp/my node/node" dist/hooks/pre-invocation.js`);
    assert.equal(hooksJson["agy-lark-relay"].Stop[0].command, `"/tmp/my node/node" dist/hooks/stop.js`);
    assert.equal(
      hooksJson["agy-lark-relay"].PreToolUse[0].hooks[0].command,
      `"/tmp/my node/node" dist/hooks/ask-question.js`,
    );

    const sidecarJson = JSON.parse(await readFile(join(pluginDir, "sidecars", "relay", "sidecar.json"), "utf8")) as {
      command: string;
    };
    assert.equal(sidecarJson.command, spacedNodePath);
  });

  it("rejects invalid App ID without corrupting an existing .env", async () => {
    const fakeHome = join(rootDir, "invalid-appid-home");
    const pluginDir = join(fakeHome, ".gemini", "config", "plugins", "agy-lark-relay");
    const configDir = join(fakeHome, ".config", "agy-lark-relay");
    const envPath = join(configDir, ".env");

    await saveEnvValues(envPath, {
      FEISHU_APP_ID: "cli_existing999",
      FEISHU_APP_SECRET: "existing_secret_value",
      FEISHU_DOMAIN: "feishu",
      ALLOWED_OPEN_IDS: "ou_keepme123",
      RELAY_CHAT_ID: "oc_keepchat456",
    });
    const beforeContent = await readFile(envPath, "utf8");

    const res = await runProcessWithStdin(
      process.execPath,
      [
        DIST_CLI_PATH,
        "install",
        "--non-interactive",
        "--skip-verify",
        "--skip-wait",
        "--app-id",
        "not_a_valid_id",
        "--app-secret",
        "bad_secret",
        "--plugin-dir",
        pluginDir,
        "--config-dir",
        configDir,
      ],
      { env: { ...process.env, HOME: fakeHome } },
    );

    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /Invalid or missing FEISHU_APP_ID/);
    const afterContent = await readFile(envPath, "utf8");
    assert.equal(afterContent, beforeContent);
  });

  it("parses watchdog subcommand flags cleanly", () => {
    const parsed = parseFlags(["watchdog", "tick", "--json", "--config-dir", "/tmp/wd-cfg", "--app-path=/Applications/Antigravity.app"]);
    assert.equal(parsed.command, "watchdog");
    assert.equal(parsed.subcommand, "tick");
    assert.equal(parsed.flags.get("json"), true);
    assert.equal(parsed.flags.get("config-dir"), "/tmp/wd-cfg");
    assert.equal(parsed.flags.get("app-path"), "/Applications/Antigravity.app");
  });
});
