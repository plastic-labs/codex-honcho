import { withConfigLock } from "@honcho-ai/harness-plugin-core";
import { stateDir } from "./state.ts";
import { join } from "node:path";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { Turn } from "./transcript/codex.ts";

// Codex fires Stop every turn, so writeback runs
// repeatedly over a growing rollout. The cursor records how many turns we've
// already shipped for a session, so each Stop uploads only the new tail.

function cursorDir(): string {
  return stateDir("cursors");
}

function cursorPath(sessionId: string): string {
  const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_");
  return join(cursorDir(), `${safe}.json`);
}

export function readCursor(sessionId: string): number {
  try {
    const { count } = JSON.parse(readFileSync(cursorPath(sessionId), "utf-8"));
    return typeof count === "number" && count >= 0 ? count : 0;
  } catch {
    return 0;
  }
}

export function writeCursor(sessionId: string, count: number): void {
  mkdirSync(cursorDir(), { recursive: true, mode: 0o700 });
  writeFileSync(cursorPath(sessionId), JSON.stringify({ count, at: new Date().toISOString() }));
}

export interface Delta {
  fresh: Turn[];
  nextCursor: number;
}

// Pure: pick the turns not yet uploaded. A shrunken transcript (cursor past
// the end, e.g. a cleared session) resets to the full set.
export function selectNewTurns(turns: Turn[], cursor: number): Delta {
  const start = cursor <= turns.length ? cursor : 0;
  // Earlier versions counted AGENTS.md messages. Filter them after slicing
  // so upgrades neither skip a new user turn nor replay older messages.
  const fresh = turns.slice(start).filter(t => t.role !== "user" || !t.text.startsWith("# AGENTS.md instructions"));
  return { fresh, nextCursor: turns.length };
}

export function hasCursor(id: string): boolean {
  return existsSync(cursorPath(id));
}

// Serialize the local read/append/advance sequence across Stop, SessionEnd,
// PreCompact and imports. Network requests run outside this short lock.
export function withTranscriptLock<T>(id: string, work: () => T) {
  return withConfigLock(cursorPath("live-" + id), async () => work());
}
