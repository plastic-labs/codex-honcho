import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DEFAULT_CONFIG_PATH } from "./codex.ts";

// Codex launches our local stdio MCP server. It resolves the active cwd's Honcho
// config and calls the SDK directly, so repo-local workspace and endpoint values
// apply without putting credentials in config.toml.

// We own a fenced region of config.toml so we can rewrite/remove it cleanly
// without parsing the whole TOML document.
const BLOCK_START = "# >>> codex-honcho (honcho mcp) >>>";
const BLOCK_END = "# <<< codex-honcho (honcho mcp) <<<";

export interface McpCommand {
  command: string;
  args: string[];
}

// The generated command and argument strings use JSON-compatible escaping.
function tomlString(value: string): string {
  return JSON.stringify(value);
}

function buildBlock(invoke: McpCommand): string {
  return [
    BLOCK_START,
    "[mcp_servers.honcho]",
    `command = ${tomlString(invoke.command)}`,
    `args = ${JSON.stringify(invoke.args)}`,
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

// Codex can serialize config.toml without comments. Recognize only the two
// launch commands we generate, and Honcho's hosted server, leaving custom
// servers and options alone.
const SERVER_HEADER = /^\s*\[\s*mcp_servers\.honcho\s*\]\s*(?:#.*)?$/;

// Honcho's hosted server as codex-honcho 0.1.x (`url` plus a bearer header) or
// `honcho-cli install` (an mcp-remote bridge with the key in its args)
// registered it. Both hold an API key in config.toml; the local server replaces them.
const HOSTED = /mcp\.honcho\.dev/;

// Split config.toml lines into the [mcp_servers.honcho] table with its
// subtables, wherever they are, and everything else.
function splitHonchoTables(lines: string[]) {
  const honcho: string[] = [];
  const rest: string[] = [];
  let inHoncho = false;
  for (const line of lines) {
    const header = line.trim().match(/^\[+\s*([^\]]+?)\s*\]+\s*(#.*)?$/);
    if (header) inHoncho = header[1] === "mcp_servers.honcho" || header[1].startsWith("mcp_servers.honcho.");
    (inHoncho ? honcho : rest).push(line);
  }
  return { honcho, rest };
}

function unfencedServer(content: string) {
  const lines = content.split("\n");
  const start = lines.findIndex(line => SERVER_HEADER.test(line));
  if (start < 0) return;
  const { honcho, rest } = splitHonchoTables(lines);
  if (honcho.some(line => !line.trimStart().startsWith("#") && HOSTED.test(line))) {
    return { command: undefined, args: [] as string[], remaining: rest.join("\n") };
  }
  let end = start + 1;
  while (end < lines.length && !lines[end].trimStart().startsWith("[")) end++;
  const fields = lines.slice(start + 1, end).map(line => line.trim()).filter(Boolean);
  if (fields.length !== 2) return;
  const command = fields.find(line => /^command\s*=/.test(line))?.match(/=\s*"(node|bun)"$/)?.[1];
  const raw = fields.find(line => /^args\s*=/.test(line))?.replace(/^args\s*=\s*/, "");
  if (!command || !raw) return;
  let args: unknown;
  try {
    args = JSON.parse(raw);
  } catch {
    return;
  }
  if (!Array.isArray(args) || !args.every(arg => typeof arg === "string") || args.at(-1) !== "mcp") return;
  if (command === "node") {
    if (args.length !== 2 || !/(^|[\\/])codex-honcho\.mjs$/.test(args[0])) return;
  } else if (args.length !== 3 || args[0] !== "run" || !/(^|[\\/])codex-honcho\.ts$/.test(args[1])) {
    return;
  }
  return { command, args, remaining: [...lines.slice(0, start), ...lines.slice(end)].join("\n") };
}

// Replace any existing block with a fresh one; idempotent.
export function setMcpServer(content: string, invoke: McpCommand): string {
  const stripped = stripBlock(content);
  const existing = unfencedServer(stripped);
  if (existing?.command === invoke.command && JSON.stringify(existing.args) === JSON.stringify(invoke.args)) {
    return stripped;
  }
  const base = (existing?.remaining ?? stripped).trimEnd();
  if (base.split("\n").some(line => SERVER_HEADER.test(line))) {
    throw new Error("Existing [mcp_servers.honcho] has custom settings. Resolve the conflict in config.toml first.");
  }
  const block = buildBlock(invoke);
  return base ? `${base}\n\n${block}\n` : `${block}\n`;
}

export function clearMcpServer(content: string): string {
  const stripped = stripBlock(content);
  return (unfencedServer(stripped)?.remaining ?? stripped).trimEnd() + "\n";
}

export function hasMcpServer(content: string): boolean {
  return content.includes(BLOCK_START) || !!unfencedServer(content);
}

export function installMcpServer(invoke: McpCommand, configPath: string = DEFAULT_CONFIG_PATH): void {
  mkdirSync(dirname(configPath), { recursive: true });
  const existing = existsSync(configPath) ? readFileSync(configPath, "utf-8") : "";
  const updated = setMcpServer(existing, invoke);
  if (updated !== existing) writeFileSync(configPath, updated);
}

export function removeMcpServer(configPath: string = DEFAULT_CONFIG_PATH): boolean {
  if (!existsSync(configPath)) return false;
  const existing = readFileSync(configPath, "utf-8");
  if (!hasMcpServer(existing)) return false;
  writeFileSync(configPath, clearMcpServer(existing));
  return true;
}
