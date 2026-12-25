# Changelog

All notable changes to `agy-lark-relay` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [2.7.4]

### Added
- **macOS LaunchAgent Crash Watchdog (`watchdog install|uninstall|status|tick`)**: Optional active-gated LaunchAgent (`com.agy-lark-relay.watchdog`, 30 s `StartInterval`, `Aqua` session) that silently checks whether Antigravity Desktop is running only while handover is `ON`, relaunches it in the background (`open -g -a`) with a 90 s cooldown and a 3-launches/10 min circuit breaker, and performs zero disk writes on healthy or inactive ticks.
- **Post-Crash Sidecar Recovery Notification**: On the first Feishu WebSocket connection after a watchdog relaunch (within 15 min), the sidecar atomically consumes the one-shot recovery marker, notifies the paired 1v1 chat once, and triggers an immediate pinned/directory card sync.

### Fixed
- **Feishu DLP Content-Audit (`code 230028`) Fallback & Unblock**: When Feishu rejects a mirrored thread card with content-audit error `code 230028` (e.g., `contain sensitive data: EMAIL_ADDRESS`), `syncTranscriptEntries` now retries once with sensitive patterns masked (`[邮箱已脱敏]`, `[号码已脱敏]`, `[证件号已脱敏]`), falls back to a safe notice card if still blocked, and advances the sync cursor so periodic 30 s backfill never loops indefinitely while preserving retries for transient network errors.

---

## [2.7.3]

### Fixed
- **Instant & Idempotent Directory Toggle Button**: Added explicit `target: "on" | "off"` callback payloads to the directory card's `▶ 开启交接` / `⏸ 关闭交接` button (while remaining backwards-compatible with legacy cards) so rapid double-clicks on `▶ 开启交接` stay idempotently ON and can never accidentally trigger `handback()`.
- **Sub-300ms Card Callback & Background Live-Card Sweep**: Decoupled `toggle_relay` card callbacks from live-card patching so the directory card flips state immediately inside the Feishu callback deadline (never falling back to `"正在处理中..."`), while running live-card reconciliation and grey-out sweeps asynchronously with bounded concurrency (4) and monotonic generation guards that abort stale sweeps on rapid ON/OFF flips.

---

## [2.7.2]

### Added
- **Desktop `@[Quote]` & Mention Rendering**: Parses desktop mentions (`@[Quote]`, `@[/path/file.md:L1]` text blocks, and `@[/path/file.ext]` files) from `<ADDITIONAL_METADATA>` and renders them in Feishu as clean Markdown blockquotes (`> ...`, `> 📄 \`file:L1\`：...`) or inline file badges (`📎 \`file.ext\``) with adaptive per-quote length limits (110 / 60 / 40 chars), fence/heading cleanup, and a safe fallback when metadata is absent.
- **Expanded Quote Character Budget**: Raises the desktop user message cap from 800 to 1,600 chars when quotes are expanded so multi-quote interleaved replies preserve the user's own prose, while keeping loopback deduplication fingerprints anchored to raw `<USER_REQUEST>` text.

### Fixed
- Stripped Markdown blockquote lines from `buildDesktopUserCard()` notification summaries (`config.summary`) so mobile push previews highlight the user's own reply instead of quoted context, falling back to full text for quote-only messages.

---

## [2.7.1]

### Added
- **Background Shell Task Status Detection**: Detects active background shell/command tasks from the last 256 KB of `transcript.jsonl` (cached by file size/mtime for sub-millisecond idle polls) so conversations waiting on background tasks accurately display `🔵 等后台任务` (or `🔵 等后台任务 (N)` / `🔵 等子任务 (N) · 后台 (M)`) instead of flipping prematurely to `🟢 空闲`.
- **LS Restart & Stale-Task Guards**: Persists `lastLsAddress` and `lsSessionStartedAt` across Sidecar restarts to invalidate pre-restart tasks immediately when Antigravity Desktop restarts, while excluding stale zombie tasks (> 6 h old with inactive task logs), cancelled/killed tasks, expired timers, and server-restart barriers.

### Fixed
- Prevented `Stop` hooks from flipping live cards to `idle` or prematurely consuming `pendingMessageIds` while a background command task is still running.

---

## [2.7.0]

### Changed
- **Native Fetch Transport (`undici`)**: Switched Axios JSON API calls to the native Node `fetch` adapter for healthy persistent TLS connection pooling while keeping multipart uploads and media streams on the Node `http` adapter.
- **Tiered Timeout & Retry Budgets**: Tuned per-operation timeouts and retry caps (fast 6 s timeout with zero retries for emoji reactions, 10 s / 1 retry for card patches, 12 s / 3 retries for critical message delivery, 20 s for media transfers).
- **Zero-Churn Card Sync**: Removed volatile relative-time fields from directory fingerprints and switched background sync to a lightweight 30-second cadence so idle ticks trigger zero redundant Feishu API patch calls.
- **Strict Live-Card Self-Healing**: Persisted rendered live-card content hashes so stale cards heal automatically on the next tick without unnecessary re-patches.

---

## [2.6.2]

### Added
- **Active Subagent Status Awareness**: Live status cards now distinguish when a conversation is waiting on background subagents (`🔵 等子任务 (N)`), keeping status indicators accurate during multi-agent delegation.
- **Rendered-Card Hash Self-Healing**: Automatically detects and repairs live or directory cards whose last rendered state diverged due to transient network errors.

### Changed
- Tightened periodic lightweight sync and improved state persistence for rendered card hashes.

---

## [2.6.1]

