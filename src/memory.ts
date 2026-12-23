import { Honcho } from "@honcho-ai/sdk";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { honchoClientOptions, refreshCredential, type ClientContext, type Config } from "./config.ts";
import { sessionScopes } from "./session.ts";
import { stateDir } from "./state.ts";

export async function clientFor(config: Config, timeout = 8000, ctx: ClientContext = {}) {
  await refreshCredential(config);
  return new Honcho({ ...honchoClientOptions(config, ctx), timeout });
}

// SessionStart can be skipped, or a chat can change its destination before
// Stop. Check membership on first use of each route. Reattaching an existing
// scope schedules an expensive backfill of the shared session's history.
export async function getSession(config: Config, name: string, cwd: string, key: string, ctx: ClientContext = {}) {
  const honcho = await clientFor(config, 8000, ctx);
  const scopes = sessionScopes(config, cwd);
  const dir = stateDir("joined");
  const marker = join(dir, key);
  let joined = false;
  try {
    joined = readFileSync(marker, "utf8") === JSON.stringify(scopes);
  } catch {
    /* first visit */
  }
  const open = async () => {
    if (joined) return honcho.session(name);
    const page = await honcho.sessions({ filters: { id: name }, includeScopes: true, size: 1 });
    const current = page.items.find((item) => item.id === name);
    const missing = scopes.filter((scope) => !current?.scopes?.includes(scope));
    const session = await honcho.session(name, {
      peers: [config.peerName, config.aiPeer],
      ...(missing.length ? { scopes: missing } : {}),
    });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(marker, JSON.stringify(scopes), { mode: 0o600 });
    return session;
  };
  const [session, userPeer, aiPeer] = await Promise.all([
    open(),
    honcho.peer(config.peerName),
    honcho.peer(config.aiPeer),
  ]);
  return { session, userPeer, aiPeer };
}

interface ContextResult {
  representation?: string | null;
  peerCard?: string[] | null;
}

// Render a context result as a plain-text block. Codex injects a hook's stdout
// into the model as developer context, so we print rather than return JSON.
export function renderContext(context: ContextResult | null, peerName: string, max = 8): string {
  if (!context) return "";
  const parts: string[] = [];

  const rep = context.representation;
  if (typeof rep === "string" && rep.trim()) {
    const lines = rep
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"))
      .slice(0, max)
      .map((l) => l.replace(/^[-*]\s*/, "").replace(/^\[.*?\]\s*/, ""));
    if (lines.length) parts.push(lines.map((l) => `- ${l}`).join("\n"));
  }

  if (context.peerCard?.length) {
    parts.push(`Profile: ${context.peerCard.join("; ")}`);
  }

  if (!parts.length) return "";
  return `<honcho-memory peer="${peerName}">\n${parts.join("\n")}\n</honcho-memory>`;
}
