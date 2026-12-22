import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  cleanDesktopUserInput,
  clearTranscriptBackgroundTaskCache,
  clearTranscriptModelCache,
  computeUserTextFingerprint,
  countActiveBackgroundTasks,
  extractLatestModelName,
  extractLatestPlannerReply,
  extractSyncBatch,
  extractTranscriptEntries,
  formatModelLabel,
  makeExcerpt,
} from "../src/transcript.js";

describe("transcript parser", () => {
  let dir = "";

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "agy-lark-relay-transcript-"));
  });

  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("extracts latest non-empty PLANNER_RESPONSE and skips tool-call-only steps", async () => {
    const logsDir = join(dir, "conv1");
    await mkdir(logsDir, { recursive: true });
    const transcriptPath = join(logsDir, "transcript.jsonl");
    const lines = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "hi" }),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [{ name: "read_file" }] }),
      JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", content: "First answer." }),
      JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", content: "Second answer." }),
      JSON.stringify({ step_index: 4, type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command" }] }),
    ];
    await writeFile(transcriptPath, `${lines.join("\n")}\n`, "utf8");

    const latest = await extractLatestPlannerReply(transcriptPath);
    assert.ok(latest);
    assert.equal(latest.stepIndex, 3);
    assert.equal(latest.text, "Second answer.");
  });

  it("reads untruncated content from transcript_full.jsonl when truncated_fields includes content", async () => {
    const logsDir = join(dir, "conv2");
    await mkdir(logsDir, { recursive: true });
    const transcriptPath = join(logsDir, "transcript.jsonl");
    const fullPath = join(logsDir, "transcript_full.jsonl");
    const longContent = `Full detailed reply: ${"X".repeat(600)}`;

    await writeFile(
      transcriptPath,
      `${JSON.stringify({
        step_index: 5,
        type: "PLANNER_RESPONSE",
        content: "Full detailed reply: XXX...",
        truncated_fields: ["content"],
      })}\n`,
      "utf8",
    );
    await writeFile(
      fullPath,
      `${JSON.stringify({
        step_index: 5,
        type: "PLANNER_RESPONSE",
        content: longContent,
      })}\n`,
      "utf8",
    );

    const latest = await extractLatestPlannerReply(transcriptPath);
    assert.ok(latest);
    assert.equal(latest.stepIndex, 5);
    assert.equal(latest.text, longContent);
  });

  it("creates clean excerpts capped at maxChars", () => {
    const excerpt = makeExcerpt("a".repeat(300), 250);
    assert.equal(Array.from(excerpt).length, 250);
    assert.ok(excerpt.endsWith("…"));
  });

  it("strips XML wrappers, detects desktop uploaded images, filters system entries, and truncates at 800 chars", async () => {
    const logsDir = join(dir, "conv-xml");
    await mkdir(logsDir, { recursive: true });
    const transcriptPath = join(logsDir, "transcript.jsonl");
    const fullPath = join(logsDir, "transcript_full.jsonl");

    const hugePrompt = `Long log start: ${"L".repeat(950)} END`;
    const lines = [
      JSON.stringify({
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        content: "<SYSTEM_MESSAGE>Internal boot note</SYSTEM_MESSAGE>",
      }),
      JSON.stringify({
        step_index: 1,
        source: "SYSTEM",
        type: "CONTEXT_SUMMARY",
        content: "Summary of prior context",
      }),
      JSON.stringify({
        step_index: 2,
        source: "SYSTEM",
        type: "USER_INPUT",
        content: "System-sourced user_input should be ignored",
      }),
      JSON.stringify({
        step_index: 3,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content:
          "<ADDITIONAL_METADATA>Workspace: /tmp\nThe user has uploaded 1 image: /tmp/.user_uploaded/pic.png</ADDITIONAL_METADATA>\n<USER_REQUEST>\n  Check this screenshot please.\n</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 4,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "read_file" }],
      }),
      JSON.stringify({
        step_index: 5,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: "Looks good!",
      }),
      JSON.stringify({
        step_index: 6,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>truncated...</USER_REQUEST>",
        truncated_fields: ["content"],
      }),
      JSON.stringify({
        step_index: 7,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n<SYSTEM_MESSAGE>hidden</SYSTEM_MESSAGE>",
      }),
      JSON.stringify({
        step_index: 8,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<ADDITIONAL_METADATA>The user has uploaded /tmp/.user_uploaded/only_img.png</ADDITIONAL_METADATA><USER_REQUEST>   </USER_REQUEST>",
      }),
    ];
    await writeFile(transcriptPath, `${lines.join("\n")}\n`, "utf8");
    const fullLines = [...lines];
    fullLines[6] = JSON.stringify({
      step_index: 6,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      content: `<ADDITIONAL_METADATA>os: mac</ADDITIONAL_METADATA><USER_REQUEST>${hugePrompt}</USER_REQUEST>`,
    });
    await writeFile(fullPath, `${fullLines.join("\n")}\n`, "utf8");

    const entries = await extractTranscriptEntries(transcriptPath);
    assert.equal(entries.length, 4);

    assert.equal(entries[0].kind, "user");
    assert.equal(entries[0].stepIndex, 3);
    assert.equal(entries[0].text, "Check this screenshot please.");
    assert.equal(entries[0].hasImage, true);
    assert.deepEqual(entries[0].imagePaths, ["/tmp/.user_uploaded/pic.png"]);
    assert.doesNotMatch(entries[0].text, /<USER_REQUEST>|<ADDITIONAL_METADATA>/);

    assert.equal(entries[1].kind, "assistant");
    assert.equal(entries[1].stepIndex, 5);
    assert.equal(entries[1].text, "Looks good!");

    assert.equal(entries[2].kind, "user");
    assert.equal(entries[2].stepIndex, 6);
    assert.ok(Array.from(entries[2].text).length <= 800);
    assert.ok(entries[2].text.endsWith("…（完整内容见桌面端）"));
    assert.equal(entries[2].fingerprint, computeUserTextFingerprint(hugePrompt));

    assert.equal(entries[3].kind, "user");
    assert.equal(entries[3].stepIndex, 8);
    assert.equal(entries[3].text, "");
    assert.equal(entries[3].hasImage, true);
    assert.deepEqual(entries[3].imagePaths, ["/tmp/.user_uploaded/only_img.png"]);

    const cleanedPlain = cleanDesktopUserInput("<ADDITIONAL_METADATA>ctx</ADDITIONAL_METADATA>\nPlain body");
    assert.equal(cleanedPlain.text, "Plain body");
    assert.equal(cleanedPlain.hasImage, false);
    assert.deepEqual(cleanedPlain.imagePaths, []);
  });

  it("slices missed entries by cursor: <=5 rounds full backfill vs >5 rounds omission + last 3 rounds", async () => {
    const logsDir = join(dir, "conv-rounds");
    await mkdir(logsDir, { recursive: true });
    const transcriptPath = join(logsDir, "transcript.jsonl");

    const entries: unknown[] = [];
    for (let r = 1; r <= 7; r++) {
      entries.push({
        step_index: (r - 1) * 2,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: `<USER_REQUEST>User round ${r}</USER_REQUEST>`,
      });
      entries.push({
        step_index: (r - 1) * 2 + 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: `Assistant round ${r}`,
      });
    }
    await writeFile(transcriptPath, `${entries.map(e => JSON.stringify(e)).join("\n")}\n`, "utf8");

    // All 7 rounds (> 5) -> omittedRounds = 4, returns last 3 rounds (rounds 5, 6, 7), latestStepIndex = 13.
    const batchFull = await extractSyncBatch(transcriptPath, -1);
    assert.equal(batchFull.totalRounds, 7);
    assert.equal(batchFull.omittedRounds, 4);
    assert.equal(batchFull.latestStepIndex, 13);
    assert.deepEqual(
      batchFull.entries.map(e => `${e.kind}:${e.text}`),
      [
        "user:User round 5",
        "assistant:Assistant round 5",
        "user:User round 6",
        "assistant:Assistant round 6",
        "user:User round 7",
        "assistant:Assistant round 7",
      ],
    );

    // Cursor after round 2 (step 3) -> 5 missed rounds (<= 5) -> returns ALL 5 rounds, omittedRounds = 0.
    const batchFive = await extractSyncBatch(transcriptPath, 3);
    assert.equal(batchFive.totalRounds, 5);
    assert.equal(batchFive.omittedRounds, 0);
    assert.equal(batchFive.entries.length, 10);
    assert.equal(batchFive.entries[0].text, "User round 3");
    assert.equal(batchFive.entries.at(-1)?.text, "Assistant round 7");
    assert.equal(batchFive.latestStepIndex, 13);

    // Cursor already at end (step 13) -> empty batch.
    const batchEmpty = await extractSyncBatch(transcriptPath, 13);
    assert.equal(batchEmpty.entries.length, 0);
    assert.equal(batchEmpty.omittedRounds, 0);
    assert.equal(batchEmpty.latestStepIndex, 13);
  });

  it("v2.5 formatModelLabel formats known and generic model IDs with effort levels", () => {
    assert.equal(formatModelLabel("gemini-4-neon-xhigh"), "Gemini 4 Neon (XHigh)");
    assert.equal(formatModelLabel("gemini-4-neon-high"), "Gemini 4 Neon (High)");
    assert.equal(formatModelLabel("gemini-4-neon-medium"), "Gemini 4 Neon (Medium)");
    assert.equal(formatModelLabel("gemini-4-neon-low"), "Gemini 4 Neon (Low)");
    assert.equal(formatModelLabel("gemini-4-hydrogen-xhigh"), "Gemini 4 Hydrogen (XHigh)");
    assert.equal(formatModelLabel("gemini-4-hydrogen-high"), "Gemini 4 Hydrogen (High)");
    assert.equal(formatModelLabel("gemini-4-carbon-high"), "Gemini 4 Carbon (High)");
    assert.equal(formatModelLabel("claude-opus-5-5-high"), "Claude Opus 5.5 (High)");
    assert.equal(formatModelLabel("claude-sonnet-5-5-medium"), "Claude Sonnet 5.5 (Medium)");
    assert.equal(formatModelLabel("gpt-5-max"), "GPT 5 (Max)");
    assert.equal(formatModelLabel("gemini-2-5-flash"), "Gemini 2.5 Flash");
    assert.equal(formatModelLabel("Gemini 4 Neon (High)"), "Gemini 4 Neon (High)");
    assert.equal(formatModelLabel(""), undefined);
    assert.equal(formatModelLabel(undefined), undefined);
  });

  it("v2.5 extracts latest model name from PLANNER_RESPONSE and desktop uploaded imagePaths (deduped, capped at 4)", async () => {
    const logsDir = join(dir, "conv-v25");
    await mkdir(logsDir, { recursive: true });
    const transcriptPath = join(logsDir, "transcript.jsonl");

    const lines = [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: [
          "<ADDITIONAL_METADATA>",
          "The user has uploaded 5 image(s):",
          "- /Users/tester/.gemini/antigravity/brain/conv-v25/.user_uploaded/media_1.jpg",
          "- /Users/tester/.gemini/antigravity/brain/conv-v25/.user_uploaded/media_2.PNG",
          "- /Users/tester/.gemini/antigravity/brain/conv-v25/.user_uploaded/media_1.jpg",
          "- /Users/tester/.gemini/antigravity/brain/conv-v25/.user_uploaded/media_3.webp",
          "- /Users/tester/.gemini/antigravity/brain/conv-v25/.user_uploaded/media_4.gif",
          "- /Users/tester/.gemini/antigravity/brain/conv-v25/.user_uploaded/media_5.jpeg",
          "</ADDITIONAL_METADATA>",
          "<USER_REQUEST>Compare these screenshots</USER_REQUEST>",
        ].join("\n"),
      }),
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon-high",
        content: "Comparing them now.",
      }),
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon-xhigh",
        tool_calls: [{ name: "read_file" }],
      }),
    ];
    await writeFile(transcriptPath, `${lines.join("\n")}\n`, "utf8");

    const latestModel = await extractLatestModelName(transcriptPath);
    assert.equal(latestModel, "gemini-4-neon-xhigh");

    const latestReply = await extractLatestPlannerReply(transcriptPath);
    assert.equal(latestReply?.model, "gemini-4-neon-high");

    const entries = await extractTranscriptEntries(transcriptPath);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].kind, "user");
    assert.equal(entries[0].hasImage, true);
    assert.deepEqual(entries[0].imagePaths, [
      "/Users/tester/.gemini/antigravity/brain/conv-v25/.user_uploaded/media_1.jpg",
      "/Users/tester/.gemini/antigravity/brain/conv-v25/.user_uploaded/media_2.PNG",
      "/Users/tester/.gemini/antigravity/brain/conv-v25/.user_uploaded/media_3.webp",
      "/Users/tester/.gemini/antigravity/brain/conv-v25/.user_uploaded/media_4.gif",
    ]);
    assert.equal(entries[1].kind, "assistant");
    assert.equal(entries[1].model, "gemini-4-neon-high");
  });

  it("v2.6 tail-reads multi-MB JSONL with multi-byte UTF-8 across chunk boundaries, incremental sync, backfill without resolving omitted truncated_fields, direct transcript_full input, and model cache", async () => {
    clearTranscriptModelCache();
    const logsDir = join(dir, "conv-v26-giant");
    await mkdir(logsDir, { recursive: true });
    const transcriptPath = join(logsDir, "transcript.jsonl");
    const fullPath = join(logsDir, "transcript_full.jsonl");

    // Build a > 3 MB transcript with 8 rounds + lots of Chinese multi-byte tool outputs
    // so 256 KB / 512 KB tail chunk boundaries land directly inside multi-byte UTF-8 text.
    const lines: string[] = [];
    const fullLines: string[] = [];
    let step = 0;
    const chineseBlob = "中文多字节边界测试🚀".repeat(250); // ~7.7 KB UTF-8 per tool output

    for (let r = 1; r <= 8; r++) {
      const isHistoricalTruncated = r <= 4;
      const isRecentTruncated = r === 8;
      const userLine = JSON.stringify({
        step_index: step,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: isHistoricalTruncated
          ? `<USER_REQUEST>Historical truncated Q${r}...</USER_REQUEST>`
          : `<USER_REQUEST>第${r}轮提问：${r === 8 ? "最终中文问题🚀" : `问题${r}`}</USER_REQUEST>`,
        ...(isHistoricalTruncated ? { truncated_fields: ["content"] } : {}),
      });
      lines.push(userLine);
      fullLines.push(
        JSON.stringify({
          step_index: step,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          content: `<USER_REQUEST>UNEXPECTED_OMITTED_FULL_Q${r}</USER_REQUEST>`,
        }),
      );
      step++;

      // Add ~45 tool lines (~350 KB) per round -> > 3 MB total!
      for (let t = 0; t < 45; t++) {
        const toolLine = JSON.stringify({
          step_index: step,
          type: "TOOL_RESULT",
          output: `round-${r}-tool-${t}-${chineseBlob}`,
        });
        lines.push(toolLine);
        fullLines.push(toolLine);
        step++;
      }

      const replyLine = JSON.stringify({
        step_index: step,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        model: r === 8 ? "gemini-4-neon-xhigh" : "gemini-4-neon-high",
        content: isRecentTruncated
          ? "Truncated final preview..."
          : isHistoricalTruncated
            ? `Truncated historical A${r}...`
            : `第${r}轮回答：中文无乱码验证✅`,
        ...(isHistoricalTruncated || isRecentTruncated ? { truncated_fields: ["content"] } : {}),
      });
      lines.push(replyLine);
      fullLines.push(
        JSON.stringify({
          step_index: step,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          model: r === 8 ? "gemini-4-neon-xhigh" : "gemini-4-neon-high",
          content: isRecentTruncated
            ? `第8轮完整回复：中文无乱码🚀 ${"完整内容".repeat(40)}`
            : `UNEXPECTED_OMITTED_FULL_A${r}`,
        }),
      );
      step++;
    }

    await writeFile(transcriptPath, `${lines.join("\n")}\n`, "utf8");
    await writeFile(fullPath, `${fullLines.join("\n")}\n`, "utf8");

    // 1. Incremental sync (afterStepIndex = step of round 7's reply) -> only round 8!
    const round7ReplyStep = 7 * 47 - 1;
    const t0 = performance.now();
    const incBatch = await extractSyncBatch(transcriptPath, round7ReplyStep);
    const incMs = performance.now() - t0;
    assert.ok(incMs < 250, `incremental tail sync took too long: ${incMs.toFixed(1)}ms`);
    assert.equal(incBatch.omittedRounds, 0);
    assert.equal(incBatch.totalRounds, 1);
    assert.equal(incBatch.entries.length, 2);
    assert.equal(incBatch.entries[0].kind, "user");
    assert.equal(incBatch.entries[0].text, "第8轮提问：最终中文问题🚀");
    assert.equal(incBatch.entries[1].kind, "assistant");
    assert.match(incBatch.entries[1].text, /^第8轮完整回复：中文无乱码🚀/);
    assert.equal(incBatch.entries[1].text.includes("\uFFFD"), false);

    // 2. Initial backfill (afterStepIndex = -1) -> omits 5 rounds, emits rounds 6, 7, 8,
    //    resolving truncated_fields ONLY for emitted round 8 (never historical rounds 1..4).
    const fullBackfill = await extractSyncBatch(transcriptPath, -1);
    assert.equal(fullBackfill.totalRounds, 8);
    assert.equal(fullBackfill.omittedRounds, 5);
    assert.equal(fullBackfill.entries.length, 6);
    assert.equal(fullBackfill.entries[0].text, "第6轮提问：问题6");
    assert.equal(fullBackfill.entries[1].text, "第6轮回答：中文无乱码验证✅");
    assert.equal(fullBackfill.entries[3].text, "第7轮回答：中文无乱码验证✅");
    assert.match(fullBackfill.entries[5].text, /^第8轮完整回复：中文无乱码🚀/);
    for (const entry of fullBackfill.entries) {
      assert.equal(entry.text.includes("\uFFFD"), false);
      assert.equal(entry.text.includes("UNEXPECTED_OMITTED"), false);
    }

    // 3. Direct transcript_full.jsonl input never tries to re-open transcript_full.jsonl.
    const latestFromFull = await extractLatestPlannerReply(fullPath);
    assert.ok(latestFromFull);
    assert.match(latestFromFull.text, /^第8轮完整回复：中文无乱码🚀/);
    assert.equal(latestFromFull.model, "gemini-4-neon-xhigh");

    const batchFromFull = await extractSyncBatch(fullPath, round7ReplyStep);
    assert.equal(batchFromFull.entries.length, 2);
    assert.match(batchFromFull.entries[1].text, /^第8轮完整回复：中文无乱码🚀/);

    // 4. Model LRU cache hit + invalidation when file grows.
    const m1 = await extractLatestModelName(transcriptPath);
    assert.equal(m1, "gemini-4-neon-xhigh");
    const m2Start = performance.now();
    const m2 = await extractLatestModelName(transcriptPath);
    const m2Ms = performance.now() - m2Start;
    assert.equal(m2, "gemini-4-neon-xhigh");
    assert.ok(m2Ms < 20, `cached model lookup should be fast, got ${m2Ms.toFixed(2)}ms`);

    // Append a new PLANNER_RESPONSE with a new model -> cache invalidates automatically.
    await writeFile(
      transcriptPath,
      `${lines.join("\n")}\n${JSON.stringify({
        step_index: step,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        model: "claude-opus-5-5-high",
        content: "Switched model",
      })}\n`,
      "utf8",
    );
    const m3 = await extractLatestModelName(transcriptPath);
    assert.equal(m3, "claude-opus-5-5-high");
  });

  it("v2.7.1 countActiveBackgroundTasks tracks running tasks, clears finished/cancelled/restarted/timer tasks, and guards stale zombies", async () => {
    clearTranscriptBackgroundTaskCache();
    const convRoot = join(dir, "conv-bg-tasks", ".system_generated");
    const logsDir = join(convRoot, "logs");
    const tasksDir = join(convRoot, "tasks");
    await mkdir(logsDir, { recursive: true });
    await mkdir(tasksDir, { recursive: true });
    const transcriptPath = join(logsDir, "transcript.jsonl");

    const nowMs = Date.parse("2026-12-22T03:00:00.000Z");
    const tenMinAgo = new Date(nowMs - 10 * 60_000).toISOString();
    const eightMinAgo = new Date(nowMs - 8 * 60_000).toISOString();
    const fiveMinAgo = new Date(nowMs - 5 * 60_000).toISOString();
    const twoMinAgo = new Date(nowMs - 2 * 60_000).toISOString();

    const baseLines = [
      // Pre-restart task should be cut off by server restart barrier.
      JSON.stringify({
        step_index: 1,
        type: "GENERIC",
        status: "RUNNING",
        created_at: tenMinAgo,
        content: "Tool is running as a background task with task id: conv-bg/task-1\nTask Description: old job",
      }),
      JSON.stringify({
        step_index: 2,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: eightMinAgo,
        content:
          "<SYSTEM_MESSAGE>\n[Message] sender=system content=[Notice] All your subagents and background tasks have been stopped due to server restart.",
      }),
      // Finished task.
      JSON.stringify({
        step_index: 3,
        type: "GENERIC",
        status: "RUNNING",
        created_at: fiveMinAgo,
        content: "Tool is running as a background task with task id: conv-bg/task-3\nTask Description: npm test",
      }),
      JSON.stringify({
        step_index: 4,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: twoMinAgo,
        content:
          '<SYSTEM_MESSAGE>\n[Message] sender=conv-bg/task-3 content=Task id "conv-bg/task-3" finished with result:\nOK',
      }),
      // Cancelled task.
      JSON.stringify({
        step_index: 5,
        type: "GENERIC",
        status: "RUNNING",
        created_at: fiveMinAgo,
        content: "Tool is running as a background task with task id: conv-bg/task-5\nTask Description: sleep 999",
      }),
      JSON.stringify({
        step_index: 6,
        type: "GENERIC",
        status: "DONE",
        created_at: twoMinAgo,
        content: 'Task "conv-bg/task-5" cancelled.',
      }),
      // Killed task.
      JSON.stringify({
        step_index: 7,
        type: "GENERIC",
        status: "RUNNING",
        created_at: fiveMinAgo,
        content: "Tool is running as a background task with task id: conv-bg/task-7\nTask Description: long loop",
      }),
      JSON.stringify({
        step_index: 8,
        type: "GENERIC",
        status: "DONE",
        created_at: twoMinAgo,
        content: 'Killed task "conv-bg/task-7".',
      }),
      // Fired one-shot timer.
      JSON.stringify({
        step_index: 9,
        type: "GENERIC",
        status: "RUNNING",
        created_at: fiveMinAgo,
        content: "Tool is running as a background task with task id: conv-bg/task-9\nTask Description: Timer: 2m, Prompt: check build",
      }),
      JSON.stringify({
        step_index: 10,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: twoMinAgo,
        content: "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-22T02:58:00Z sender=conv-bg/task-9 priority=MESSAGE_PRIORITY_HIGH content=check build",
      }),
      // Still-running task (even with a still-running notification).
      JSON.stringify({
        step_index: 11,
        type: "GENERIC",
        status: "RUNNING",
        created_at: fiveMinAgo,
        content: "Tool is running as a background task with task id: conv-bg/task-11\nTask Description: python3 watch_build.py",
      }),
      JSON.stringify({
        step_index: 12,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: twoMinAgo,
        content: '<SYSTEM_MESSAGE>\n[Message] sender=conv-bg/task-11 content=Task id "conv-bg/task-11" is still running after 180s.',
      }),
    ];

    await writeFile(transcriptPath, `${baseLines.join("\n")}\n`, "utf8");
    assert.equal(await countActiveBackgroundTasks(transcriptPath, { nowMs }), 1);
    // Cached repeat call returns same count quickly.
    assert.equal(await countActiveBackgroundTasks(transcriptPath, { nowMs }), 1);

    // LS restart cutoff (minCreatedAtMs newer than task-11) immediately excludes it.
    assert.equal(
      await countActiveBackgroundTasks(transcriptPath, {
        nowMs,
        minCreatedAtMs: Date.parse(twoMinAgo),
      }),
      0,
    );

    // Completion SYSTEM_MESSAGE clears task-11 cleanly (and invalidates cache).
    const doneLines = [
      ...baseLines,
      JSON.stringify({
        step_index: 13,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: new Date(nowMs - 30_000).toISOString(),
        content:
          '<SYSTEM_MESSAGE>\n[Message] sender=conv-bg/task-11 content=Task id "conv-bg/task-11" finished with result:\nexit 0',
      }),
    ];
    await writeFile(transcriptPath, `${doneLines.join("\n")}\n`, "utf8");
    assert.equal(await countActiveBackgroundTasks(transcriptPath, { nowMs }), 0);

    // Stale multi-day zombie task guard: > 6h old with stale log -> 0; > 6h old with fresh log -> 1!
    const staleConvRoot = join(dir, "conv-bg-stale", ".system_generated");
    await mkdir(join(staleConvRoot, "logs"), { recursive: true });
    await mkdir(join(staleConvRoot, "tasks"), { recursive: true });
    const staleTranscript = join(staleConvRoot, "logs", "transcript.jsonl");
    const fourDaysAgo = new Date(nowMs - 4 * 24 * 3600_000).toISOString();
    const tenHoursAgo = new Date(nowMs - 10 * 3600_000).toISOString();
    await writeFile(
      staleTranscript,
      `${[
        JSON.stringify({
          step_index: 1,
          type: "GENERIC",
          status: "RUNNING",
          created_at: fourDaysAgo,
          content: "Tool is running as a background task with task id: stale/task-100\nTask Description: zombie task",
        }),
        JSON.stringify({
          step_index: 2,
          type: "GENERIC",
          status: "RUNNING",
          created_at: tenHoursAgo,
          content: "Tool is running as a background task with task id: stale/task-200\nTask Description: long training job",
        }),
      ].join("\n")}\n`,
      "utf8",
    );

    const zombieLog = join(staleConvRoot, "tasks", "task-100.log");
    await writeFile(zombieLog, "old log\n", "utf8");
    const fourDaysAgoDate = new Date(nowMs - 4 * 24 * 3600_000);
    await utimes(zombieLog, fourDaysAgoDate, fourDaysAgoDate);

    // Without active log on task-200, both are stale (> 6h) -> 0!
    assert.equal(await countActiveBackgroundTasks(staleTranscript, { nowMs }), 0);

    // Touch task-200.log within last 6h -> task-200 is recognized as actively running (count = 1), zombie still 0!
    const activeLog = join(staleConvRoot, "tasks", "task-200.log");
    await writeFile(activeLog, "epoch 42...\n", "utf8");
    const oneMinAgoDate = new Date(nowMs - 60_000);
    await utimes(activeLog, oneMinAgoDate, oneMinAgoDate);
    assert.equal(await countActiveBackgroundTasks(staleTranscript, { nowMs }), 1);

    // Expired silent timer (past duration + grace) is excluded even within 6h.
    const timerConvRoot = join(dir, "conv-bg-timer", ".system_generated");
    await mkdir(join(timerConvRoot, "logs"), { recursive: true });
    const timerTranscript = join(timerConvRoot, "logs", "transcript.jsonl");
    await writeFile(
      timerTranscript,
      `${JSON.stringify({
        step_index: 1,
        type: "GENERIC",
        status: "RUNNING",
        created_at: tenMinAgo,
        content: "Tool is running as a background task with task id: timer/task-1\nTask Description: Timer: 2m, Prompt: watchdog",
      })}\n`,
      "utf8",
    );
    assert.equal(await countActiveBackgroundTasks(timerTranscript, { nowMs }), 0);
    assert.equal(await countActiveBackgroundTasks(timerTranscript, { nowMs: Date.parse(tenMinAgo) + 60_000 }), 1);
  });

  it("v2.7.2 expands @[Quote], file/path mentions, boundaries, adaptive limits, fallback, and keeps raw fingerprint", () => {
    const mentionHeader =
      "The user has mentioned some items in the form @[ITEM]. Here is extra information about the items that were mentioned by the user, in the order that they appear:";

    // 1. Single @[Quote] with code fences, standalone 'text' fence label, and leading # / > markers.
    const singleRaw = [
      "<USER_REQUEST>",
      "@[Quote] Can you rewrite this in plainer language?",
      "</USER_REQUEST>",
      "<ADDITIONAL_METADATA>",
      "The current local time is: 2026-12-22T10:00:00+08:00.",
      "",
      mentionHeader,
      "",
      "@[Quote] is a [Text Block]:",
      "### Summary",
      "```ts",
      "text",
      "> First quoted detail",
      "Second quoted detail",
      "```",
      "</ADDITIONAL_METADATA>",
    ].join("\n");

    const single = cleanDesktopUserInput(singleRaw);
    assert.equal(single.text, "> Summary First quoted detail Second quoted detail\n\nCan you rewrite this in plainer language?");
    assert.equal(single.text.includes("@[Quote]"), false);
    // Fingerprint stays anchored to raw <USER_REQUEST> (pre-quote-expansion).
    assert.equal(
      computeUserTextFingerprint(single.fullText),
      computeUserTextFingerprint("@[Quote] Can you rewrite this in plainer language?"),
    );

    // 2. Adaptive length limits: 2 quotes (110 chars), 4 quotes (60 chars), 7 quotes (40 chars).
    const makeMultiQuotes = (count: number) => {
      const userParts: string[] = [];
      const metaParts: string[] = [];
      for (let i = 1; i <= count; i++) {
        userParts.push(`@[Quote] Comment ${i} about item ${i}.`);
        metaParts.push(`@[Quote] is a [Text Block]:\nQuote${i}_` + "A".repeat(140));
      }
      const raw = [
        `<USER_REQUEST>${userParts.join(" ")}</USER_REQUEST>`,
        `<ADDITIONAL_METADATA>${mentionHeader}\n\n${metaParts.join("\n\n")}</ADDITIONAL_METADATA>`,
      ].join("\n");
      return cleanDesktopUserInput(raw);
    };

    const twoQuotes = makeMultiQuotes(2);
    const twoQuoteLines = twoQuotes.text.split("\n").filter(l => l.startsWith("> "));
    assert.equal(twoQuoteLines.length, 2);
    for (const line of twoQuoteLines) {
      const body = line.slice(2);
      assert.equal(Array.from(body).length, 110);
      assert.ok(body.endsWith("…"));
    }

    const fourQuotes = makeMultiQuotes(4);
    const fourQuoteLines = fourQuotes.text.split("\n").filter(l => l.startsWith("> "));
    assert.equal(fourQuoteLines.length, 4);
    for (const line of fourQuoteLines) {
      const body = line.slice(2);
      assert.equal(Array.from(body).length, 60);
      assert.ok(body.endsWith("…"));
    }

    const sevenQuotes = makeMultiQuotes(7);
    const sevenQuoteLines = sevenQuotes.text.split("\n").filter(l => l.startsWith("> "));
    assert.equal(sevenQuoteLines.length, 7);
    for (const line of sevenQuoteLines) {
      const body = line.slice(2);
      assert.equal(Array.from(body).length, 40);
      assert.ok(body.endsWith("…"));
    }
    assert.equal(sevenQuotes.text.includes("@[Quote]"), false);

    // 3. Expanded quotes get a 1600-char budget so user prose survives past 800 chars.
    const longProse = "My detailed follow-up note. ".repeat(35).trim(); // ~980 chars
    const longWithQuote = cleanDesktopUserInput(
      [
        `<USER_REQUEST>@[Quote] ${longProse}</USER_REQUEST>`,
        `<ADDITIONAL_METADATA>${mentionHeader}\n\n@[Quote] is a [Text Block]:\nShort ref</ADDITIONAL_METADATA>`,
      ].join("\n"),
    );
    assert.ok(Array.from(longWithQuote.text).length > 800);
    assert.ok(Array.from(longWithQuote.text).length <= 1600);
    assert.ok(longWithQuote.text.includes("My detailed follow-up note."));
    assert.equal(longWithQuote.text.endsWith("…（完整内容见桌面端）"), false);

    // 4. Adjacent @[Quote] @[Quote] and mid-sentence @[Quote] normalize cleanly without triple newlines.
    const adjAndMid = cleanDesktopUserInput(
      [
        "<USER_REQUEST>@[Quote] @[Quote] Regarding @[Quote] let us keep it simple.</USER_REQUEST>",
        `<ADDITIONAL_METADATA>${mentionHeader}\n\n@[Quote] is a [Text Block]:\nAlpha\n\n@[Quote] is a [Text Block]:\nBeta\n\n@[Quote] is a [Text Block]:\nGamma</ADDITIONAL_METADATA>`,
      ].join("\n"),
    );
    assert.equal(adjAndMid.text, "> Alpha\n\n> Beta\n\nRegarding\n\n> Gamma\n\nlet us keep it simple.");
    assert.equal(adjAndMid.text.includes("\n\n\n"), false);

    // 5. @[Quote] + uploaded images boundary: image path never bleeds into quote AND imagePaths still extract.
    const quoteAndImg = cleanDesktopUserInput(
      [
        "<USER_REQUEST>@[Quote] Please check the attached screenshot too.</USER_REQUEST>",
        "<ADDITIONAL_METADATA>",
        mentionHeader,
        "",
        "@[Quote] is a [Text Block]:",
        "Quoted rollout step description.",
        "",
        "The user has uploaded 1 image(s):",
        "- /tmp/demo-brain/.user_uploaded/capture_01.png",
        "You can embed this image in an artifact if needed.",
        "</ADDITIONAL_METADATA>",
      ].join("\n"),
    );
    assert.equal(
      quoteAndImg.text,
      "> Quoted rollout step description.\n\nPlease check the attached screenshot too.",
    );
    assert.equal(quoteAndImg.text.includes("capture_01.png"), false);
    assert.equal(quoteAndImg.text.includes("The user has uploaded"), false);
    assert.equal(quoteAndImg.hasImage, true);
    assert.deepEqual(quoteAndImg.imagePaths, ["/tmp/demo-brain/.user_uploaded/capture_01.png"]);

    // 6. @[Quote] + /cmd Slash Command boundary: slash command body never bleeds into preceding quote.
    const quoteAndSlash = cleanDesktopUserInput(
      [
        "<USER_REQUEST>@[Quote] /review please check this</USER_REQUEST>",
        "<ADDITIONAL_METADATA>",
        mentionHeader,
        "",
        "@[Quote] is a [Text Block]:",
        "Only this quoted line should appear.",
        "",
        "/review is a [Slash Command]:",
        "Internal slash command instructions that must NOT bleed into the quote.",
        "</ADDITIONAL_METADATA>",
      ].join("\n"),
    );
    assert.equal(quoteAndSlash.text, "> Only this quoted line should appear.\n\n/review please check this");
    assert.equal(quoteAndSlash.text.includes("Internal slash command"), false);

    // 7. @[/tmp/demo/guide.md:L1] (Text Block, repeated) and @[/tmp/demo/spec.pdf] (File) hide full paths.
    const pathMentions = cleanDesktopUserInput(
      [
        "<USER_REQUEST>@[/tmp/demo/guide.md:L1] First note @[/tmp/demo/guide.md:L1] Second note using @[/tmp/demo/spec.pdf] please.</USER_REQUEST>",
        "<ADDITIONAL_METADATA>",
        mentionHeader,
        "",
        "@[/tmp/demo/guide.md:L1] is a [Text Block]:",
        "Section one excerpt",
        "",
        "@[/tmp/demo/guide.md:L1] is a [Text Block]:",
        "Section two excerpt",
        "",
        "@[/tmp/demo/spec.pdf] is a [File]:",
        "/tmp/demo/spec.pdf",
        "</ADDITIONAL_METADATA>",
      ].join("\n"),
    );
    assert.equal(
      pathMentions.text,
      "> 📄 `guide.md:L1`：Section one excerpt\n\nFirst note\n\n> 📄 `guide.md:L1`：Section two excerpt\n\nSecond note using 📎 `spec.pdf` please.",
    );
    assert.equal(pathMentions.text.includes("/tmp/demo/"), false);

    // 8. Missing metadata fallback never leaks raw @[Quote].
    const missingMeta = cleanDesktopUserInput("<USER_REQUEST>@[Quote] What do you think?</USER_REQUEST>");
    assert.equal(missingMeta.text, "> _（引用内容）_\n\nWhat do you think?");
    assert.equal(missingMeta.text.includes("@[Quote]"), false);
  });

  it("v2.7.2 extractSyncBatch resolves truncated USER_INPUT @[Quote] metadata from transcript_full.jsonl", async () => {
    const logsDir = join(dir, "conv-v272-trunc-quote");
    await mkdir(logsDir, { recursive: true });
    const transcriptPath = join(logsDir, "transcript.jsonl");
    const fullPath = join(logsDir, "transcript_full.jsonl");

    const mentionHeader =
      "The user has mentioned some items in the form @[ITEM]. Here is extra information about the items that were mentioned by the user, in the order that they appear:";
    const fullUserContent = [
      "<USER_REQUEST>@[Quote] Does this logic look right?</USER_REQUEST>",
      "<ADDITIONAL_METADATA>",
      "The current local time is: 2026-12-22T12:00:00+08:00.",
      "",
      mentionHeader,
      "",
      "@[Quote] is a [Text Block]:",
      "Recovered full quote from transcript_full.jsonl!",
      "</ADDITIONAL_METADATA>",
    ].join("\n");

    await writeFile(
      transcriptPath,
      `${[
        JSON.stringify({
          step_index: 10,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          content: "<USER_REQUEST>@[Quote] Does this logic look right?</USER_REQUEST>\n<ADDITIONAL_METADATA>The user has mentioned...",
          truncated_fields: ["content"],
        }),
        JSON.stringify({
          step_index: 11,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          content: "Yes, it looks solid.",
        }),
      ].join("\n")}\n`,
      "utf8",
    );
    await writeFile(
      fullPath,
      `${[
        JSON.stringify({
          step_index: 10,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          content: fullUserContent,
        }),
        JSON.stringify({
          step_index: 11,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          content: "Yes, it looks solid.",
        }),
      ].join("\n")}\n`,
      "utf8",
    );

    const batch = await extractSyncBatch(transcriptPath, -1);
    assert.equal(batch.entries.length, 2);
    assert.equal(batch.entries[0].kind, "user");
    assert.equal(
      batch.entries[0].text,
      "> Recovered full quote from transcript_full.jsonl!\n\nDoes this logic look right?",
    );
    assert.equal(batch.entries[0].text.includes("@[Quote]"), false);
    assert.equal(
      batch.entries[0].fingerprint,
      computeUserTextFingerprint("@[Quote] Does this logic look right?"),
    );
  });
});
