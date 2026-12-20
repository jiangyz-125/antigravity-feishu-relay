---
name: handover
description: Hand over Antigravity conversations to your 1v1 Feishu/Lark relay chat and refresh the pinned directory card.
---

# Handover to Feishu / Lark

Activate bidirectional relay between Antigravity and your 1v1 Feishu/Lark bot chat (auto-opening and pinning live status cards for all pinned conversations and updating the pinned directory card in place without spamming Threads).

## Steps

1. Run the relay CLI to trigger handover via the running sidecar:
   ```bash
   node "$HOME/.gemini/config/plugins/agy-lark-relay/dist/cli.js" handover
   ```
2. Report the result concisely to the user (global relay active, pinned directory card synced, or whether 1v1 pairing/configuration is still required).
