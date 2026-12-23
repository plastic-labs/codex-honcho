import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AuthenticationError, HonchoError } from "@honcho-ai/sdk";
import { outOfCredits, pauseNotice, pauseReason } from "../src/credits.ts";

const REASON = "Insufficient credits. Please add credits at https://app.honcho.dev/billing or enable auto top-up.";
const savedDir = process.env.HONCHO_CONFIG_DIR;
let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "codex-honcho-credits-"));
  process.env.HONCHO_CONFIG_DIR = dir;
});

afterEach(() => {
  if (savedDir === undefined) delete process.env.HONCHO_CONFIG_DIR;
  else process.env.HONCHO_CONFIG_DIR = savedDir;
  rmSync(dir, { recursive: true, force: true });
});

test("only a 402 counts as out of credits, in Honcho's words", () => {
  expect(outOfCredits(new HonchoError(`Payment required: ${REASON}`, 402))).toBe(REASON);
  expect(outOfCredits(new AuthenticationError())).toBeUndefined();
  expect(outOfCredits(new Error("Payment required"))).toBeUndefined();
});

test("each chat is told once when it pauses and once when it resumes", () => {
  expect(pauseNotice("a")).toBeNull();
  expect(pauseNotice("a", REASON)).toContain(REASON);
  expect(pauseNotice("a", REASON)).toBeNull();
  expect(pauseReason("a")).toBe(REASON);

  expect(pauseNotice("b")).toBeNull();
  expect(pauseNotice("b", REASON)).toContain(REASON);

  expect(pauseNotice("a")).toContain("saving again");
  expect(pauseNotice("a")).toBeNull();
  expect(pauseReason("a")).toBeUndefined();
});
