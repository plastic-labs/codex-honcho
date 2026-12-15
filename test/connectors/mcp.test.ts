import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setMcpServer, clearMcpServer, hasMcpServer, hostedMcpSkipReason, readMcpServer, HONCHO_MCP_URL } from "../../src/connectors/mcp.ts";

const id = { apiKey: "hch-secret", userName: "testuser", workspaceId: "codex", assistantName: "codex" };

test("setMcpServer writes a native HTTP honcho mcp block with creds and headers", () => {
  const out = setMcpServer("", id);
  expect(out).toContain("[mcp_servers.honcho]");
  expect(out).toContain(`url = "${HONCHO_MCP_URL}"`);
  // Codex rejects a top-level bearer_token for streamable_http — the key rides
  // as an inline Authorization header inside http_headers instead.
  expect(out).toContain('"Authorization" = "Bearer hch-secret"');
  expect(out).not.toContain("bearer_token");
  expect(out).toContain('"X-Honcho-User-Name" = "testuser"');
  expect(out).toContain('"X-Honcho-Workspace-ID" = "codex"');
  // Native transport — no mcp-remote/npx bridge.
  expect(out).not.toContain("mcp-remote");
  expect(out).not.toContain("command =");
  expect(hasMcpServer(out)).toBe(true);
});

test("optional headers are omitted when absent", () => {
  const out = setMcpServer("", { apiKey: "k", userName: "testuser" });
  expect(out).not.toContain("X-Honcho-Workspace-ID");
  expect(out).not.toContain("X-Honcho-Assistant-Name");
});

test("setMcpServer is idempotent — one block after repeated writes", () => {
  let out = setMcpServer("", id);
  out = setMcpServer(out, id);
  out = setMcpServer(out, { ...id, apiKey: "hch-rotated" });
  expect(out.match(/\[mcp_servers\.honcho\]/g)).toHaveLength(1);
  // Latest creds win.
  expect(out).toContain("hch-rotated");
  expect(out).not.toContain("hch-secret");
});

test("preserves the user's surrounding config", () => {
  const base = 'model = "o3"\n\n[features]\nhooks = true\n';
  const out = setMcpServer(base, id);
  expect(out).toContain('model = "o3"');
  expect(out).toContain("[features]");
  expect(out).toContain("[mcp_servers.honcho]");
});

test("clearMcpServer removes only our block", () => {
  const base = 'model = "o3"\n';
  const withBlock = setMcpServer(base, id);
  const cleared = clearMcpServer(withBlock);
  expect(hasMcpServer(cleared)).toBe(false);
  expect(cleared).toContain('model = "o3"');
});

test("clear on a file without our block is a harmless passthrough", () => {
  const base = "model = \"o3\"\n";
  expect(hasMcpServer(clearMcpServer(base))).toBe(false);
  expect(clearMcpServer(base)).toContain("model");
});

test("hostedMcpSkipReason registers the hosted server only for the hosted API", () => {
  expect(hostedMcpSkipReason({ hostedApi: true, noMcpFlag: false })).toBeNull();
  expect(hostedMcpSkipReason({ hostedApi: false, noMcpFlag: false })).toContain("self-hosted");
});

test("hostedMcpSkipReason honors --no-mcp even for the hosted API", () => {
  expect(hostedMcpSkipReason({ hostedApi: true, noMcpFlag: true })).toContain("--no-mcp");
  expect(hostedMcpSkipReason({ hostedApi: false, noMcpFlag: true })).toContain("--no-mcp");
});

test("a Codex sign-in registers the server with no static bearer, and readMcpServer tells them apart", () => {
  const dir = mkdtempSync(join(tmpdir(), "codex-honcho-mcp-"));
  const path = join(dir, "config.toml");
  writeFileSync(path, setMcpServer("", { userName: "testuser", workspaceId: "codex" }));
  const out = readFileSync(path, "utf-8");
  expect(out).not.toContain("Authorization");
  expect(out).toContain('"X-Honcho-User-Name" = "testuser"');
  expect(readMcpServer(path)).toEqual({ url: HONCHO_MCP_URL, auth: "oauth" });
  writeFileSync(path, setMcpServer(out, id));
  expect(readMcpServer(path)).toEqual({ url: HONCHO_MCP_URL, auth: "key" });
  writeFileSync(path, clearMcpServer(readFileSync(path, "utf-8")));
  expect(readMcpServer(path)).toBeNull();
});
