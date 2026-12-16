import { test, expect } from "bun:test";
import { hookPayload } from "../../src/hooks/output.ts";

test("context for an inject event becomes additionalContext", () => {
  expect(JSON.parse(hookPayload("recall", "ctx"))).toEqual({
    hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "ctx" },
  });
});

test("a notice is a systemMessage, on SessionStart and on Stop", () => {
  expect(JSON.parse(hookPayload("recall", { systemMessage: "signed out" }))).toEqual({ systemMessage: "signed out" });
  expect(JSON.parse(hookPayload("writeback", { systemMessage: "signed out" }))).toEqual({ systemMessage: "signed out" });
});

test("nothing to say prints nothing", () => {
  expect(hookPayload("writeback", "")).toBe("");
  expect(hookPayload("recall", {})).toBe("");
});
