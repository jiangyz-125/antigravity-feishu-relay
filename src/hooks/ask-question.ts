import {
  getHookConfigDir,
  parseHookInput,
  postToSidecarHook,
  readActiveHookState,
  runHookEntrypoint,
} from "./common.js";

interface NormalizedQuestion {
  question: string;
  options: string[];
  isMultiSelect?: boolean;
}

function extractQuestions(parsed: Record<string, unknown>): NormalizedQuestion[] {
  const candidates = [
    parsed.toolInput,
    parsed.tool_input,
    parsed.input,
    parsed.arguments,
    parsed,
  ];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object") continue;
    const obj = candidate as Record<string, unknown>;
    if (!Array.isArray(obj.questions)) continue;
    const questions: NormalizedQuestion[] = [];
    for (const item of obj.questions) {
      if (!item || typeof item !== "object") continue;
      const q = item as Record<string, unknown>;
      if (typeof q.question !== "string" || !q.question.trim()) continue;
      const options = Array.isArray(q.options)
        ? q.options.filter((opt): opt is string => typeof opt === "string" && opt.trim().length > 0)
        : [];
      questions.push({
        question: q.question.trim(),
        options,
        isMultiSelect: q.is_multi_select === true || q.isMultiSelect === true,
      });
    }
    if (questions.length > 0) return questions;
  }
  return [];
}

export async function runAskQuestionHook(rawInput: string, configDir = getHookConfigDir()): Promise<void> {
  const input = parseHookInput(rawInput);
  if (!input) return;

  // Fast exit (<10ms) if relay is inactive.
  const state = readActiveHookState(configDir);
  if (!state) return;

  const questions = extractQuestions(input.parsed);
  if (questions.length === 0) return;

  await postToSidecarHook(configDir, "/hook/ask-question", {
    conversationId: input.conversationId,
    questions,
  }, 5000);
}

const isMain = process.argv[1]?.endsWith("ask-question.js") || process.argv[1]?.endsWith("ask-question.ts");
if (isMain) {
  runHookEntrypoint(raw => runAskQuestionHook(raw));
}
