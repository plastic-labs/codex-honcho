import { loadConfigDetailed, memoryKey } from "../config.ts";
import { expiredSignInNotice } from "../auth.ts";
import type { HookResult } from "./output.ts";
import { migrateLegacyCursor, readRollout } from "../transcript/codex.ts";
import { readCursorState, writeCursor, selectNewTurns } from "../cursor.ts";
import { enqueue } from "../queue.ts";
import { flush } from "./flush.ts";

interface WritebackInput {
  session_id?: string;
  cwd?: string;
  transcript_path?: string;
  model?: string;
}

// Pure-local: pull the rollout turns not yet captured into the queue and
// advance the rollout cursor. No network — returns how many were enqueued.
export function capture(key: string, rolloutPath: string): number {
  const turns = readRollout(rolloutPath);
  const state = readCursorState(key);
  const cursor = state.legacy && state.count > 0 ? migrateLegacyCursor(rolloutPath, state.count) : state.count;
  const { fresh, nextCursor } = selectNewTurns(turns, cursor);
  if (fresh.length === 0) return 0;
  enqueue(key, fresh.map((t) => ({ role: t.role, text: t.text, at: t.at, ...(t.metadata ? { metadata: t.metadata } : {}) })));
  writeCursor(key, nextCursor);
  return fresh.length;
}

// Stop / PreCompact (turn-scoped): capture this turn's new rollout tail into
// the queue, then flush inline. Codex kills detached children when the hook
// returns, so the upload must run in-process. Stop fires after the model has
// already responded, so this brief upload doesn't lag the visible turn — and
// it drains any observations queued during the turn too.
export async function writeback(input: WritebackInput): Promise<HookResult> {
  const { config, cred } = await loadConfigDetailed();
  if (!config) {
    const notice = expiredSignInNotice(cred);
    return notice ? { systemMessage: notice } : "";
  }
  if (!config.enabled || !config.saveMessages) return "";
  if (!input.transcript_path) return "";

  const cwd = input.cwd || process.cwd();
  capture(memoryKey(config, cwd, input.session_id), input.transcript_path);
  await flush({ cwd, session_id: input.session_id, model: input.model, transcript_path: input.transcript_path }, config);
  return "";
}
