import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AgyConversation, PinnedConversation } from "./types.js";

const execFileAsync = promisify(execFile);

export interface CreateConversationOptions {
  prompt: string;
  title?: string;
  model?: string;
}

export interface AgyClientOptions {
  lsAddress?: string;
  csrfToken?: string;
  agentapiBin?: string;
  fetchImpl?: typeof fetch;
  sendMessageImpl?: (conversationId: string, content: string) => Promise<void>;
}

export interface AgyClient {
  listConversations(): Promise<AgyConversation[]>;
  listPinnedConversations(): Promise<PinnedConversation[]>;
  getConversation(conversationId: string): Promise<AgyConversation | undefined>;
  countActiveChildConversations?(parentConversationId: string): Promise<number>;
  createConversation(options: CreateConversationOptions): Promise<AgyConversation>;
  sendUserMessage(conversationId: string, content: string): Promise<void>;
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

export function isConversationRunning(runState: unknown): boolean {
  if (typeof runState !== "string" || !runState) return false;
  const upper = runState.toUpperCase();
  if (
    upper.includes("IDLE") ||
    upper.includes("DONE") ||
    upper.includes("COMPLETED") ||
    upper.includes("STOPPED") ||
    upper.includes("FAILED") ||
    upper.includes("CANCELED") ||
    upper.includes("CANCELLED")
  ) {
    return false;
  }
  return (
    upper.includes("RUNNING") ||
    upper.includes("IN_PROGRESS") ||
    upper.includes("EXECUTING") ||
    upper.includes("ACTIVE") ||
    upper.includes("PENDING") ||
    upper.includes("CANCELLING") ||
    upper.includes("WAITING_FOR_DEPENDENTS")
  );
}

export function parseConversation(raw: unknown): AgyConversation | undefined {
  const obj = asObject(raw);
  const annotations = asObject(obj.annotations);
  const state = asObject(obj.state);
  const metadata = asObject(obj.metadata);
  const conversationId =
    (typeof obj.id === "string" && obj.id) ||
    (typeof obj.conversationId === "string" && obj.conversationId) ||
    (typeof obj.conversation_id === "string" && obj.conversation_id) ||
    (typeof metadata.conversationId === "string" && metadata.conversationId) ||
    (typeof metadata.id === "string" && metadata.id);
  if (!conversationId) return undefined;

  const pinned = annotations.pinned === true || obj.pinned === true;
  const archived = annotations.archived === true || obj.archived === true;
  const summary = typeof state.summary === "string" && state.summary.trim() ? state.summary.trim() : undefined;
  const titleCandidate =
    (typeof annotations.title === "string" && annotations.title.trim()) ||
    summary ||
    (typeof obj.title === "string" && obj.title.trim()) ||
    conversationId.slice(0, 8);
  const runState =
    typeof state.runState === "string"
      ? state.runState
      : typeof state.run_state === "string"
        ? state.run_state
        : undefined;
  const updateTime =
    typeof state.updateTime === "string"
      ? state.updateTime
      : typeof state.update_time === "string"
        ? state.update_time
        : typeof metadata.createTime === "string"
          ? metadata.createTime
          : undefined;
  const projectId =
    typeof metadata.projectId === "string"
      ? metadata.projectId
      : typeof metadata.project_id === "string"
        ? metadata.project_id
        : undefined;

  return {
    conversationId,
    title: titleCandidate,
    running: isConversationRunning(runState),
    runState,
    updateTime,
    projectId,
    pinned,
    archived,
    summary,
  };
}

function sortByUpdateTimeDesc(conversations: AgyConversation[]): AgyConversation[] {
  return conversations.slice().sort((a, b) => {
    const ta = a.updateTime ? Date.parse(a.updateTime) : 0;
    const tb = b.updateTime ? Date.parse(b.updateTime) : 0;
    return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
  });
}

export function createAgyClient(options: AgyClientOptions = {}): AgyClient {
  const fetchImpl = options.fetchImpl ?? fetch;

  function requireRpcEndpoint(): { baseUrl: string; csrfToken: string } {
    const lsAddress = options.lsAddress ?? process.env.ANTIGRAVITY_LS_ADDRESS;
    const csrfToken = options.csrfToken ?? process.env.ANTIGRAVITY_CSRF_TOKEN;
    if (!lsAddress || !csrfToken) {
      throw new Error("Missing ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN environment variables");
    }
    const baseUrl =
      lsAddress.startsWith("http://") || lsAddress.startsWith("https://")
        ? lsAddress
        : `http://${lsAddress}`;
    return { baseUrl: baseUrl.replace(/\/+$/, ""), csrfToken };
  }

  async function callRpc(method: string, body: Record<string, unknown>): Promise<Response> {
    const { baseUrl, csrfToken } = requireRpcEndpoint();
    return fetchImpl(`${baseUrl}/product.v1.ConversationService/${method}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrfToken,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(45_000),
    });
  }

  async function listConversations(): Promise<AgyConversation[]> {
    const all: AgyConversation[] = [];
    const seen = new Set<string>();
    let pageToken: string | undefined;

    for (let page = 0; page < 10; page++) {
      const body: Record<string, unknown> = {
        pageSize: 100,
        includeArchived: false,
      };
      if (pageToken) body.pageToken = pageToken;

      const response = await callRpc("ListConversations", body);
      if (!response.ok) {
        throw new Error(`ListConversations RPC failed with HTTP ${response.status}`);
      }

      const data = asObject(await response.json());
      const items = Array.isArray(data.conversations)
        ? data.conversations
        : Array.isArray(data.items)
          ? data.items
          : [];

      for (const item of items) {
        const parsed = parseConversation(item);
        if (!parsed || parsed.archived) continue;
        if (seen.has(parsed.conversationId)) continue;
        seen.add(parsed.conversationId);
        all.push(parsed);
      }

      const nextToken =
        typeof data.nextPageToken === "string"
          ? data.nextPageToken
          : typeof data.next_page_token === "string"
            ? data.next_page_token
            : undefined;
      if (!nextToken) break;
      pageToken = nextToken;
    }

    return sortByUpdateTimeDesc(all);
  }

  async function listPinnedConversations(): Promise<PinnedConversation[]> {
    const all = await listConversations();
    return all.filter(c => c.pinned && !c.archived);
  }

  async function getConversation(conversationId: string): Promise<AgyConversation | undefined> {
    const response = await callRpc("GetConversation", { conversationId });
    if (response.status === 404) return undefined;
    if (!response.ok) {
      throw new Error(`GetConversation RPC failed with HTTP ${response.status}`);
    }
    const raw = await response.json();
    const obj = asObject(raw);
    return parseConversation(obj.conversation ?? obj);
  }

  async function countActiveChildConversations(parentConversationId: string): Promise<number> {
    const response = await callRpc("ListConversations", {
      pageSize: 20,
      includeArchived: false,
      parentConversationId,
    });
    if (response.status === 404) return 0;
    if (!response.ok) {
      throw new Error(`ListConversations (children) RPC failed with HTTP ${response.status}`);
    }
    const data = asObject(await response.json());
    const items = Array.isArray(data.conversations)
      ? data.conversations
      : Array.isArray(data.items)
        ? data.items
        : [];
    const seen = new Set<string>();
    let activeCount = 0;
    for (const item of items) {
      const parsed = parseConversation(item);
      if (!parsed || parsed.archived) continue;
      if (parsed.conversationId === parentConversationId || seen.has(parsed.conversationId)) continue;
      seen.add(parsed.conversationId);
      if (isConversationRunning(parsed.runState)) {
        activeCount++;
      }
    }
    return activeCount;
  }

  async function createConversation(createOpts: CreateConversationOptions): Promise<AgyConversation> {
    const body: Record<string, unknown> = {
      prompt: [{ text: createOpts.prompt }],
    };
    if (createOpts.title?.trim()) {
      body.title = createOpts.title.trim();
    }
    if (createOpts.model?.trim()) {
      body.model = createOpts.model.trim();
    }

    const response = await callRpc("CreateConversation", body);
    if (!response.ok) {
      throw new Error(`CreateConversation RPC failed with HTTP ${response.status}`);
    }
    const raw = await response.json();
    const obj = asObject(raw);
    const parsed = parseConversation(obj.conversation ?? obj);
    if (!parsed) {
      throw new Error("CreateConversation RPC did not return a valid conversation object");
    }
    return parsed;
  }

  async function sendUserMessage(conversationId: string, content: string): Promise<void> {
    if (options.sendMessageImpl) {
      await options.sendMessageImpl(conversationId, content);
      return;
    }
    const bin = options.agentapiBin ?? process.env.AGY_AGENTAPI_BIN ?? "agentapi";
    await execFileAsync(bin, ["send-message", "--as-user", conversationId, content], {
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
    });
  }

  return {
    listConversations,
    listPinnedConversations,
    getConversation,
    countActiveChildConversations,
    createConversation,
    sendUserMessage,
  };
}
