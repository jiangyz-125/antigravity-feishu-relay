---
name: handback
description: Turn off Feishu/Lark relay, grey out live cards in place, and hand conversations back to the Antigravity desktop app.
---

# Handback to Antigravity Desktop

Disable Feishu/Lark relay notifications, patch the directory card and active live status cards to grey in place, and silence desktop turns until `/handover`, `/on`, or a Feishu message wakes relay mode up again.

## Steps

1. Run the relay CLI to trigger handback via the running sidecar:
   ```bash
   node "$HOME/.gemini/config/plugins/agy-lark-relay/dist/cli.js" handback
   ```
2. Report the result concisely to the user confirming that relay mode is now off and cards were updated in place.
