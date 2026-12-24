import { HonchoError } from "@honcho-ai/sdk";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { safe } from "./queue.ts";
import { stateDir } from "./state.ts";

// Honcho's own words, with the link to fix it, when it refused a request for lack of credits (402).
export function outOfCredits(error: unknown): string | undefined {
  if (!(error instanceof HonchoError) || error.status !== 402) return undefined;
  return error.message.replace(/^Payment required:\s*/, "") || "The Honcho account is out of credits.";
}

function pausePath(key: string): string {
  return join(stateDir("paused"), safe(key));
}

// Why this chat's last upload was refused, if it was.
export function pauseReason(key: string): string | undefined {
  try {
    return readFileSync(pausePath(key), "utf-8") || undefined;
  } catch {
    return undefined;
  }
}

// Records whether the chat is paused. Returns what to tell the user, once per change.
export function pauseNotice(key: string, reason?: string): string | null {
  if (reason === pauseReason(key)) return null;
  if (!reason) {
    rmSync(pausePath(key), { force: true });
    return "Honcho: memory is saving again. The messages kept while it was paused have been sent.";
  }
  mkdirSync(stateDir("paused"), { recursive: true, mode: 0o700 });
  writeFileSync(pausePath(key), reason, { mode: 0o600 });
  return `Honcho: memory is paused. ${reason} This chat's messages are kept and will be sent when it can save again.`;
}
