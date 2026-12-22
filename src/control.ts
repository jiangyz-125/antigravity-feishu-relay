import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage as HttpIncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import type {
  AskQuestionHookPayload,
  PreInvocationHookPayload,
  RuntimeInfo,
  StopHookPayload,
} from "./types.js";

export interface ControlServerHandlers {
  getStatus(): Promise<unknown> | unknown;
  handover(): Promise<unknown>;
  handback(): Promise<unknown>;
  summonDirectory?(): Promise<unknown>;
  reset?(): Promise<unknown>;
  reload(): Promise<unknown>;
  onPreInvocationHook?(payload: PreInvocationHookPayload): Promise<unknown>;
  onStopHook(payload: StopHookPayload): Promise<unknown>;
  onAskQuestionHook(payload: AskQuestionHookPayload): Promise<unknown>;
  log?(message: string): void;
}

export interface ControlServerHandle {
  port: number;
  token: string;
  close(): Promise<void>;
}

const MAX_BODY_BYTES = 256 * 1024;

function safeTokenMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

async function readJsonBody(req: HttpIncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_BODY_BYTES) {
      throw new Error("Request body too large");
    }
    chunks.push(buf);
  }
  if (size === 0) return {};
  return JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

export function loadRuntimeInfoSync(runtimePath: string): RuntimeInfo | undefined {
  try {
    const parsed = JSON.parse(readFileSync(runtimePath, "utf8")) as Partial<RuntimeInfo>;
    if (
      typeof parsed.port === "number" &&
      parsed.port > 0 &&
      parsed.port <= 65535 &&
      typeof parsed.token === "string" &&
      parsed.token.length >= 16 &&
      typeof parsed.pid === "number"
    ) {
      return {
        port: parsed.port,
        token: parsed.token,
        pid: parsed.pid,
        startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
        version: typeof parsed.version === "string" ? parsed.version : "2.7.1",
      };
    }
  } catch {
    // Missing or invalid runtime file.
  }
  return undefined;
}

async function writeRuntimeInfo(runtimePath: string, info: RuntimeInfo): Promise<void> {
  const dir = dirname(runtimePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const tempPath = join(dir, `.runtime.${randomUUID()}.tmp`);
  try {
    await writeFile(tempPath, `${JSON.stringify(info, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    await chmod(tempPath, 0o600);
    await rename(tempPath, runtimePath);
    await chmod(runtimePath, 0o600);
  } finally {
    await rm(tempPath, { force: true }).catch(() => undefined);
  }
}

export async function startControlServer(
  runtimePath: string,
  version: string,
  handlers: ControlServerHandlers,
): Promise<ControlServerHandle> {
  const token = randomBytes(32).toString("hex");
  const server: Server = createServer(async (req, res) => {
    try {
      const authHeader = req.headers.authorization ?? "";
      const provided = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
      if (!provided || !safeTokenMatch(provided, token)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }

      const method = req.method ?? "GET";
      const rawUrl = req.url ?? "/";
      const parsedUrl = new URL(rawUrl, "http://127.0.0.1");
      const path = parsedUrl.pathname;
      const syncMode = parsedUrl.searchParams.get("sync") === "1" || parsedUrl.searchParams.get("sync") === "true";
      const log = handlers.log ?? ((msg: string) => console.error(`[agy-lark-relay] ${msg}`));

      const dispatchHook = async (label: string, invoke: () => Promise<unknown>): Promise<void> => {
        if (syncMode) {
          sendJson(res, 200, await invoke());
          return;
        }
        try {
          void Promise.resolve(invoke()).catch(err => {
            log(`Async ${label} hook failed: ${err instanceof Error ? err.message : String(err)}`);
          });
        } catch (err) {
          log(`Async ${label} hook threw synchronously: ${err instanceof Error ? err.message : String(err)}`);
        }
        sendJson(res, 202, { accepted: true });
      };

      if (method === "GET" && path === "/health") {
        sendJson(res, 200, { ok: true, pid: process.pid });
        return;
      }
      if (method === "GET" && path === "/status") {
        sendJson(res, 200, await handlers.getStatus());
        return;
      }
      if (method === "POST" && path === "/handover") {
        sendJson(res, 200, await handlers.handover());
        return;
      }
      if (method === "POST" && path === "/handback") {
        sendJson(res, 200, await handlers.handback());
        return;
      }
      if (method === "POST" && path === "/ls") {
        if (!handlers.summonDirectory) {
          sendJson(res, 404, { error: "not_found" });
          return;
        }
        sendJson(res, 200, await handlers.summonDirectory());
        return;
      }
      if (method === "POST" && (path === "/control/reset" || path === "/reset")) {
        if (!handlers.reset) {
          sendJson(res, 404, { error: "not_found" });
          return;
        }
        sendJson(res, 200, await handlers.reset());
        return;
      }
      if (method === "POST" && path === "/reload") {
        sendJson(res, 200, await handlers.reload());
        return;
      }
      if (method === "POST" && path === "/hook/pre-invocation") {
        const body = (await readJsonBody(req)) as PreInvocationHookPayload;
        if (!body || typeof body.conversationId !== "string" || !body.conversationId) {
          sendJson(res, 400, { error: "missing conversationId" });
          return;
        }
        await dispatchHook("pre-invocation", () =>
          handlers.onPreInvocationHook ? handlers.onPreInvocationHook(body) : Promise.resolve({ updated: false }),
        );
        return;
      }
      if (method === "POST" && path === "/hook/stop") {
        const body = (await readJsonBody(req)) as StopHookPayload;
        if (!body || typeof body.conversationId !== "string" || !body.conversationId) {
          sendJson(res, 400, { error: "missing conversationId" });
          return;
        }
        await dispatchHook("stop", () => handlers.onStopHook(body));
        return;
      }
      if (method === "POST" && path === "/hook/ask-question") {
        const body = (await readJsonBody(req)) as AskQuestionHookPayload;
        if (!body || typeof body.conversationId !== "string" || !body.conversationId) {
          sendJson(res, 400, { error: "missing conversationId" });
          return;
        }
        await dispatchHook("ask-question", () => handlers.onAskQuestionHook(body));
        return;
      }

      sendJson(res, 404, { error: "not_found" });
    } catch (error) {
      const message = error instanceof Error ? error.message : "internal error";
      sendJson(res, 500, { error: message });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Control server failed to bind a TCP port");
  }

  const runtimeInfo: RuntimeInfo = {
    port: address.port,
    token,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    version,
  };
  await writeRuntimeInfo(runtimePath, runtimeInfo);

  return {
    port: address.port,
    token,
    async close() {
      await new Promise<void>(resolve => server.close(() => resolve()));
      // Only remove runtime.json if it still points to this process.
      const current = loadRuntimeInfoSync(runtimePath);
      if (current?.pid === process.pid && current.port === address.port) {
        await rm(runtimePath, { force: true }).catch(() => undefined);
      }
    },
  };
}

export async function callControlApi<T>(
  runtimePath: string,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  timeoutMs = 15_000,
): Promise<T> {
  const runtime = loadRuntimeInfoSync(runtimePath);
  if (!runtime) {
    throw new Error("Sidecar is not running (missing runtime.json)");
  }
  const response = await fetch(`http://127.0.0.1:${runtime.port}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${runtime.token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  const parsed = text ? (JSON.parse(text) as unknown) : {};
  if (!response.ok) {
    const errMsg =
      parsed && typeof parsed === "object" && "error" in parsed && typeof parsed.error === "string"
        ? parsed.error
        : `HTTP ${response.status}`;
    throw new Error(errMsg);
  }
  return parsed as T;
}
