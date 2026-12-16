import { test, expect, beforeEach, afterEach, mock } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { enqueue, sentCount, pendingCount, setSentCount } from "../../src/queue.ts";
import { loadConfig, memoryKey } from "../../src/config.ts";
import { lockPath } from "../../src/hooks/flush.ts";

// Captured by the mocked memory boundary so flush never hits the network.
interface SentMsg {
  peer: "user" | "ai";
  text: string;
  opts?: { createdAt?: string; metadata?: { type?: string } };
}
let batches: SentMsg[][] = [];
let addCalls = 0;
let failOnCalls = new Set<number>();

mock.module("../../src/memory.ts", () => ({
  getSession: async () => ({
    session: {
      addMessages: async (msgs: SentMsg[]) => {
        addCalls += 1;
        if (failOnCalls.has(addCalls)) throw new Error("simulated upload failure");
        batches.push(msgs);
      },
    },
    userPeer: { message: (text: string, opts?: SentMsg["opts"]) => ({ peer: "user", text, opts }) },
    aiPeer: { message: (text: string, opts?: SentMsg["opts"]) => ({ peer: "ai", text, opts }) },
  }),
}));

const savedDir = process.env.HONCHO_CONFIG_DIR;
let dir = "";
let key = "";
const CWD = "/repo/proj";
const FLUSH_INPUT = { cwd: CWD, session_id: "s1" };

async function runFlush() {
  const { flush } = await import("../../src/hooks/flush.ts");
  return flush(FLUSH_INPUT);
}

function manyEntries(n: number) {
  return Array.from({ length: n }, (_, i) => ({ role: "user" as const, text: `m${i}`, at: "2026-06-09T00:00:00Z" }));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "codex-honcho-flush-"));
  process.env.HONCHO_CONFIG_DIR = dir;
  writeFileSync(join(dir, "config.json"), JSON.stringify({ apiKey: "hch-test", peerName: "tester" }));
  key = memoryKey(loadConfig(CWD)!, CWD, FLUSH_INPUT.session_id);
  batches = [];
  addCalls = 0;
  failOnCalls = new Set();
});

afterEach(() => {
  if (savedDir === undefined) delete process.env.HONCHO_CONFIG_DIR;
  else process.env.HONCHO_CONFIG_DIR = savedDir;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {}
});

test("drains all pending entries and advances the sent marker to the total", async () => {
  enqueue(key, [
    { role: "user", text: "hello", at: "2026-06-09T00:00:00Z" },
    { role: "assistant", text: "hi back", at: "2026-06-09T00:00:01Z" },
  ]);

  await runFlush();

  expect(batches.flat().map((m) => m.text)).toEqual(["hello", "hi back"]);
  expect(sentCount(key)).toBe(2);
  expect(pendingCount(key)).toBe(0);
});

test("nothing pending → no upload", async () => {
  await runFlush();
  expect(addCalls).toBe(0);
  expect(batches).toEqual([]);
});

test("a small queue drains in a single call", async () => {
  enqueue(key, manyEntries(60));

  await runFlush();

  expect(addCalls).toBe(1);
  expect(batches[0].length).toBe(60);
  expect(sentCount(key)).toBe(60);
});

test("splits a backlog into calls of at most 100 messages, on entry boundaries", async () => {
  enqueue(key, manyEntries(150));

  await runFlush();

  expect(addCalls).toBe(2);
  expect(batches.map((b) => b.length)).toEqual([100, 50]);
  expect(sentCount(key)).toBe(150);
});

test("a mid-drain failure keeps completed entries and resends only the remainder", async () => {
  enqueue(key, manyEntries(150));
  failOnCalls = new Set([2]); // first batch lands, second throws

  await expect(runFlush()).rejects.toThrow();

  // First batch's marker advanced; the failed batch is still pending.
  expect(sentCount(key)).toBe(100);
  expect(pendingCount(key)).toBe(50);

  // Retry: only the remaining 50 go up, no re-send of the first 100.
  batches = [];
  await runFlush();
  expect(batches.flat().length).toBe(50);
  expect(batches.flat().map((m) => m.text)).toEqual(
    Array.from({ length: 50 }, (_, i) => `m${100 + i}`),
  );
  expect(sentCount(key)).toBe(150);
});

test("a first-chunk failure leaves the marker at zero so the whole batch retries", async () => {
  enqueue(key, manyEntries(10));
  failOnCalls = new Set([1]);

  await expect(runFlush()).rejects.toThrow();
  expect(sentCount(key)).toBe(0);
  expect(pendingCount(key)).toBe(10);

  batches = [];
  failOnCalls = new Set();
  await runFlush();
  expect(batches.flat().length).toBe(10);
  expect(sentCount(key)).toBe(10);
});

