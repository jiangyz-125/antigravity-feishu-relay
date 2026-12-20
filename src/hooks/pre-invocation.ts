import {
  getHookConfigDir,
  hashLastUserInput,
  parseHookInput,
  pickHookString,
  postToSidecarHook,
  readActiveHookState,
  runHookEntrypoint,
} from "./common.js";

export async function runPreInvocationHook(rawInput: string, configDir = getHookConfigDir()): Promise<void> {
  const input = parseHookInput(rawInput);
  if (!input) return;

  // Fast exit (<10ms) when global handover is OFF.
  const state = readActiveHookState(configDir);
  if (!state) return;

  const lastUserInput = pickHookString(input.parsed, "lastUserInput", "last_user_input");
  const modelName = pickHookString(input.parsed, "modelName", "model_name", "model");
  const incomingUserHash = lastUserInput ? hashLastUserInput(lastUserInput) : undefined;

  // Skip redundant HTTP pings during multi-tool loops inside the same turn,
  // while still forwarding when status is not running, lastUserInput changed, or modelName changed.
  const existing = state.mappings?.[input.conversationId];
  if (existing && existing.status === "running") {
    const userUnchanged = !incomingUserHash || existing.lastSeenUserHash === incomingUserHash;
    const modelUnchanged = !modelName || existing.modelName === modelName;
    if (userUnchanged && modelUnchanged) {
      return;
    }
  }

  const payload = {
    conversationId: input.conversationId,
    transcriptPath: pickHookString(input.parsed, "transcriptPath", "transcript_path"),
    lastUserInput,
    modelName,
  };

  await postToSidecarHook(configDir, "/hook/pre-invocation", payload, 2500);
}

const isMain = process.argv[1]?.endsWith("pre-invocation.js") || process.argv[1]?.endsWith("pre-invocation.ts");
if (isMain) {
  runHookEntrypoint(raw => runPreInvocationHook(raw));
}
