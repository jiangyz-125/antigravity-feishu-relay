<div align="center">

# antigravity-feishu-relay (`agy-lark-relay`)

**Control your live Google Antigravity 2.0 Desktop sessions from a 1v1 Feishu / Lark bot chat.**

[![CI](https://github.com/jiangyz-125/antigravity-feishu-relay/actions/workflows/ci.yml/badge.svg)](https://github.com/jiangyz-125/antigravity-feishu-relay/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Antigravity](https://img.shields.io/badge/Antigravity-2.0%20Plugin-6E56CF)](#)

**English** · [简体中文](./README.zh-CN.md)

<img src="./docs/assets/demo.gif" alt="agy-lark-relay demo" width="840" />

<sub><a href="./docs/assets/demo.mp4">Full-res MP4 (1280×720, 30fps)</a></sub>

</div>

## Why

- **Real Desktop sessions, not a separate bot** — thread replies inject directly into your live Antigravity conversations; desktop turns and images mirror back.
- **1v1 chat, zero admin approval** — runs in bot DM with 10 auto-approved scopes ([`docs/feishu-permissions.json`](./docs/feishu-permissions.json)); no group chat or `im:message.group_msg`.
- **1:1 Pin drawer sync** — pinned Desktop conversations auto-pin to Feishu's Pin list for 1-click thread jumping.
- **Live state & subagents** — 1-line status cards show `Running`, `等子任务 (N)`, `Idle`, model, and effort, with bidirectional native images.
- **Local-only** — native Antigravity plugin (Sidecar + Skills + Hooks) over official WebSocket Long Connection; zero relay server.

<table>
  <tr>
    <td align="center" width="33%"><img src="./docs/assets/card-directory.png" alt="Directory card" /><br /><sub><b>Directory Card</b> — all sessions in one pinned card</sub></td>
    <td align="center" width="33%"><img src="./docs/assets/card-pin-jump.png" alt="Pin drawer sync" /><br /><sub><b>1:1 Pin Sync</b> — Desktop Pinned ↔ Feishu Pin</sub></td>
    <td align="center" width="33%"><img src="./docs/assets/card-live-thread.png" alt="Live status card and thread" /><br /><sub><b>Rich Threads</b> — subagents, code & native images</sub></td>
  </tr>
</table>

## Quick Start

Requires macOS / Linux, **Node.js >= 20**, **Antigravity 2.0**, and a Feishu or Lark account.

1. **Create a bot (2 min)** — Open [Feishu](https://open.feishu.cn/app) or [Lark](https://open.larksuite.com/app) Console → create app → enable **Bot** → batch-import [`docs/feishu-permissions.json`](./docs/feishu-permissions.json) → under **Events & Callbacks**, pick **Long Connection (WebSocket)** and add event `im.message.receive_v1` + callback `card.action.trigger` → publish to yourself → copy **App ID** & **App Secret**.
2. **Install** — Antigravity auto-starts the bundled sidecar (pass `--domain lark` for international Lark):
   ```bash
   git clone https://github.com/jiangyz-125/antigravity-feishu-relay.git && cd antigravity-feishu-relay && npm i && npm run build && node dist/cli.js install
   ```
3. **Pair** — Send `/ls` in your bot's 1v1 chat to auto-pair and pin the directory card. Reply inside any card thread to continue that session, or message the main box to start a new one.

## Commands

| Where | Command | Action |
| --- | --- | --- |
| Feishu 1v1 | `/ls` | Send or refresh the pinned directory card |
| Feishu 1v1 | `/on` · `/off` | Enable or pause relay (greys out cards in place) |
| Feishu 1v1 | `/status` · `/reset` | Check health, or rebuild cards after clearing chat history |
| Antigravity | `/handover` · `/handback` | Toggle relay from Desktop |
| Terminal | `agy-lark-relay status` · `watchdog install` · `uninstall --purge-config` | Check status, install macOS crash watchdog, or remove plugin and config |

## How It Works

```text
Feishu / Lark 1v1 ◄── WebSocket + HTTPS ──► Local Sidecar (Node.js) ◄── 127.0.0.1 RPC / Hooks ──► Antigravity 2.0
```

Async hooks (`PreInvocation`, `Stop`, `ask_question`, `< 5ms` HTTP 202), tail-read `.jsonl` sync (`< 5ms` on 30 MB+ logs), and 30s self-healing reconciliation across sleep or network switches.

<details>
<summary><strong>Configuration &amp; Security</strong></summary>

Config lives at `~/.config/agy-lark-relay/.env` (`0600`): `FEISHU_APP_ID`, `FEISHU_APP_SECRET`, `FEISHU_DOMAIN` (`feishu` | `lark`), `ALLOWED_OPEN_IDS` (auto-filled), `RELAY_CHAT_ID` (auto-filled), and optional `DEFAULT_MODEL`.

- Control API binds strictly to `127.0.0.1` with a per-run 256-bit random bearer token (`timingSafeEqual`).
- Every inbound event checks `app_id`, `ALLOWED_OPEN_IDS`, and `RELAY_CHAT_ID`; images are magic-byte and size validated.

</details>

<details>
<summary><strong>FAQ</strong></summary>

- **Cleared chat history?** Send `/reset` in Feishu or run `agy-lark-relay reset`.
- **Mac sleep or Wi-Fi switch?** WebSocket auto-reconnects; the 30s sync backfills missed turns and card states.
- **No `im:message.group_msg`?** Correct — 1v1 mode only uses the 10 standard scopes in `docs/feishu-permissions.json`.

</details>

<details>
<summary><strong>Development</strong></summary>

```bash
npm install && npm run typecheck && npm run build && npm test
```

Release notes: [CHANGELOG.md](./CHANGELOG.md)

</details>

## License

[MIT](./LICENSE)
