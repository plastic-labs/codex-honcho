import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { recall } from "../../src/hooks/recall.ts";
import { CLI_ONLY_MESSAGE } from "../../src/config.ts";

const ENV_KEYS = ["HONCHO_API_KEY", "HONCHO_CONFIG_DIR", "HONCHO_CONFIG_PATH", "HONCHO_BASE_URL"];
const saved: Record<string, string | undefined> = {};
let dir = "";
let cwd = "";

beforeEach(() => {
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  dir = mkdtempSync(join(tmpdir(), "codex-honcho-recall-"));
  cwd = mkdtempSync(join(tmpdir(), "codex-honcho-recall-cwd-")); // no repo-local .honcho/config.json
  process.env.HONCHO_CONFIG_PATH = join(dir, "config.json");
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const cliOnly = {
  environmentUrl: "https://api.honcho.dev",
  oauth: { accessToken: "a", refreshToken: "r", accessExpiresAt: 1, clientId: "honcho-cli", scope: "write" },
};

test("with only the honcho CLI's sign-in and no project file, session start tells the user", async () => {
  writeFileSync(process.env.HONCHO_CONFIG_PATH!, JSON.stringify(cliOnly));
  expect(await recall({ cwd, session_id: "s1" })).toEqual({ systemMessage: CLI_ONLY_MESSAGE });
});

test("with no credential at all, session start says how to sign in", async () => {
  const out = await recall({ cwd, session_id: "s1" });
  expect(typeof out === "object" && out.systemMessage).toContain("codex-honcho login");
});

test("a disabled setup stays quiet", async () => {
  writeFileSync(process.env.HONCHO_CONFIG_PATH!, JSON.stringify({ ...cliOnly, hosts: { codex: { enabled: false } } }));
  expect(await recall({ cwd, session_id: "s1" })).toBe("");
});