### Changed
- **P0 / P2 Decoupling**: Decoupled critical user-facing message replies (P0) from best-effort card patches and reactions (P2) so transient patch or reaction errors never delay or block AI responses.
- **Hook Failure Isolation**: Isolated `PreInvocation`, `Stop`, and `PreToolUse` hook side effects so non-critical UI updates never break turn completion delivery.
- **Fast WebSocket ACK**: Dispatched incoming `im.message.receive_v1` events asynchronously so Feishu WebSocket frames acknowledge immediately without risking gateway redelivery.

---

## [2.6.0]

### Added
- **Tail-Read Transcript Engine**: Replaced full-file transcript reads with backward chunked tail-reading and UTF-8 boundary handling, delivering sub-millisecond reads even on 30 MB+ conversation logs.
- **Feishu HTTP Retry Resilience**: Added jittered exponential backoff for `429` rate limits, `5xx` server errors, and transient socket/TLS resets.
- **Async `202` Hook Endpoints**: Local control hooks accept payloads asynchronously (`202 Accepted`) to keep Antigravity hook execution non-blocking.
- **Periodic Backfill & Atomic Plugin Install**: Added periodic cursor backfill safety checks and atomic staging-directory swaps with automatic rollback during `install`.

---

## [2.5.1]

### Changed
- **Title-First Live Cards**: Placed the conversation title first in live status card headers and notification summaries for instant scanning in Feishu's Pin drawer and chat list.

---

## [2.5.0]

### Added
- **Compact 1-Line Live Status Cards**: Condensed live status cards to a colored status header plus a single metadata row (status, pinned badge, active model + thinking effort, and last update time), reducing card height by ~75% while preserving native Thread previews.
- **Model & Thinking Effort Extraction**: Automatically extracts the active model and thinking effort from hooks and `transcript.jsonl`.
- **Desktop Uploaded Image Sync**: Automatically uploads local images attached to Desktop prompts (`.user_uploaded/`, up to 4 per prompt) via `im.v1.image.create` and renders them as native clickable `{ tag: "img" }` blocks.

### Changed
- **Clean Desktop Mirror Layout**: Rendered mirrored Desktop user prompts with a dedicated `💻 你在桌面端` header block separated from the Markdown body block to avoid Feishu blockquote newline collapse.

---

## [2.4.0]

### Added
- **Automatic Local Image Upload for AI Replies**: Local Markdown images (`![alt](/abs/path.png)` or `file:///...`) in AI replies are magic-byte verified (PNG/JPEG/GIF/WEBP, `<= 10 MB`, up to 4 per reply, memory-cached), uploaded via `im.v1.image.create`, and rendered as native clickable Schema 2.0 `{ tag: "img" }` blocks.
- **HTTP 400 Card Protection**: Non-`img_` image targets (missing files, external URLs, failed uploads) safely degrade to `[图片: alt]` so interactive cards never fail with Feishu HTTP 400.
- **Cleared Chat History Recovery (`/reset`)**: Added `/reset` (in Feishu) and `agy-lark-relay reset` (in CLI) to clear stale card mappings while preserving pairing credentials and immediately re-emitting fresh directory and pinned live cards.

---

## [2.3.0]

### Added
- **Auto-Open & Auto-Pin for All Pinned Conversations**: `/handover` and periodic background sync automatically ensure every non-archived Desktop-pinned conversation has a live status card pinned in Feishu's Pin drawer (1:1 alignment, zero Thread spam).
- **Lightweight Periodic Background Sync**: Automatically syncs newly pinned conversations and unpins archived/unpinned ones without recalling or deleting messages; zero-cost when handover is off.

### Changed
- **Ultra-Clean Pinned Directory Card**: Removed per-row buttons from the pinned section and replaced the manual refresh button with a single global handover toggle; recent non-pinned rows show `拉入聊天` only until opened, then switch to `· 已在聊天中`.

---

## [2.2.0]

### Changed
- **In-Place Live Card Reuse**: Reused existing live status cards in place via Feishu's Pin drawer jump instead of cloning or superseding cards on repeated handovers.

---

## [2.1.0]

### Added
- **Bidirectional Desktop User Sync**: Mirrored Desktop prompts (`USER_INPUT`, stripped of internal XML wrappers and capped at 800 chars) in real time alongside AI replies in chronological order, deduplicating Feishu-originated messages via persistent fingerprints.
- **Lazy Cursor Backfill**: Pulling a non-pinned conversation into chat via `拉入聊天` lazily backfills missed rounds (`<= 5` rounds in full; `> 5` rounds shows a compact omission notice plus the last 3 rounds).

---

## [2.0.0]

### Added
- **1v1 Bot Private Chat Default**: Eliminated the need for group creation, manual `RELAY_CHAT_ID` setup, and the sensitive `im:message.group_msg` scope; first 1v1 message auto-pairs the user and chat.
- **Pinned Directory Card (`/ls` / `/handover`)**: Added a Schema 2.0 interactive directory card pinned at the top of the 1v1 bot chat.
- **Live Patching Status Cards**: Added real-time colored status cards updated by `PreInvocation`, `Stop`, `PreToolUse:ask_question`, and `/handback`.
- **Headless Markdown Reply Cards**: Upgraded thread replies to clean headerless Schema 2.0 Markdown cards with plain-text notification summaries.
- **Main Chatbox Direct Message**: Sending text or images directly in the main 1v1 chatbox creates a new Antigravity conversation and streams replies into its thread.
- **Global Auto-Wakeup**: Sending any Feishu message or clicking a directory button automatically re-enables handover when paused.

---

## [1.0.0]

### Added
- Initial release of `agy-lark-relay`, an Antigravity 2.0 plugin with a native Node.js sidecar, Feishu / Lark WebSocket long connection, emoji reaction lifecycle indicators, bidirectional image attachments, `/handover` & `/handback` skills, and CLI management commands.
