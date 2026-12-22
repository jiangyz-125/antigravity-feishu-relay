import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildDesktopUserCard,
  buildDirectoryCard,
  buildHeadlessMarkdownCard,
  buildLiveStatusCard,
  buildOmittedHistoryNotice,
  computeDirectoryFingerprint,
  computeLiveCardFingerprint,
  makePlainSummary,
  sanitizeMarkdown,
  splitMarkdownCards,
} from "../src/feishu/cards.js";
import type { AgyConversation } from "../src/types.js";

describe("Feishu Schema 2.0 cards", () => {
  it("renders directory card with pinned section on top, max 8 recent non-pinned below, and footer controls", () => {
    const conversations: AgyConversation[] = [
      {
        conversationId: "p1",
        title: "Pinned Running",
        running: true,
        updateTime: "2026-12-16T10:00:00Z",
        pinned: true,
        archived: false,
      },
      {
        conversationId: "p2",
        title: "Pinned Idle",
        running: false,
        updateTime: "2026-12-16T09:00:00Z",
        pinned: true,
        archived: false,
      },
      ...Array.from({ length: 12 }, (_, idx) => ({
        conversationId: `r${idx}`,
        title: `Recent ${idx}`,
        running: false,
        updateTime: new Date(Date.UTC(2026, 11, 16, 8, 59 - idx)).toISOString(),
        pinned: false,
        archived: false,
      })),
      {
        conversationId: "arch1",
        title: "Archived Hidden",
        running: false,
        updateTime: "2026-12-16T12:00:00Z",
        pinned: true,
        archived: true,
      },
    ];

    const card = buildDirectoryCard({
      active: true,
      conversations,
      mappings: {
        p2: {
          conversationId: "p2",
          threadRootId: "om_p2",
          chatId: "oc_1",
          title: "Pinned Idle",
          status: "waiting",
          updatedAt: "2026-12-16T09:00:00Z",
        },
      },
      updatedAt: "2026-12-16T10:05:00Z",
      nowMs: Date.parse("2026-12-16T10:05:00Z"),
    }) as {
      schema: string;
      header: { template: string; title: { content: string } };
      body: { elements: unknown[] };
    };

    assert.equal(card.schema, "2.0");
    assert.equal(card.header.template, "green");
    assert.match(card.header.title.content, /接力中/);

    const serialized = JSON.stringify(card);
    assert.ok(Buffer.byteLength(serialized) <= 24_000);
    assert.match(serialized, /🔵 \*\*Pinned Running\*\*/);
    assert.match(serialized, /🟠 \*\*Pinned Idle\*\*/);
    assert.doesNotMatch(serialized, /Archived Hidden/);
    assert.match(serialized, /Recent 0/);
    assert.match(serialized, /Recent 7/);
    assert.doesNotMatch(serialized, /Recent 8/);
    assert.doesNotMatch(serialized, /🔄 刷新列表/);
    assert.doesNotMatch(serialized, /"action":"refresh_dir"/);
    assert.match(serialized, /⏸ 关闭交接/);
  });

  it("v2.3 ultra-clean directory: zero buttons on pinned rows, 拉入聊天 only on unopened recent rows, 已在聊天中 on opened recent rows, single footer toggle", () => {
    const conversations: AgyConversation[] = [
      {
        conversationId: "pin-1",
        title: "Pinned One",
        running: false,
        updateTime: "2026-12-17T10:00:00Z",
        pinned: true,
        archived: false,
      },
      {
        conversationId: "pin-2",
        title: "Pinned Two",
        running: true,
        updateTime: "2026-12-17T09:55:00Z",
        pinned: true,
        archived: false,
      },
      {
        conversationId: "rec-opened",
        title: "Recent Already Opened",
        running: false,
        updateTime: "2026-12-17T09:50:00Z",
        pinned: false,
        archived: false,
      },
      {
        conversationId: "rec-fresh",
        title: "Recent Not Opened",
        running: true,
        updateTime: "2026-12-17T09:45:00Z",
        pinned: false,
        archived: false,
      },
    ];

    const card = buildDirectoryCard({
      active: true,
      conversations,
      mappings: {},
      openedConversationIds: new Set(["pin-1", "rec-opened"]),
    }) as {
      body: {
        elements: Array<{
          tag: string;
          content?: string;
          text?: { content: string };
          type?: string;
          behaviors?: Array<{ value?: { action?: string; conversationId?: string } }>;
          columns?: Array<{
            elements?: Array<{
              tag: string;
              text?: { content: string };
              type?: string;
              behaviors?: Array<{ value?: { action?: string; conversationId?: string } }>;
            }>;
          }>;
        }>;
      };
    };

    const allButtons: Array<{ label?: string; type?: string; action?: string; conversationId?: string }> = [];
    for (const el of card.body.elements) {
      if (el.tag === "button") {
        allButtons.push({
          label: el.text?.content,
          type: el.type,
          action: el.behaviors?.[0]?.value?.action,
          conversationId: el.behaviors?.[0]?.value?.conversationId,
        });
      }
      if (el.tag === "column_set" && el.columns) {
        for (const col of el.columns) {
          for (const inner of col.elements ?? []) {
            if (inner.tag === "button") {
              allButtons.push({
                label: inner.text?.content,
                type: inner.type,
                action: inner.behaviors?.[0]?.value?.action,
                conversationId: inner.behaviors?.[0]?.value?.conversationId,
              });
            }
          }
        }
      }
    }

    // Zero buttons on pinned rows (pin-1, pin-2) and zero buttons on opened recent row (rec-opened).
    assert.equal(allButtons.some(b => b.conversationId === "pin-1"), false);
    assert.equal(allButtons.some(b => b.conversationId === "pin-2"), false);
    assert.equal(allButtons.some(b => b.conversationId === "rec-opened"), false);
    // Zero refresh_dir button.
    assert.equal(allButtons.some(b => b.action === "refresh_dir"), false);

    // Exactly two buttons total: 拉入聊天 for rec-fresh + single footer toggle_relay.
    assert.deepEqual(allButtons, [
      { label: "拉入聊天", type: "primary", action: "open_conv", conversationId: "rec-fresh" },
      { label: "⏸ 关闭交接", type: "default", action: "toggle_relay", conversationId: undefined },
    ]);

    const serialized = JSON.stringify(card);
    assert.match(serialized, /🟢 \*\*Pinned One\*\*/);
    assert.match(serialized, /🔵 \*\*Pinned Two\*\*/);
    assert.match(serialized, /🟢 \*\*Recent Already Opened\*\*[^"]*· 已在聊天中/);
    assert.doesNotMatch(serialized, /"content":"打开"/);
    assert.doesNotMatch(serialized, /"content":"刷新"/);
  });

  it("computeDirectoryFingerprint stays stable across transient running/time updates and changes only on structural updates", () => {
    const baseConvs: AgyConversation[] = [
      {
        conversationId: "p1",
        title: "Alpha",
        running: false,
        updateTime: "2026-12-17T10:00:00Z",
        pinned: true,
        archived: false,
      },
      {
        conversationId: "r1",
        title: "Beta",
        running: false,
        updateTime: "2026-12-17T09:00:00Z",
        pinned: false,
        archived: false,
      },
    ];
    const fp1 = computeDirectoryFingerprint({
      active: true,
      conversations: baseConvs,
      mappings: {},
      openedConversationIds: new Set(["p1"]),
    });
    const fpSame = computeDirectoryFingerprint({
      active: true,
      conversations: structuredClone(baseConvs),
      mappings: {},
      openedConversationIds: new Set(["p1"]),
    });
    assert.equal(fp1, fpSame);

    // Transient running/status or updateTime changes must NOT churn the directory card.
    const fpRunningChanged = computeDirectoryFingerprint({
      active: true,
      conversations: [{ ...baseConvs[0], running: true, updateTime: "2026-12-17T10:05:00Z" }, baseConvs[1]],
      mappings: {},
      openedConversationIds: new Set(["p1"]),
    });
    assert.equal(fp1, fpRunningChanged);

    // Structural changes (title, opened, pin, active, added/removed) DO change the fingerprint.
    const fpTitleChanged = computeDirectoryFingerprint({
      active: true,
      conversations: [{ ...baseConvs[0], title: "Alpha Renamed" }, baseConvs[1]],
      mappings: {},
      openedConversationIds: new Set(["p1"]),
    });
    assert.notEqual(fp1, fpTitleChanged);

    const fpOpenedChanged = computeDirectoryFingerprint({
      active: true,
      conversations: baseConvs,
      mappings: {},
      openedConversationIds: new Set(["p1", "r1"]),
    });
    assert.notEqual(fp1, fpOpenedChanged);

    const fpPinChanged = computeDirectoryFingerprint({
      active: true,
      conversations: [baseConvs[0], { ...baseConvs[1], pinned: true }],
      mappings: {},
      openedConversationIds: new Set(["p1"]),
    });
    assert.notEqual(fp1, fpPinChanged);

    const fpActiveChanged = computeDirectoryFingerprint({
      active: false,
      conversations: baseConvs,
      mappings: {},
      openedConversationIds: new Set(["p1"]),
    });
    assert.notEqual(fp1, fpActiveChanged);
  });

  it("enforces 24KB byte budget on oversized directory cards", () => {
    const conversations: AgyConversation[] = Array.from({ length: 60 }, (_, idx) => ({
      conversationId: `conv_${idx}`,
      title: `Conversation Title ${idx} ${"长标题".repeat(10)}`,
      running: idx % 2 === 0,
      updateTime: new Date(Date.UTC(2026, 11, 16, 10, 0, 60 - idx)).toISOString(),
      pinned: idx < 35,
      archived: false,
    }));

    const card = buildDirectoryCard({
      active: false,
      conversations,
      mappings: {},
    }) as { header: { template: string }; body: { elements: unknown[] } };

    assert.equal(card.header.template, "grey");
    assert.ok(Buffer.byteLength(JSON.stringify(card)) <= 24_000);
    assert.match(JSON.stringify(card), /▶ 开启交接/);
  });

  it("v2.5.1 renders title-first live status cards for all 6 states with status-first metadata and error-only detail", () => {
    const expectations = [
      ["running", "blue", "🔵 运行中"],
      ["idle", "green", "🟢 空闲"],
      ["waiting", "orange", "🟠 等待你回复"],
      ["error", "red", "🔴 执行异常"],
      ["inactive", "grey", "⚪ 未交接"],
      ["superseded", "grey", "⚪ 已归档"],
    ] as const;

    for (const [status, template, statusLabel] of expectations) {
      const card = buildLiveStatusCard({
        conversationId: "conv-1",
        title: "My Task",
        status,
        modelName: "gemini-4-neon-high",
        excerpt: "Legacy excerpt should NOT be rendered",
        errorDetail: "Quota exceeded",
        updatedAt: "2026-12-17T09:19:45Z",
        pinned: true,
      }) as {
        schema: string;
        config: { summary: { content: string } };
        header: { template: string; title: { content: string } };
        body: { elements: Array<{ tag: string; content?: string }> };
      };

      assert.equal(card.schema, "2.0");
      assert.equal(card.header.template, template);
      assert.equal(card.header.title.content, "My Task");
      assert.equal(card.body.elements.length, 1);
      assert.equal(card.body.elements[0].tag, "markdown");

      const body = card.body.elements[0].content ?? "";
      assert.doesNotMatch(body, /最新回复摘录/);
      assert.doesNotMatch(body, /在本卡片下回复/);
      assert.doesNotMatch(body, /Legacy excerpt/);
      assert.ok(body.startsWith(`${statusLabel} · 📌 置顶 · Gemini 4 Neon (High) · 更新 `));
      assert.match(body, /更新 \d{2}:\d{2}/);

      if (status === "error") {
        assert.match(body, /\n⚠️ Quota exceeded$/);
      } else {
        assert.doesNotMatch(body, /⚠️/);
        assert.equal(body.includes("\n"), false);
      }

      assert.equal(card.config.summary.content, `My Task · ${statusLabel}`);
    }

    // Non-pinned conversation without modelName still renders cleanly on 1 line with title-first header & summary.
    const plainCard = buildLiveStatusCard({
      conversationId: "conv-2",
      title: "Ad-hoc Chat",
      status: "idle",
      updatedAt: "2026-12-17T09:19:45Z",
      pinned: false,
    }) as {
      config: { summary: { content: string } };
      header: { template: string; title: { content: string } };
      body: { elements: Array<{ content: string }> };
    };
    assert.equal(plainCard.header.template, "green");
    assert.equal(plainCard.header.title.content, "Ad-hoc Chat");
    assert.match(plainCard.body.elements[0].content, /^🟢 空闲 · 💬 普通对话 · 更新 \d{2}:\d{2}$/);
    assert.equal(plainCard.config.summary.content, "Ad-hoc Chat · 🟢 空闲");
  });

  it("renders headless Markdown cards with plain-text summary and splits long code replies cleanly", () => {
    assert.equal(makePlainSummary("**Hello** `world` [link](https://example.com)!", 60), "Hello world link!");
    assert.equal(makePlainSummary("**E2E_NEW_CONV_OK** and `NEW_OK`", 60), "E2E_NEW_CONV_OK and NEW_OK");

    const card = buildHeadlessMarkdownCard("**Bold** and `code` <at user_id=\"all\">all</at>") as {
      schema: string;
      header?: unknown;
      config: { summary: { content: string } };
      body: { elements: Array<{ tag: string; content: string }> };
    };
    assert.equal(card.schema, "2.0");
    assert.equal("header" in card, false);
    assert.equal(card.config.summary.content.includes("**"), false);
    assert.match(card.body.elements[0].content, /＜at/);

    const longCode = "```ts\n" + Array.from({ length: 120 }, (_, i) => `const line${i} = "${"x".repeat(40)}";`).join("\n") + "\n```";
    const chunks = splitMarkdownCards(longCode, 1500, 12_000);
    assert.ok(chunks.length >= 3);
    for (const chunkCard of chunks) {
      assert.ok(Buffer.byteLength(JSON.stringify(chunkCard)) <= 12_000);
      const md = (chunkCard as { body: { elements: Array<{ content: string }> } }).body.elements[0].content;
      const fences = md.match(/```/g) ?? [];
      assert.equal(fences.length % 2, 0);
    }
  });

  it("v2.5 renders desktop user cards with separated header/body elements, native { tag: 'img' } blocks, and fallback", () => {
    // 1. Uploaded imageKeys render native { tag: 'img' } elements and NO fallback text, with separate header & body elements.
    const withUploadedImg = buildDesktopUserCard("Line 1\nLine 2 <at user_id=\"all\">all</at>", {
      hasImage: true,
      imageKeys: ["img_v3_desktop_1", "img_v3_desktop_2"],
    }) as {
      schema: string;
      header?: unknown;
      config: { summary: { content: string } };
      body: {
        elements: Array<{
          tag: string;
          content?: string;
          img_key?: string;
          preview?: boolean;
          alt?: { tag: string; content: string };
        }>;
      };
    };
    assert.equal(withUploadedImg.schema, "2.0");
    assert.equal("header" in withUploadedImg, false);
    assert.match(withUploadedImg.config.summary.content, /^💻 你在桌面端:/);
    assert.deepEqual(withUploadedImg.body.elements, [
      { tag: "markdown", content: "💻 **你在桌面端**" },
      { tag: "markdown", content: "Line 1\nLine 2 ＜at user_id=\"all\">all＜/at>" },
      {
        tag: "img",
        img_key: "img_v3_desktop_1",
        preview: true,
        alt: { tag: "plain_text", content: "桌面端图片" },
      },
      {
        tag: "img",
        img_key: "img_v3_desktop_2",
        preview: true,
        alt: { tag: "plain_text", content: "桌面端图片" },
      },
    ]);

    // 2. Fallback notice only appears when hasImage=true and imageKeys is empty.
    const fallbackCard = buildDesktopUserCard("Check image", { hasImage: true, imageKeys: [] }) as {
      body: { elements: Array<{ tag: string; content?: string }> };
    };
    assert.deepEqual(fallbackCard.body.elements, [
      { tag: "markdown", content: "💻 **你在桌面端**" },
      { tag: "markdown", content: "Check image" },
      { tag: "markdown", content: "📎 _（桌面端附带图片）_" },
    ]);

    // 3. Image-only desktop prompt without text omits empty body element.
    const imgOnlyFallback = buildDesktopUserCard("", { hasImage: true }) as {
      config: { summary: { content: string } };
      body: { elements: Array<{ tag: string; content?: string }> };
    };
    assert.match(imgOnlyFallback.config.summary.content, /^💻 你在桌面端: 附带图片/);
    assert.deepEqual(imgOnlyFallback.body.elements, [
      { tag: "markdown", content: "💻 **你在桌面端**" },
      { tag: "markdown", content: "📎 _（桌面端附带图片）_" },
    ]);

    const noticeCard = buildOmittedHistoryNotice(4) as {
      schema: string;
      header?: unknown;
      config: { summary: { content: string } };
      body: { elements: Array<{ content: string }> };
    };
    assert.equal(noticeCard.schema, "2.0");
    assert.equal("header" in noticeCard, false);
    assert.match(noticeCard.body.elements[0].content, /已省略更早的 4 轮桌面记录，以下为最近 3 轮/);
    assert.match(noticeCard.config.summary.content, /已省略更早的 4 轮桌面记录/);
  });

  it("v2.4 sanitizeMarkdown neutralizes non-img_ markdown images while preserving valid img_ keys", () => {
    assert.equal(
      sanitizeMarkdown("See ![飞书图片回传测试](/Users/test/feishu-image-test.png) here"),
      "See [图片: 飞书图片回传测试] here",
    );
    assert.equal(
      sanitizeMarkdown("File URI ![Diagram](file:///Users/test/diagram.png)"),
      "File URI [图片: Diagram]",
    );
    assert.equal(
      sanitizeMarkdown("Remote ![Banner](https://example.com/banner.png)"),
      "Remote [图片: Banner]",
    );
    assert.equal(
      sanitizeMarkdown("Empty alt ![](/Users/test/unnamed.png)"),
      "Empty alt [图片]",
    );
    assert.equal(
      sanitizeMarkdown("Valid ![Shot](img_v3_02a1_abc-123)"),
      "Valid ![Shot](img_v3_02a1_abc-123)",
    );

    const liveCard = buildLiveStatusCard({
      conversationId: "conv-img",
      title: "Image Task",
      status: "error",
      errorDetail: "Failed ![截图](/Users/test/out.png)!",
      pinned: true,
    });
    const serialized = JSON.stringify(liveCard);
    assert.doesNotMatch(serialized, /!\[/);
    assert.match(serialized, /\[图片: 截图\]/);
  });

  it("v2.4 splitMarkdownCards renders dedicated { tag: 'img' } blocks for resolved img_key images", () => {
    const md = [
      "上面是说明文字：",
      "",
      "![测试图片](img_v3_02a1_test-01)",
      "",
      "![未解析路径](/Users/missing/pic.png)",
      "",
      "```markdown",
      "![代码块示例](img_v3_inside_code)",
      "```",
      "",
      "![](img_v3_02a1_test-02)",
    ].join("\n");

    const cards = splitMarkdownCards(md);
    assert.equal(cards.length, 1);

    const card = cards[0] as {
      schema: string;
      config: { summary: { content: string } };
      body: {
        elements: Array<{
          tag: string;
          content?: string;
          img_key?: string;
          preview?: boolean;
          alt?: { tag: string; content: string };
        }>;
      };
    };

    assert.equal(card.schema, "2.0");
    assert.deepEqual(card.body.elements, [
      { tag: "markdown", content: "上面是说明文字：" },
      {
        tag: "img",
        img_key: "img_v3_02a1_test-01",
        preview: true,
        alt: { tag: "plain_text", content: "测试图片" },
      },
      {
        tag: "markdown",
        content: "[图片: 未解析路径]\n\n```markdown\n![代码块示例](img_v3_inside_code)\n```",
      },
      {
        tag: "img",
        img_key: "img_v3_02a1_test-02",
        preview: true,
        alt: { tag: "plain_text", content: "图片" },
      },
    ]);

    // Image-only card renders cleanly with summary fallback.
    const imgOnlyCards = splitMarkdownCards("![](img_v3_only)");
    assert.equal(imgOnlyCards.length, 1);
    const imgOnly = imgOnlyCards[0] as {
      config: { summary: { content: string } };
      body: { elements: Array<{ tag: string; img_key?: string }> };
    };
    assert.equal(imgOnly.body.elements.length, 1);
    assert.equal(imgOnly.body.elements[0].tag, "img");
    assert.equal(imgOnly.body.elements[0].img_key, "img_v3_only");
    assert.equal(imgOnly.config.summary.content, "[图片]");
  });

  it("v2.6.2 buildLiveStatusCard renders runningDetail when running, preserves default 🔵 运行中 when omitted, and computeLiveCardFingerprint is deterministic", () => {
    const withDetail = buildLiveStatusCard({
      conversationId: "conv-sub-1",
      title: "auth-token-refactor",
      status: "running",
      runningDetail: "等子任务 (3)",
      modelName: "gemini-4-neon-high",
      updatedAt: "2026-12-18T10:15:10Z",
      pinned: true,
    }) as {
      header: { template: string; title: { content: string } };
      config: { summary: { content: string } };
      body: { elements: Array<{ content: string }> };
    };
    assert.equal(withDetail.header.template, "blue");
    assert.equal(withDetail.header.title.content, "auth-token-refactor");
    assert.match(withDetail.body.elements[0].content, /^🔵 等子任务 \(3\) · 📌 置顶 · Gemini 4 Neon \(High\)/);
    assert.match(withDetail.config.summary.content, /auth-token-refactor · 🔵 等子任务 \(3\)/);

    const withoutDetail = buildLiveStatusCard({
      conversationId: "conv-sub-1",
      title: "auth-token-refactor",
      status: "running",
      modelName: "gemini-4-neon-high",
      updatedAt: "2026-12-18T10:15:10Z",
      pinned: true,
    }) as {
      body: { elements: Array<{ content: string }> };
    };
    assert.match(withoutDetail.body.elements[0].content, /^🔵 运行中 · 📌 置顶/);

    // Non-running statuses ignore runningDetail.
    const idleWithDetail = buildLiveStatusCard({
      conversationId: "conv-sub-1",
      title: "auth-token-refactor",
      status: "idle",
      runningDetail: "等子任务 (3)",
      updatedAt: "2026-12-18T10:15:10Z",
      pinned: true,
    }) as {
      body: { elements: Array<{ content: string }> };
    };
    assert.match(idleWithDetail.body.elements[0].content, /^🟢 空闲 · 📌 置顶/);

    // computeLiveCardFingerprint determinism & sensitivity.
    const baseInput = {
      conversationId: "conv-sub-1",
      title: "auth-token-refactor",
      status: "running" as const,
      runningDetail: "等子任务 (3)",
      modelName: "gemini-4-neon-high",
      updatedAt: "2026-12-18T10:15:05Z",
      pinned: true,
    };
    const h1 = computeLiveCardFingerprint(baseInput);
    const hSameMinute = computeLiveCardFingerprint({
      ...baseInput,
      updatedAt: "2026-12-18T10:15:55Z",
    });
    assert.equal(h1, hSameMinute);

    assert.notEqual(h1, computeLiveCardFingerprint({ ...baseInput, runningDetail: "等子任务 (1)" }));
    assert.notEqual(h1, computeLiveCardFingerprint({ ...baseInput, runningDetail: undefined }));
    assert.notEqual(h1, computeLiveCardFingerprint({ ...baseInput, status: "idle", runningDetail: undefined }));
    assert.notEqual(h1, computeLiveCardFingerprint({ ...baseInput, updatedAt: "2026-12-18T10:16:05Z" }));
    assert.notEqual(h1, computeLiveCardFingerprint({ ...baseInput, pinned: false }));
  });

  it("v2.7.2 buildDesktopUserCard skips Markdown blockquote lines in config.summary and falls back for quote-only prompts", () => {
    const withQuote = buildDesktopUserCard(
      "> Old quoted paragraph that should not fill mobile push preview\n\nPlease rewrite this in plain language.",
    ) as {
      config: { summary: { content: string } };
      body: { elements: Array<{ tag: string; content?: string }> };
    };
    assert.equal(
      withQuote.config.summary.content,
      "💻 你在桌面端: Please rewrite this in plain language.",
    );
    assert.match(withQuote.body.elements[1].content ?? "", /^> Old quoted paragraph/);

    const multiQuote = buildDesktopUserCard(
      "> First quoted note\n\nFirst reply\n\n> Second quoted note\n\nSecond reply",
    ) as {
      config: { summary: { content: string } };
    };
    assert.equal(multiQuote.config.summary.content, "💻 你在桌面端: First reply Second reply");

    const quoteOnly = buildDesktopUserCard("> Only quoted text here") as {
      config: { summary: { content: string } };
    };
    assert.equal(quoteOnly.config.summary.content, "💻 你在桌面端: Only quoted text here");
  });

  it("v2.7.3 buildDirectoryCard emits explicit idempotent target: 'on' when inactive and target: 'off' when active", () => {
    type DirectoryButton = {
      tag: string;
      text?: { content: string };
      behaviors?: Array<{ value?: { kind?: string; action?: string; target?: string } }>;
    };
    const extractToggleButton = (card: Record<string, unknown>) => {
      const elements = (card as { body: { elements: DirectoryButton[] } }).body.elements;
      return elements.find(el => el.tag === "button" && el.behaviors?.[0]?.value?.action === "toggle_relay");
    };

    const inactiveCard = buildDirectoryCard({
      active: false,
      conversations: [],
      mappings: {},
    });
    const onBtn = extractToggleButton(inactiveCard);
    assert.ok(onBtn);
    assert.equal(onBtn.text?.content, "▶ 开启交接");
    assert.deepEqual(onBtn.behaviors?.[0]?.value, {
      kind: "agy_relay",
      action: "toggle_relay",
      target: "on",
    });

    const activeCard = buildDirectoryCard({
      active: true,
      conversations: [],
      mappings: {},
    });
    const offBtn = extractToggleButton(activeCard);
    assert.ok(offBtn);
    assert.equal(offBtn.text?.content, "⏸ 关闭交接");
    assert.deepEqual(offBtn.behaviors?.[0]?.value, {
      kind: "agy_relay",
      action: "toggle_relay",
      target: "off",
    });
  });
});
