import { resolveProject, memoryKey, type Config } from "../config.ts";
import { readRollout, type Turn } from "../transcript/codex.ts";
import { withTranscriptLock, hasCursor, readCursor, writeCursor, selectNewTurns } from "../cursor.ts";
import { enqueue } from "../queue.ts";
import { legacyKey } from "../session.ts";
import { drain } from "./flush.ts";

interface WritebackInput {
  session_id?: string;
  cwd?: string;
  transcript_path?: string;
}

// Pure-local: pull the rollout turns not yet captured into the queue and
// advance the rollout cursor. No network — returns how many were enqueued.
export function capture(key: string, rolloutPath: string, cursor = key): number {
  return captureTurns(key, readRollout(rolloutPath), cursor);
}

export function captureTurns(key: string, turns: Turn[], cursor: string): number {
  const { fresh, nextCursor } = selectNewTurns(turns, readCursor(cursor));
  if (fresh.length === 0) return 0;
  enqueue(
    key,
    fresh.map((t) => ({ role: t.role, text: t.text, at: t.at })),
  );
  writeCursor(cursor, nextCursor);
  return fresh.length;
}

// The cursor describes a source transcript, not a destination. Replaying the
// entire chat when a route changes would leak the old project's messages.
export function markLive(config: Config, id: string, key: string): string {
  const cursor = "live-" + id;
  if (!hasCursor(cursor)) {
    writeCursor(cursor, Math.max(readCursor(id), readCursor(legacyKey(config, id)), readCursor(key)));
  }
  return cursor;
}

export async function writeback(input: WritebackInput): Promise<string> {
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
    if (id) await withTranscriptLock(id, () => capture(key, path, markLive(config, id, key)));
    else capture(key, path);
  }
  await drain(config, cwd, id);
  return "";
}
