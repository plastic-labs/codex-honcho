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
import { installMcpServer, removeMcpServer, type McpCommand } from "../src/connectors/mcp.ts";
import { installSkill, removeSkill, hasSkill } from "../src/connectors/skill.ts";
import { codexCredential, resolveProject, type Project } from "../src/config.ts";
import { status, setSetting, setup } from "../src/status.ts";
import { importRollouts } from "../src/import.ts";
import { runMcpServer } from "../src/mcp.ts";
import { canSignIn, describeCredential, login, logout, type CredentialState } from "../src/auth.ts";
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

// The shell command each Codex hook runs. Wire hooks to an entry's *absolute*
// path (PATH-independent; Codex's hook runner may have a minimal PATH). The
// bundled build is JS run under `node` (no bun required); a local/dev clone is
// TypeScript run under `bun`. Detect which by the entry's extension.
function hookInvoke(entry: string): (verb: string) => string {
  const runner = entry.endsWith(".ts") ? "bun run" : "node";
  return (verb) => `${runner} ${JSON.stringify(entry)} ${verb}`;
}

function mcpInvoke(entry: string): McpCommand {
  return entry.endsWith(".ts")
    ? { command: "bun", args: ["run", entry, "mcp"] }
    : { command: "node", args: [entry, "mcp"] };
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

const cwd = process.cwd();
const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));

async function credentialLine(project: Project): Promise<string | undefined> {
  const config = project.config;
  if (!config) return undefined;
  const cred: CredentialState | null =
    config.auth === "oauth"
      ? await codexCredential(config.baseUrl)
      : config.auth === "project"
        ? { source: "project" }
        : { token: config.apiKey, source: config.auth ?? "apiKey" };
  return cred ? `credential: ${describeCredential(cred)}` : undefined;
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
    await login({ log: (line) => console.log(line) });
    return true;
  } catch (e) {
    console.error(`Sign-in failed: ${(e as Error).message}`);
    return false;
  }
}

async function main() {
  switch (command) {
    case "install": {
      // Stage the bundle to a stable home BEFORE installing the skill, while
      // process.argv[1] still points at the original (npx) dist with its assets.
      const entry = stableEntry();
      const flags = process.argv.slice(3);
      // --no-mcp leaves config.toml alone: no server is registered or removed.
      if (flags.includes("--no-mcp")) {
        console.log("Skipped MCP registration — --no-mcp was given.");
      } else {
        installMcpServer(mcpInvoke(entry));
        console.log(`Registered Honcho MCP server → ${DEFAULT_CONFIG_PATH}`);
      }
      installCodexHooks({ invoke: hookInvoke(entry) });
      console.log(`Installed Codex hooks → ${DEFAULT_HOOKS_PATH}`);
      console.log(`Enabled [features].hooks → ${DEFAULT_CONFIG_PATH}`);
      console.log(`Installed memory skill → ${installSkill()}`);
      let project = resolveProject(cwd);
      const tty = process.stdin.isTTY && process.stdout.isTTY;
      if (!project.config && !project.local && !project.invalid && tty && canSignIn() && !flags.includes("--no-login")) {
        if (project.notice) console.log(project.notice);
        const yes = !/^n/i.test(await ask("Sign in to Honcho now? [Y/n] "));
        project = yes && (await runLogin()) ? resolveProject(cwd) : { ...project, notice: undefined };
      }
      const { local, notice, warnings } = project;
      if (local) console.log(`Project settings in ${local.path} override global defaults.`);
      if (notice) console.log(notice);
      for (const warning of warnings ?? []) console.log(warning);
      const line = await credentialLine(project);
      if (line) console.log(line);
      break;
    }
    case "login":
      if (!(await runLogin())) process.exitCode = 1;
      break;
    case "logout":
      console.log((await logout()) ? "Signed out of Honcho for Codex." : "Not signed in.");
      break;
    case "remove":
    case "uninstall": {
      const hooksGone = removeCodexHooks();
      const mcpGone = removeMcpServer();
      const skillGone = removeSkill();
      // Drop the staged bundle home (no-op for a dev/clone install, which has none).
      const stagedHome = join(codexHome(), "honcho");
      const stagedGone = existsSync(stagedHome);
      if (stagedGone) rmSync(stagedHome, { recursive: true, force: true });
      console.log(
        hooksGone || mcpGone || skillGone || stagedGone
          ? "Removed codex-honcho hooks, MCP registration, and skill."
          : "No codex-honcho install found.",
      );
      break;
    }
    case "status": {
      console.log(hasCodexHooks() ? "codex-honcho hooks: installed" : "codex-honcho hooks: not installed");
      console.log(hasSkill() ? "memory skill: installed" : "memory skill: not installed");
      const project = resolveProject(cwd);
      const info = status(cwd, undefined, project);
      if (info.localConfig) console.log(`repo-local config: ${info.localConfig}`);
      if (info.notice) console.log(info.notice);
      const line = await credentialLine(project);
      if (line) console.log(line);
      for (const warning of info.warnings) console.log(warning);
      if (info.current) {
        const c = info.current;
        console.log(
          `honcho config: found (${c.auth})\nserver: ${c.baseUrl}\nworkspace: ${c.workspace}\npeers: ${c.peerName} / ${c.aiPeer}`,
        );
        console.log(
          `session: ${c.session ?? "unknown"} (${c.sessionStrategy})\nscopes: ${c.scopes.join(", ")}\nsave messages: ${c.saveMessages}`,
        );
        if (c.pending !== null) console.log(`queue: ${c.pending} pending upload`);
        if (c.paused) console.log(`memory is paused: ${c.paused}`);
        if (c.sessionUrl) console.log(`view in Honcho: ${c.sessionUrl}`);
      }
      break;
    }
    case "config":
      print(status(cwd));
      break;
    case "set": {
      const result = await setSetting(cwd, process.argv[3], process.argv[4], process.argv[5] === "--yes");
      print(result);
      if (!result.success) process.exitCode = 1;
      break;
    }
    case "setup":
      await setup(resolveProject(cwd), (await readStdin()).trim());
      console.log("Saved the Codex API key.");
      break;
    case "import":
      if ((await importRollouts(process.argv.slice(3))).failed) process.exitCode = 1;
      break;
    case "mcp":
      await runMcpServer(cwd);
      break;
    default:
      if (isVerb(command)) await runHook(command);
      else
        console.log(
          "codex-honcho install [--no-mcp] [--no-login] | login | logout | status | config | set FIELD VALUE [--yes] | setup (key via stdin) | import [--days N] [--workspace NAME] [--yes] | remove",
        );
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Honcho command failed");
  process.exitCode = 1;
}
