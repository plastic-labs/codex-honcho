import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { codexVersion, honchoClientOptions, type Config } from "../src/config.ts";
import pkg from "../package.json" with { type: "json" };

const config = {
  apiKey: "k",
  baseUrl: "https://api.honcho.dev",
  workspace: "codex",
} as Config;

test("the client gets the origin (the SDK adds /v3) and the telemetry headers", () => {
  const opts = honchoClientOptions(config, { model: "gpt-5.6-terra", hostVersion: "0.177.4" });
  expect(opts.baseURL).toBe("https://api.honcho.dev");
  expect(opts.defaultHeaders).toEqual({
    "X-Honcho-Host": `codex/0.177.4 (${process.platform})`,
    "X-Honcho-Plugin": `codex-honcho/${pkg.version}`,
    "X-Honcho-Agent-Model": "gpt-5.6-terra",
  });
});

test("unknown Codex version and model are left out", () => {
  expect(honchoClientOptions(config).defaultHeaders).toEqual({
    "X-Honcho-Host": `codex (${process.platform})`,
    "X-Honcho-Plugin": `codex-honcho/${pkg.version}`,
  });
});

test("the Codex version comes from the rollout's session_meta", () => {
  const path = join(mkdtempSync(join(tmpdir(), "codex-honcho-ver-")), "r.jsonl");
  writeFileSync(path, JSON.stringify({ type: "session_meta", payload: { cli_version: "0.177.4" } }) + "\n");
  expect(codexVersion(path)).toBe("0.177.4");
  expect(codexVersion(join(path, "missing"))).toBeUndefined();
  expect(codexVersion(undefined)).toBeUndefined();
});