test("tool entries get a [tool] prefix and type metadata; user/assistant route to the right peer", async () => {
  enqueue(key, [
    { role: "user", text: "do the thing", at: "2026-06-09T00:00:00Z" },
    { role: "tool", text: "ran: bun test", at: "2026-06-09T00:00:01Z" },
    { role: "assistant", text: "done", at: "2026-06-09T00:00:02Z" },
  ]);

  await runFlush();
  const msgs = batches.flat();

  expect(msgs[0]).toMatchObject({ peer: "user", text: "do the thing", opts: { createdAt: "2026-06-09T00:00:00Z" } });
  expect(msgs[1]).toMatchObject({ peer: "ai", text: "[tool] ran: bun test", opts: { metadata: { type: "tool" } } });
  expect(msgs[2]).toMatchObject({ peer: "ai", text: "done" });
  expect(msgs[0].opts?.metadata).toBeUndefined();
});

test("splits an oversized message into parts instead of dropping the tail", async () => {
  enqueue(key, [{ role: "user", text: "x".repeat(30000), at: "2026-06-09T00:00:00Z" }]);
  await runFlush();

  const msgs = batches.flat();
  expect(msgs.length).toBe(2); // ~24000 + remainder, each labeled
  expect(msgs.every((m) => m.text.length <= 24000)).toBe(true);
  // Nothing lost: strip the part labels and the original reassembles.
  const rejoined = msgs.map((m) => m.text.replace(/^\[part \d+\/\d+\] /, "")).join("");
  expect(rejoined).toBe("x".repeat(30000));
  // Still one queue entry → marker advances by 1, not by message count.
  expect(sentCount(key)).toBe(1);
});

test("an ordinary long turn stays a single message", async () => {
  enqueue(key, [{ role: "user", text: "x".repeat(20000), at: "2026-06-09T00:00:00Z" }]);
  await runFlush();

  const msgs = batches.flat();
  expect(msgs.length).toBe(1);
  expect(msgs[0].text).toBe("x".repeat(20000)); // no part label, no split
  expect(sentCount(key)).toBe(1);
});

test("keeps every upload call within Honcho's 100-message limit", async () => {
  // 49 single-message entries build the batch to 49, then one entry whose parts
  // would overflow 100 forces a pre-flush at the entry boundary.
  enqueue(key, manyEntries(49));
  enqueue(key, [{ role: "user", text: "x".repeat(60 * 24000), at: "2026-06-09T00:00:00Z" }]);

  await runFlush();

  expect(batches.every((batch) => batch.length <= 100)).toBe(true);
  expect(batches[0].length).toBe(49); // pre-flushed at the boundary before the big entry
  expect(sentCount(key)).toBe(50);
  expect(pendingCount(key)).toBe(0);
});

test("clamps a single giant entry to one upload call, never resending it", async () => {
  // ~125 parts unclamped; clamped to the 100-message ceiling so it fits one call.
  enqueue(key, [{ role: "user", text: "x".repeat(3_000_000), at: "2026-06-09T00:00:00Z" }]);

  await runFlush();

  expect(addCalls).toBe(1);
  expect(batches[0].length).toBe(100);
  // One queue entry, fully uploaded → marker advances by exactly 1.
  expect(sentCount(key)).toBe(1);
  expect(pendingCount(key)).toBe(0);
});

test("skips when a live process already holds the lock", async () => {
  enqueue(key, [{ role: "user", text: "queued", at: "2026-06-09T00:00:00Z" }]);
  // Our own pid is alive, so acquireLock sees a live owner and bails.
  writeFileSync(lockPath(key), String(process.pid));

  await runFlush();

  expect(addCalls).toBe(0);
  expect(sentCount(key)).toBe(0);
});

test("takes over a lock owned by a dead process", async () => {
  enqueue(key, [{ role: "user", text: "queued", at: "2026-06-09T00:00:00Z" }]);
  // PID 0x7fffffff is not a real process; acquireLock should reclaim the lock.
  writeFileSync(lockPath(key), "2147483646");

  await runFlush();

  expect(addCalls).toBe(1);
  expect(sentCount(key)).toBe(1);
});

test("does not upload when saveMessages is disabled", async () => {
  writeFileSync(join(dir, "config.json"), JSON.stringify({ apiKey: "hch-test", peerName: "tester", saveMessages: false }));
  enqueue(key, [{ role: "user", text: "queued", at: "2026-06-09T00:00:00Z" }]);

  await runFlush();
  expect(addCalls).toBe(0);
  expect(sentCount(key)).toBe(0);
});

test("sub-agent metadata from the queue rides on the Honcho message, beside the tool type", async () => {
  enqueue(key, [
    { role: "assistant", text: "391", at: "2026-12-15T00:00:00Z", metadata: { subagent: true, parent_session_id: "parent-1" } },
    { role: "tool", text: "ran: make", at: "2026-12-15T00:00:01Z" },
    { role: "user", text: "plain", at: "2026-12-15T00:00:02Z" },
  ]);
  await runFlush();
  const sent = batches.flat();
  expect(sent[0]).toMatchObject({ peer: "ai", text: "391", opts: { metadata: { subagent: true, parent_session_id: "parent-1" } } });
  expect(sent[1].opts?.metadata).toEqual({ type: "tool" });
  expect(sent[2].opts?.metadata).toBeUndefined();
});
