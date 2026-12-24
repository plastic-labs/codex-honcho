import { codexVersion, resolveProject, memoryKey, SignInExpired, type Config } from "../config.ts";
import { expiredSignInNotice } from "../auth.ts";
import { outOfCredits, pauseNotice } from "../credits.ts";
import type { HookResult } from "./output.ts";
import { migrateLegacyCursor, readRollout, type Turn } from "../transcript/codex.ts";
import { withTranscriptLock, hasCursor, readCursorState, writeCursor, selectNewTurns } from "../cursor.ts";
import { enqueue } from "../queue.ts";
import { legacyKey } from "../session.ts";
import { drain } from "./flush.ts";

interface WritebackInput {
  session_id?: string;
  cwd?: string;
  transcript_path?: string;
  model?: string;
  hook_event_name?: string;
}

// A cursor written before per-block filtering counts turns under the old
// filter. It marks a position in its rollout, so it is converted against that
// rollout; without the rollout it cannot be, and null says so.
function cursorPosition(name: string, rolloutPath?: string): number | null {
  const state = readCursorState(name);
  if (!state.legacy || state.count === 0) return state.count;
  return rolloutPath ? migrateLegacyCursor(rolloutPath, state.count) : null;
}

// Pure-local: pull the rollout turns not yet captured into the queue and
// advance the rollout cursor. No network — returns how many were enqueued.
export function capture(key: string, rolloutPath: string, cursor = key): number {
  return captureTurns(key, readRollout(rolloutPath), cursor, rolloutPath);
}

export function captureTurns(key: string, turns: Turn[], cursor: string, rolloutPath?: string): number {
  const { fresh, nextCursor } = selectNewTurns(turns, cursorPosition(cursor, rolloutPath) ?? readCursorState(cursor).count);
  if (fresh.length === 0) return 0;
  enqueue(
    key,
    fresh.map((t) => ({ role: t.role, text: t.text, at: t.at, ...(t.metadata && { metadata: t.metadata }) })),
  );
  writeCursor(cursor, nextCursor);
  return fresh.length;
}

// The cursor describes a source transcript, not a destination. Replaying the
// entire chat when a route changes would leak the old project's messages.
// An older cursor counted under the previous transcript filter is converted
// against the rollout; until a hook supplies the rollout, the live cursor waits.
export function markLive(config: Config, id: string, key: string, rolloutPath?: string): string {
  const cursor = "live-" + id;
  if (!hasCursor(cursor)) {
    const positions = [id, legacyKey(config, id), key].map((name) => cursorPosition(name, rolloutPath));
    if (positions.every((p) => p !== null)) writeCursor(cursor, Math.max(...(positions as number[])));
  }
  return cursor;
}

export async function writeback(input: WritebackInput): Promise<HookResult> {
  const cwd = input.cwd || process.cwd();
  const { config, captureDisabled, invalid, local } = resolveProject(cwd);
  const { session_id: id, transcript_path: path } = input;
  if (!config?.enabled || !config.saveMessages) {
    // Remember only the position, never the text, so re-enabling capture
    // midway through a chat cannot upload turns from the disabled interval.
    if (id && path && (captureDisabled || invalid || local)) {
      await withTranscriptLock(id, () => {
        const count = readRollout(path).length;
        if (count) writeCursor("live-" + id, count);
      });
    }
    return "";
  }
  const key = memoryKey(config, cwd, id);
  if (path) {
    if (id) await withTranscriptLock(id, () => capture(key, path, markLive(config, id, key, path)));
    else capture(key, path);
  }
  let notice: string | null = null;
  // A one-time notice at session end would reach nobody: leave it for the next turn.
  const ending = input.hook_event_name === "SessionEnd";
  try {
    const sent = await drain(config, cwd, id, { model: input.model, hostVersion: codexVersion(path) });
    if (sent && !ending) notice = pauseNotice(key);
  } catch (e) {
    const reason = outOfCredits(e);
    if (reason) notice = ending ? null : pauseNotice(key, reason);
    else if (e instanceof SignInExpired) notice = expiredSignInNotice(e.credential);
    else throw e;
  }
  return notice ? { systemMessage: notice } : "";
}
