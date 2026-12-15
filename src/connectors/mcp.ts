import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DEFAULT_CONFIG_PATH } from "./codex.ts";

// Honcho runs a hosted MCP server at https://mcp.honcho.dev (streamable HTTP,
// verified at the bare root — /mcp 404s). Rather than ship our own, we register
// it in ~/.codex/config.toml so Codex gets the active recall tools
// (search/chat/get_peer_context/...). Auth + identity ride as static http_headers
// read from ~/.honcho/config.json at install (Authorization + X-Honcho-*).

export const HONCHO_MCP_URL = "https://mcp.honcho.dev";

// We own a fenced region of config.toml so we can rewrite/remove it cleanly
// without parsing the whole TOML document.
const BLOCK_START = "# >>> codex-honcho (honcho mcp) >>>";
const BLOCK_END = "# <<< codex-honcho (honcho mcp) <<<";

export interface McpIdentity {
  /** Sent as a static bearer. Omitted for a Codex sign-in: its access token lasts an hour, so Codex signs the server in itself (`codex mcp login honcho`). */
  apiKey?: string;
  userName: string;
  workspaceId?: string;
  assistantName?: string;
}

// TOML basic strings use the same escaping as JSON for our inputs (keys, names,
// hch- tokens), so JSON.stringify yields a valid quoted TOML value.
function tomlString(value: string): string {
  return JSON.stringify(value);
}

function buildBlock(id: McpIdentity): string {
  // Auth + identity all ride as static http_headers. Codex rejects a top-level
  // `bearer_token` for streamable_http servers ("not supported"), so we send the
  // key as an inline `Authorization: Bearer …` header instead — same wire result,
  // and it keeps the zero-env-var install (key read from ~/.honcho/config.json).
  // X-Honcho-User-Name is required; workspace/assistant are optional.
  const headers = [
    ...(id.apiKey ? [`"Authorization" = ${tomlString(`Bearer ${id.apiKey}`)}`] : []),
    `"X-Honcho-User-Name" = ${tomlString(id.userName)}`,
  ];
  if (id.workspaceId) headers.push(`"X-Honcho-Workspace-ID" = ${tomlString(id.workspaceId)}`);
  if (id.assistantName) headers.push(`"X-Honcho-Assistant-Name" = ${tomlString(id.assistantName)}`);

  return [
    BLOCK_START,
    "[mcp_servers.honcho]",
    `url = ${tomlString(HONCHO_MCP_URL)}`,
    `http_headers = { ${headers.join(", ")} }`,
    BLOCK_END,
  ].join("\n");
}

function stripBlock(content: string): string {
  if (!content.includes(BLOCK_START)) return content;

  // Codex rewrites config.toml and parks tables it owns (e.g. [hooks.state] or
  // tool-approval prefs) inside our fence. Drop only the marker lines and the
  // tables we wrote ([mcp_servers.honcho] + its subtables); keep everything else
  // so an uninstall/reinstall never deletes config we don't own.
  //
  // Preserved lines accumulate into chunks; every removed line (a fence marker
  // or a honcho-table line) cuts a chunk boundary. We normalize blank lines only
  // at those seams and leave each preserved chunk byte-for-byte intact — never
  // touching blank lines a user (or a multiline TOML string) put in unrelated
  // config.
  const chunks: string[] = [];
  let current: string[] = [];
  let inFence = false;
  let dropTable = false;

  const cut = () => {
    if (current.length) { chunks.push(current.join("\n")); current = []; }
  };

  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === BLOCK_START) { inFence = true; dropTable = false; cut(); continue; }
    if (trimmed === BLOCK_END) { inFence = false; dropTable = false; cut(); continue; }
    if (inFence) {
      const header = trimmed.match(/^\[+\s*([^\]]+?)\s*\]+\s*(#.*)?$/);
      if (header) {
        const name = header[1];
        dropTable = name === "mcp_servers.honcho" || name.startsWith("mcp_servers.honcho.");
      }
      if (dropTable) { cut(); continue; }
    }
    current.push(line);
  }
  cut();

  const parts = chunks
    .map((c) => c.replace(/^\n+/, "").replace(/\n+$/, ""))
    .filter(Boolean);
  return parts.length ? `${parts.join("\n\n")}\n` : "";
}

// Replace any existing block with a fresh one; idempotent.
export function setMcpServer(content: string, id: McpIdentity): string {
  const base = stripBlock(content).trimEnd();
  const block = buildBlock(id);
  return base ? `${base}\n\n${block}\n` : `${block}\n`;
}

export function clearMcpServer(content: string): string {
  return stripBlock(content).trimEnd() + "\n";
}

export function hasMcpServer(content: string): boolean {
  return content.includes(BLOCK_START);
}

// The hosted MCP server only serves data held by the hosted API. For a
// self-hosted endpoint it cannot see the user's data, and registering it would
// send the self-hosted API key to mcp.honcho.dev. Returns the reason to skip
// registration, or null when registration is appropriate.
export function hostedMcpSkipReason(opts: { hostedApi: boolean; noMcpFlag: boolean }): string | null {
  if (opts.noMcpFlag) return "--no-mcp was given";
  if (!opts.hostedApi) return "the configured endpoint is self-hosted, and the hosted MCP server (mcp.honcho.dev) cannot reach its data";
  return null;
}

export function installMcpServer(id: McpIdentity, configPath: string = DEFAULT_CONFIG_PATH): void {
  mkdirSync(dirname(configPath), { recursive: true });
  const existing = existsSync(configPath) ? readFileSync(configPath, "utf-8") : "";
  writeFileSync(configPath, setMcpServer(existing, id));
}

export interface McpRegistration {
  url: string;
  /** "key" when a static bearer is registered, "oauth" when Codex signs the server in itself. */
  auth: "key" | "oauth";
}

/** What `install` registered in config.toml, or null. */
export function readMcpServer(configPath: string = DEFAULT_CONFIG_PATH): McpRegistration | null {
  if (!existsSync(configPath)) return null;
  const content = readFileSync(configPath, "utf-8");
  const start = content.indexOf(BLOCK_START);
  if (start < 0) return null;
  const end = content.indexOf(BLOCK_END, start);
  const block = content.slice(start, end < 0 ? undefined : end);
  const url = block.match(/^url\s*=\s*"([^"]*)"/m)?.[1];
  if (!url) return null;
  return { url, auth: /"Authorization"\s*=/.test(block) ? "key" : "oauth" };
}

export function removeMcpServer(configPath: string = DEFAULT_CONFIG_PATH): boolean {
  if (!existsSync(configPath)) return false;
  const existing = readFileSync(configPath, "utf-8");
  if (!hasMcpServer(existing)) return false;
  writeFileSync(configPath, clearMcpServer(existing));
  return true;
}
