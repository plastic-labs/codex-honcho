import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { honchoClientOptions, loadConfig, saveConfig } from "../src/config.ts";
import recorded from "./fixtures/legacy/codex-honcho-0.1.1.json";

// Each case was resolved by the published codex-honcho 0.1.1, before and after a settings write migrates hosts.codex.

const ENV_KEYS = ["HONCHO_API_KEY", "HONCHO_PEER_NAME", "HONCHO_CONFIG_DIR", "HONCHO_CONFIG_PATH", "HONCHO_WORKSPACE", "HONCHO_AI_PEER", "HONCHO_BASE_URL", "USER"];
const saved: Record<string, string | undefined> = {};
let dir = "";

beforeEach(() => {
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  process.env.USER = "osuser";
  dir = mkdtempSync(join(tmpdir(), "codex-honcho-legacy-"));
  process.env.HONCHO_CONFIG_DIR = dir;
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

function resolved(cfg: ReturnType<typeof loadConfig>) {
  if (!cfg) return null;
  return {
    apiKey: cfg.apiKey,
    // 0.1.1 passed the SDK a /v3-suffixed URL; the SDK now adds /v3 to the origin itself.
    baseURL: `${honchoClientOptions(cfg).baseURL}/v3`,
    peerName: cfg.peerName,
    workspace: cfg.workspace,
    aiPeer: cfg.aiPeer,
    injectPerPrompt: cfg.injectPerPrompt,
    sessionStrategy: cfg.sessionStrategy,
    saveMessages: cfg.saveMessages,
    enabled: cfg.enabled,
    sessions: cfg.sessions && Object.keys(cfg.sessions).length ? cfg.sessions : null,
  };
}

for (const c of recorded.cases) {
  test(`0.1.1 parity: ${c.name}`, async () => {
    const path = join(dir, "config.json");
    if (c.file) writeFileSync(path, JSON.stringify(c.file));
    Object.assign(process.env, c.env);

    expect(resolved(loadConfig(dir))).toEqual(c.expect as any);
    expect(existsSync(path)).toBe(!!c.file); // reading never writes
    if (!c.file) return;

    await saveConfig({});
    expect(resolved(loadConfig(dir))).toEqual(c.expect as any);
    // Only hosts.codex changed: the top level and other hosts are as they were.
    const after = JSON.parse(readFileSync(path, "utf-8"));
    const before = c.file as Record<string, any>;
    const strip = (f: Record<string, any>) => {
      const { hosts, ...top } = f;
      const { codex, ...others } = hosts ?? {};
      return { top, others };
    };
    expect(strip(after)).toEqual(strip(before));
    expect(after.hosts.codex.schemaVersion).toBe(2);
  });
}

test("a migrated block no longer follows later top-level writes", async () => {
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify({ apiKey: "hch-root", peerName: "alice", workspace: "ws1" }));
  await saveConfig({});
  const file = JSON.parse(readFileSync(path, "utf-8"));
  writeFileSync(path, JSON.stringify({ ...file, apiKey: "hch-other", workspace: "ws2" }));
  const cfg = loadConfig(dir)!;
  expect(cfg.apiKey).toBe("hch-root");
  expect(cfg.workspace).toBe("ws1");
});

test("an unparseable file is never written", async () => {
  const path = join(dir, "config.json");
  writeFileSync(path, "{ not json");
  await expect(saveConfig({})).rejects.toThrow("Invalid Honcho configuration");
  expect(readFileSync(path, "utf-8")).toBe("{ not json");
});
