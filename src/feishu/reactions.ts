import type { FeishuGateway } from "../types.js";
import { messageIdPattern } from "./wire.js";

export const REACTION_RECEIVED = "Get";
export const REACTION_WORKING = "OnIt";
export const REACTION_DONE = "DONE";
export const REACTION_FAILED = "CrossMark";

export type ReactionOutcome = "completed" | "failed" | "cancelled";

interface ReactionState {
  tail?: Promise<void>;
  received: boolean;
  working: boolean;
  finishing?: boolean;
  workingReactionId?: string;
}

export class ReactionTracker {
  private readonly active = new Map<string, ReactionState>();
  private readonly terminal = new Set<string>();

  constructor(
    private readonly gateway: Pick<FeishuGateway, "addReaction" | "removeReaction">,
    private readonly log?: (message: string) => void,
  ) {}

  received(messageId: string): Promise<void> {
    if (this.active.get(messageId)?.finishing) return Promise.resolve();
    return this.enqueue(messageId, async state => {
      if (state.received || state.finishing) return;
      state.received = true;
      await this.bestEffort("add received reaction", () => this.gateway.addReaction(messageId, REACTION_RECEIVED));
    });
  }

  working(messageId: string): Promise<void> {
    if (this.active.get(messageId)?.finishing) return Promise.resolve();
    return this.enqueue(messageId, async state => {
      if (state.working || state.finishing) return;
      state.working = true;
      state.workingReactionId = await this.bestEffort("add working reaction", () =>
        this.gateway.addReaction(messageId, REACTION_WORKING),
      );
    });
  }

  finished(messageId: string, outcome: ReactionOutcome): Promise<void> {
    if (!messageIdPattern.test(messageId) || this.terminal.has(messageId)) {
      return Promise.resolve();
    }
    const existing = this.active.get(messageId);
    if (existing?.finishing) {
      return existing.tail ?? Promise.resolve();
    }
    const state = existing ?? { received: false, working: false };
    state.finishing = true;
    this.active.set(messageId, state);
    return this.enqueue(messageId, async current => {
      this.terminal.add(messageId);
      const workingReactionId = current.workingReactionId;
      current.workingReactionId = undefined;
      if (workingReactionId) {
        await this.bestEffort("remove working reaction", () =>
          this.gateway.removeReaction(messageId, workingReactionId),
        );
      }
      const emoji = outcome === "completed" ? REACTION_DONE : REACTION_FAILED;
      await this.bestEffort("add final reaction", () => this.gateway.addReaction(messageId, emoji));
    });
  }

  async waitForIdle(): Promise<void> {
    for (let pending = this.pending(); pending.length > 0; pending = this.pending()) {
      await Promise.all(pending);
    }
  }

  private pending(): Promise<void>[] {
    return [...this.active.values()].flatMap(({ tail }) => (tail ? [tail] : []));
  }

  private enqueue(messageId: string, operation: (state: ReactionState) => Promise<void>): Promise<void> {
    if (!messageIdPattern.test(messageId) || this.terminal.has(messageId)) {
      return Promise.resolve();
    }
    const state = this.active.get(messageId) ?? { received: false, working: false };
    this.active.set(messageId, state);
    const tail = (state.tail ?? Promise.resolve())
      .then(async () => {
        if (!this.terminal.has(messageId)) await operation(state);
      })
      .finally(() => {
        if (state.tail !== tail) return;
        state.tail = undefined;
        if (this.terminal.has(messageId)) {
          this.active.delete(messageId);
          if (this.terminal.size > 4096) {
            const oldest = this.terminal.values().next().value;
            if (oldest) this.terminal.delete(oldest);
          }
        }
      });
    state.tail = tail;
    return tail;
  }

  private async bestEffort<T>(operation: string, request: () => Promise<T> | undefined): Promise<T | undefined> {
    try {
      return await request();
    } catch {
      try {
        this.log?.(`Feishu reaction operation failed: ${operation}`);
      } catch {
        // Reactions stay best-effort.
      }
      return undefined;
    }
  }
}
