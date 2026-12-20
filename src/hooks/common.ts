import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface MinimalStateMapping {
  status?: string;
  lastSeenUserHash?: string;
  modelName?: string;
}

export function hashLastUserInput(value: string): string {
  return createHash("sha256").update(value.replace(/\r\n/g, "\n").trim()).digest("hex");
}

export interface MinimalState {
  active?: boolean;
  mappings?: Record<string, MinimalStateMapping>;
}

interface MinimalRuntime {
  port?: number;
  token?: string;
}

export function getHookConfigDir(): string {
  return process.env.AGY_LARK_RELAY_CONFIG_DIR || join(homedir(), ".config", "agy-lark-relay");
}

export function readHookStdin(): Promise<string> {
  return new Promise(resolve => {
    const chunks: Buffer[] = [];
    process.stdin.on("data", chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", () => resolve(""));
  });
}

export function pickHookString(obj: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.length > 0) return val;
  }
  return undefined;
}

export function parseHookInput(rawInput: string): { parsed: Record<string, unknown>; conversationId: string } | undefined {
  if (!rawInput.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawInput);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const obj = parsed as Record<string, unknown>;
  const conversationId = pickHookString(obj, "conversationId", "conversation_id");
  if (!conversationId) return undefined;
  return { parsed: obj, conversationId };
}

export function readActiveHookState(configDir: string): MinimalState | undefined {
  try {
    const state = JSON.parse(readFileSync(join(configDir, "state.json"), "utf8")) as MinimalState;
    if (state.active !== true) return undefined;
    return state;
  } catch {
    return undefined;
  }
}

export async function postToSidecarHook(
  configDir: string,
  path: string,
  payload: unknown,
  timeoutMs = 5000,
): Promise<void> {
  let runtime: MinimalRuntime;
  try {
    runtime = JSON.parse(readFileSync(join(configDir, "runtime.json"), "utf8")) as MinimalRuntime;
  } catch {
    return;
  }
  if (typeof runtime.port !== "number" || typeof runtime.token !== "string") return;

  try {
    const response = await fetch(`http://127.0.0.1:${runtime.port}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${runtime.token}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.ok) {
      await response.body?.cancel().catch(() => undefined);
    }
  } catch {
    // Never block Antigravity turn lifecycle.
  }
}

export function runHookEntrypoint(runner: (raw: string) => Promise<void>): void {
  void (async () => {
    try {
      const raw = await readHookStdin();
      await runner(raw);
    } catch {
      // Best-effort only.
    } finally {
      process.stdout.write("{}\n");
    }
  })();
}
