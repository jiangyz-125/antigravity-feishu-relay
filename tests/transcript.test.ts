import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  cleanDesktopUserInput,
  clearTranscriptModelCache,
  computeUserTextFingerprint,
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
});
