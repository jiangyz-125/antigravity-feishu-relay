import {
  getHookConfigDir,
  parseHookInput,
  pickHookString,
  postToSidecarHook,
  readActiveHookState,
  runHookEntrypoint,
} from "./common.js";

export async function runStopHook(rawInput: string, configDir = getHookConfigDir()): Promise<void> {
  const input = parseHookInput(rawInput);
  if (!input) return;

  // Fast exit (<10ms) if relay is inactive.
  // When active, forward even unmapped conversations so pinned conversations can auto-open on reply.
  const state = readActiveHookState(configDir);
  if (!state) return;

  const { parsed, conversationId } = input;
  const payload = {
    conversationId,
    fullyIdle:
      typeof parsed.fullyIdle === "boolean"
        ? parsed.fullyIdle
        : typeof parsed.fully_idle === "boolean"
          ? parsed.fully_idle
          : undefined,
    terminationReason: pickHookString(parsed, "terminationReason", "termination_reason"),
    error: pickHookString(parsed, "error"),
    transcriptPath: pickHookString(parsed, "transcriptPath", "transcript_path"),
    lastUserInput: pickHookString(parsed, "lastUserInput", "last_user_input"),
    modelName: pickHookString(parsed, "modelName", "model_name", "model"),
  };

  await postToSidecarHook(configDir, "/hook/stop", payload, 5000);
}

const isMain = process.argv[1]?.endsWith("stop.js") || process.argv[1]?.endsWith("stop.ts");
if (isMain) {
  runHookEntrypoint(raw => runStopHook(raw));
}
