import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { copyFileSync, mkdirSync, existsSync, rmSync } from "node:fs";
import { dispatch, isVerb } from "../src/dispatch.ts";
import {
  installCodexHooks,
  removeCodexHooks,
  hasCodexHooks,
  codexHome,
  DEFAULT_HOOKS_PATH,
  DEFAULT_CONFIG_PATH,
} from "../src/connectors/codex.ts";
import { installMcpServer, removeMcpServer, readMcpServer, hostedMcpSkipReason, HONCHO_MCP_URL, type McpIdentity } from "../src/connectors/mcp.ts";
import { installSkill, removeSkill, hasSkill } from "../src/connectors/skill.ts";
import {
  HOST,
  configPath,
  envFor,
  honchoSessionUrl,
  loadSettings,
  memoryKey,
  migrateConfig,
  resolveCredential,
  sessionName,
  usesHostedApi,
  type Settings,
} from "../src/config.ts";
import { describeCredential, login, logout, LOGIN_HINT } from "../src/auth.ts";
import { readConfigFile, saveHost, type Credential } from "@honcho-ai/harness-plugin-core";
import { pendingCount } from "../src/queue.ts";
import { hookPayload } from "../src/hooks/output.ts";

const command = process.argv[2] ?? "";

// Read all of stdin (the hook payload Codex pipes in). Node-compatible so the
// bundled build runs under plain `node`; returns "" for an interactive TTY so a
// manual run doesn't hang waiting for EOF.
async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Uint8Array[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Uint8Array);
  return Buffer.concat(chunks).toString("utf8");
}

async function runHook(verb: string): Promise<void> {
  const stdin = await readStdin();
  if (!isVerb(verb)) return;

  try {
    const payload = hookPayload(verb, await dispatch(verb, stdin));
    if (payload) process.stdout.write(payload + "\n");
  } catch {
    // Never surface a hook failure to Codex.
  }
}

function mcpIdentity(settings: Settings, cred: Credential | null): McpIdentity | null {
  if (!cred) return null;
  return {
    // A Codex sign-in's access token lasts an hour; Codex signs the MCP server in itself.
    ...(cred.source === "oauth" ? {} : { apiKey: cred.token }),
    userName: settings.peerName,
    workspaceId: settings.workspace,
    assistantName: settings.aiPeer,
  };
}

// The shell command each Codex hook runs. Wire hooks to an entry's *absolute*
// path (PATH-independent; Codex's hook runner may have a minimal PATH). The
// bundled build is JS run under `node` (no bun required); a local/dev clone is
// TypeScript run under `bun`. Detect which by the entry's extension.
function hookInvoke(entry: string): (verb: string) => string {
  const runner = entry.endsWith(".ts") ? "bun run" : "node";
  return (verb) => `${runner} ${JSON.stringify(entry)} ${verb}`;
}

// Resolve the entry the hooks should point at. A dev/clone `.ts` entry lives in
// a stable repo checkout, so wire hooks straight to it. The bundled `.mjs`,
// however, runs from an *ephemeral* location when installed via `npx` (the npm
// `_npx` cache, which is garbage-collected) or a node_modules that may later be
// pruned — hooks pinned there silently stop firing once it's gone. Copy the
// self-contained bundle (+ its skill asset) into a stable home under CODEX_HOME
// and wire hooks to that copy instead.
function stableEntry(): string {
  // The running module's real path (import.meta.url, not process.argv[1] — that's
  // the bin/ symlink under npm, whose dirname isn't where dist assets live).
  const self = fileURLToPath(import.meta.url);
  if (self.endsWith(".ts")) return self; // dev/clone: the repo .ts entry is stable

  const home = join(codexHome(), "honcho");
  mkdirSync(home, { recursive: true });
  const dest = join(home, "codex-honcho.mjs");
  copyFileSync(self, dest);

  // Stage the skill asset (build.mjs ships it at dist/skills/) beside the bundle so
  // a re-run from the staged copy resolves it via the same import.meta.url anchor.
  const destSkill = join(home, "skills", "honcho-memory", "SKILL.md");
  mkdirSync(dirname(destSkill), { recursive: true });
  copyFileSync(join(dirname(self), "skills", "honcho-memory", "SKILL.md"), destSkill);
  return dest;
}

// Record the resolved key and peer in hosts.codex, as 0.1.x recorded them at
// the top level: a HONCHO_API_KEY with nothing on file is kept so hooks work
// without the variable, and the peer name is pinned. Never overwrites either.
async function persistHonchoConfig(env = envFor()): Promise<void> {
  const block = readConfigFile(env).hosts?.[HOST] ?? {};
  const patch: Record<string, string> = {};
  if (env.HONCHO_API_KEY && !block.apiKey && !block.oauth) patch.apiKey = env.HONCHO_API_KEY;
  if (!block.peerName) patch.peerName = loadSettings(env).peerName;
  if (!Object.keys(patch).length) return;
  await saveHost(configPath(env), HOST, patch);
  console.log(`Saved Honcho config → ${configPath(env)} (hosts.${HOST})`);
}

function ask(question: string): Promise<string> {
  return new Promise((resolve) => {
    process.stdout.write(question);
    process.stdin.setEncoding("utf8");
    process.stdin.once("data", (d) => {
      process.stdin.pause();
      resolve(String(d).trim());
    });
  });
}

async function runLogin(): Promise<boolean> {
  try {
    await login({ log: (l) => console.log(l) });
    return true;
  } catch (e) {
    console.error(`Sign-in failed: ${(e as Error).message}`);
    return false;
  }
}

