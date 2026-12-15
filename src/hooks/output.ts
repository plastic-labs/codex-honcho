// What a hook hands back: context for the model, and a line Codex shows the user.
export interface HookOutput {
  context?: string;
  systemMessage?: string;
}

export type HookResult = string | HookOutput;

// Verbs whose output is injected as model-only context (not shown to the user).
const INJECT_EVENT: Record<string, string> = {
  recall: "SessionStart",
  prompt: "UserPromptSubmit",
};

// What the hook prints. Codex reads stdout as JSON: additionalContext goes to the
// model (for the inject events), systemMessage is shown to the user.
export function hookPayload(verb: string, out: HookResult): string {
  const { context, systemMessage } = typeof out === "string" ? { context: out, systemMessage: undefined } : out;
  if (!context && !systemMessage) return "";
  const event = INJECT_EVENT[verb];
  const injected = event && context ? { hookSpecificOutput: { hookEventName: event, additionalContext: context } } : undefined;
  if (!systemMessage) return injected ? JSON.stringify(injected) : (context as string);
  return JSON.stringify({ systemMessage, ...injected });
}
