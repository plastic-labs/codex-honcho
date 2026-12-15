import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { honchoClientOptions, loadConfig, migrateConfig } from "../src/config.ts";
import recorded from "./fixtures/legacy/codex-honcho-0.1.1.json";

// Each case was resolved by the published codex-honcho 0.1.1 (see the fixture's
// recordedWith). 0.2.0 must use the same key, server, peer, workspace and
// Codex-only settings, both on the first run (before the block is migrated) and
// after the migration has been written.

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

function resolved(cfg: Awaited<ReturnType<typeof loadConfig>>) {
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
    sessions: cfg.sessions ?? null,
  };
}

for (const c of recorded.cases) {
  test(`0.1.1 parity: ${c.name}`, async () => {
    const path = join(dir, "config.json");
    if (c.file) writeFileSync(path, JSON.stringify(c.file));
    Object.assign(process.env, c.env);

    expect(resolved(await loadConfig())).toEqual(c.expect as any);
    // The migration is written by now; reading again gives the same answer.
    expect(resolved(await loadConfig())).toEqual(c.expect as any);

    if (!c.file) {
      expect(existsSync(path)).toBe(false); // a missing file stays missing
      return;
    }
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
  expect(await migrateConfig()).toEqual(expect.arrayContaining(["apiKey", "peerName", "workspace"]));
  const file = JSON.parse(readFileSync(path, "utf-8"));
  writeFileSync(path, JSON.stringify({ ...file, apiKey: "hch-other", workspace: "ws2" }));
  const cfg = (await loadConfig())!;
  expect(cfg.apiKey).toBe("hch-root");
  expect(cfg.workspace).toBe("ws1");
});

test("an unparseable file is never written", async () => {
  const path = join(dir, "config.json");
  writeFileSync(path, "{ not json");
  expect(await migrateConfig()).toEqual([]);
  expect(readFileSync(path, "utf-8")).toBe("{ not json");
});