function mcpLine(): string {
  const reg = readMcpServer();
  if (!reg) return "not registered";
  return reg.auth === "key"
    ? `${reg.url} (API key in ${DEFAULT_CONFIG_PATH})`
    : `${reg.url} (Codex signs it in: \`codex mcp login honcho\`)`;
}

async function credentialLines(): Promise<{ settings: Settings; cred: Credential | null; lines: string[] }> {
  const env = envFor();
  try {
    await migrateConfig(env);
  } catch {}
  const settings = loadSettings(env);
  const cred = await resolveCredential(settings, env);
  const hosted = usesHostedApi(settings);
  return {
    settings,
    cred,
    lines: [
      `config: ${configPath(env)} (hosts.${HOST})`,
      `credential: ${describeCredential(cred, { hosted, file: readConfigFile(env) })}`,
      `hook API host: ${settings.baseUrl}`,
      `MCP host: ${mcpLine()}`,
    ],
  };
}

const flags = process.argv.slice(3);

switch (command) {
  case "install": {
    try {
      await migrateConfig();
      await persistHonchoConfig();
    } catch (e) {
      console.error(`Could not update ${configPath()}: ${(e as Error).message}`);
    }
    // Stage the bundle to a stable home BEFORE installing the skill, while
    // process.argv[1] still points at the original (npx) dist with its assets.
    const entry = stableEntry();
    installCodexHooks({ invoke: hookInvoke(entry) });
    console.log(`Installed Codex hooks → ${DEFAULT_HOOKS_PATH}`);
    console.log(`Enabled [features].hooks → ${DEFAULT_CONFIG_PATH}`);
    console.log(`Installed memory skill → ${installSkill()}`);

    let { settings, cred } = await credentialLines();
    const hostedApi = usesHostedApi(settings);
    if (!cred && hostedApi) {
      console.log(describeCredential(null, { hosted: true, file: readConfigFile(envFor()) }).replace(/^none[.:] ?/, "No Honcho credential for Codex. "));
      if (process.stdin.isTTY && process.stdout.isTTY && !flags.includes("--no-login")) {
        const answer = await ask("Sign in to Honcho now? [Y/n] ");
        if (!/^n/i.test(answer) && (await runLogin())) cred = await resolveCredential(settings);
      }
    }

    const skipReason = hostedMcpSkipReason({ hostedApi, noMcpFlag: flags.includes("--no-mcp") });
    const id = mcpIdentity(settings, cred);
    if (skipReason) {
      // A self-hosted endpoint can't use a hosted block left by an earlier install
      // (e.g. before the endpoint changed), and that block holds an API key. Clear it.
      const cleared = !hostedApi && removeMcpServer();
      console.log(`Skipped MCP registration — ${skipReason}.${cleared ? ` Removed the existing hosted MCP entry from ${DEFAULT_CONFIG_PATH}.` : ""}`);
    } else if (id) {
      installMcpServer(id);
      console.log(`Registered Honcho MCP (${new URL(HONCHO_MCP_URL).host}) → ${DEFAULT_CONFIG_PATH}`);
      if (!id.apiKey) console.log("The MCP server signs in on its own: run `codex mcp login honcho` once.");
    } else {
      console.log(`Skipped MCP registration — no Honcho credential. ${hostedApi ? `${LOGIN_HINT[0].toUpperCase()}${LOGIN_HINT.slice(1)}` : "Set HONCHO_API_KEY or hosts.codex.apiKey"}, then re-run install.`);
    }

    const after = await credentialLines();
    for (const line of after.lines.slice(1)) console.log(line);
    break;
  }
  case "login": {
    const ok = await runLogin();
    if (ok && readMcpServer()?.auth === "key") {
      console.log("Re-run `codex-honcho install` to switch the MCP server to the sign-in.");
    }
    process.exit(ok ? 0 : 1);
  }
  case "logout": {
    const removed = await logout();
    console.log(removed ? `Signed out. Removed hosts.${HOST}.oauth from ${configPath()}.` : "Not signed in.");
    break;
  }
  case "remove":
  case "uninstall": {
    const hooksGone = removeCodexHooks();
    const mcpGone = removeMcpServer();
    const skillGone = removeSkill();
    // Drop the staged bundle home (no-op for a dev/clone install, which has none).
    const stagedHome = join(codexHome(), "honcho");
    const stagedGone = existsSync(stagedHome);
    if (stagedGone) rmSync(stagedHome, { recursive: true, force: true });
    console.log(hooksGone || mcpGone || skillGone || stagedGone ? "Removed codex-honcho hooks, MCP registration, and skill." : "No codex-honcho install found.");
    break;
  }
  case "status": {
    console.log(hasCodexHooks() ? "codex-honcho hooks: installed" : "codex-honcho hooks: not installed");
    console.log(hasSkill() ? "memory skill: installed" : "memory skill: not installed");
    const { settings: cfg, cred, lines } = await credentialLines();
    for (const line of lines) console.log(line);
    if (cred) {
      const key = memoryKey(cfg, process.cwd());
      console.log(`queue (${key}): ${pendingCount(key)} pending upload`);
      // Deep link to inspect what actually landed server-side. We have no live
      // Codex session id here, so chat-instance can't resolve to one session —
      // link to the session for the other strategies, else the workspace view.
      const link =
        cfg.sessionStrategy === "chat-instance"
          ? honchoSessionUrl(cfg.workspace, "").replace(/&session=$/, "")
          : honchoSessionUrl(cfg.workspace, sessionName(cfg, process.cwd()));
      console.log(`view in Honcho: ${link}`);
    }
    break;
  }
  default:
    await runHook(command);
}

process.exit(0);
