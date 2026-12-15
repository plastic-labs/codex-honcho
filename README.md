# codex-honcho

[![codex-honcho](./assets/honcho_codex.png)](https://honcho.dev)

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![npm](https://img.shields.io/npm/v/@honcho-ai/codex-honcho?color=blue)](https://www.npmjs.com/package/@honcho-ai/codex-honcho)
[![Honcho](https://img.shields.io/badge/Honcho-Memory%20API-blue)](https://honcho.dev)

**Persistent memory for [OpenAI Codex](https://developers.openai.com/codex), powered by [Honcho](https://honcho.dev) from Plastic Labs.**

Give Codex long-term memory that survives context resets, session restarts, and fresh conversations. Codex remembers what you're working on, your preferences, and the decisions you've made — across every project. Lifecycle hooks capture each session to Honcho and inject the relevant context back at session start, so you never have to repeat yourself.

## What You Get

- **Persistent Memory** — Codex remembers your preferences, projects, and context across sessions
- **Survives Context Resets** — Memory persists through `/clear`, compaction, and restarts
- **Active Recall** — Codex can search your history and query what Honcho knows about you mid-task, not just at startup
- **Git Awareness** — Optionally scope memory per branch, so feature work keeps its own context
- **Flexible Sessions** — Map memory per directory, per git branch, or per chat instance
- **Local-First Capture** — Conversations are queued to disk instantly and uploaded in the background — capture never blocks your turn or hits the network mid-conversation
- **Cross-Tool Context** — Shares `~/.honcho/config.json` with other Honcho integrations (Claude Code, Cursor, …), so context can follow you between tools

## Prerequisites

- **[Codex](https://developers.openai.com/codex) ≥ 0.136.0**
- **[Node](https://nodejs.org)** on your `PATH` (runs the installer and the hooks)

## Quick Start

### Step 1: Install the Plugin

```bash
npm install -g @honcho-ai/codex-honcho
codex-honcho install      # registers hooks + MCP + skill in ~/.codex
```

### Step 2: Sign In

**Honcho Cloud:** sign Codex in with your browser.

```bash
codex-honcho login        # prints a link and a code; approve it at app.honcho.dev
```

`install` offers to do this when it finds no credential. The sign-in is Codex's own, saved in `~/.honcho/config.json` under `hosts.codex.oauth` and refreshed automatically. Signing in to the honcho CLI (`honcho init` with the browser option) does not sign in Codex; run `codex-honcho login` too.

**API key instead:** set `HONCHO_API_KEY`, or put the key in `~/.honcho/config.json`:

```jsonc
// ~/.honcho/config.json
{ "hosts": { "codex": { "apiKey": "hch-your-api-key-here" } } }
```

Get a key at **[app.honcho.dev](https://app.honcho.dev)**. Then re-run `codex-honcho install`.

**Self-hosted Honcho:** sign-in is for Honcho Cloud only. Set `baseUrl` and `apiKey` in `hosts.codex` (see [Configuration](#configuration)), then re-run `codex-honcho install`.

### Step 3: Check It

```bash
codex-honcho status
```

`status` shows which credential the hooks use, the Honcho API host the hooks write to, and the MCP host Codex's tools use.

### Step 4: Restart Codex

Restart Codex (or start a new session) to load the hooks and the `[features].hooks` flag. On your next session start you'll see Honcho memory load into context.

### Step 5: (Optional) Tell Codex to use its memory

The bundled `honcho-memory` skill already nudges Codex to recall and save actively. To reinforce it, add a short directive to your global Codex instructions (`~/.codex/AGENTS.md`):

```markdown
# Honcho Memory

You have persistent memory via Honcho. Context about me is loaded at the start
of every session — trust it and act on it; don't ask me what you already know.
Use the Honcho MCP tools (`search`, `chat`) to recall more mid-task, and
`create_conclusions` to save new preferences, decisions, and patterns as you learn them.
```

## MCP Tools

Once installed, Codex can call these Honcho tools directly:

| Tool                  | Description                                          |
| --------------------- | --------------------------------------------------- |
| `search`              | Semantic search across your session messages        |
| `chat`                | Ask Honcho a natural-language question about you     |
| `get_peer_context`    | Fetch the current model of you (representation + peer card) |
| `get_representation`  | Lightweight representation string                   |
| `create_conclusions`  | Save durable insights to memory                      |
| `list_conclusions`    | List saved conclusions                              |
| `query_conclusions`   | Semantic search across derived conclusions          |
| `delete_conclusion`   | Remove a conclusion by ID                           |

## Commands

| Command                  | Effect                                            |
| ------------------------ | ------------------------------------------------- |
| `codex-honcho install`   | Install hooks + MCP + skill; offers to sign in when no credential is found |
| `codex-honcho install --no-mcp` | Install hooks + skill, skip the MCP server |
| `codex-honcho install --no-login` | Install without offering to sign in |
| `codex-honcho login`     | Sign Codex in to Honcho Cloud (device code)        |
| `codex-honcho logout`    | Remove Codex's sign-in                              |
| `codex-honcho status`    | Credential in use, hook and MCP hosts, pending queue depth, GUI link |
| `codex-honcho remove`    | Strip only what this installs                       |

## Configuration

Settings live in `~/.honcho/config.json` (shared with other Honcho integrations), in Codex's own block, `hosts.codex`. Codex reads nothing else in the file.

```jsonc
{
  "hosts": {
    "codex": {
      "oauth": { "…": "written by codex-honcho login" },   // or "apiKey": "hch-…"
      "peerName": "alice",              // your identity (default: $USER)
      "workspace": "codex",             // Honcho workspace for Codex memory
      "aiPeer": "codex",
      "baseUrl": "http://localhost:8000", // self-hosted only; omit for Honcho Cloud
      "sessionStrategy": "per-directory",
      "injectPerPrompt": false,         // re-inject context every turn (off by default)
      "saveMessages": true              // false = read memory but never write
    }
  }
}
```

**Credentials**, highest wins: `HONCHO_API_KEY`, then the Codex sign-in (`hosts.codex.oauth`), then `hosts.codex.apiKey`. An expired sign-in is not replaced by a key: the hooks say once that it has expired, and `codex-honcho login` renews it.

**Environment overrides:** `HONCHO_API_KEY`, `HONCHO_PEER_NAME`, `HONCHO_WORKSPACE`, `HONCHO_AI_PEER`, `HONCHO_BASE_URL`, and `HONCHO_CONFIG_PATH` (the config file; `HONCHO_CONFIG_DIR` still works).

**Upgrading from 0.1.x:** the first run copies what 0.1.x used (top-level `apiKey`, `peerName`, `workspace`, `endpoint`, and the Codex settings) into `hosts.codex`, once, so Codex keeps the same key, server, peer and workspace. Nothing outside `hosts.codex` is changed.

### Session Strategies

Controls how Codex conversations map to Honcho sessions:

| Strategy | Session name | Best for |
| --- | --- | --- |
| `per-directory` (default) | `my-app` | Most users — each project accumulates its own memory |
| `git-branch` | `my-app-main` | Feature-branch workflows where context per branch matters |
| `chat-instance` | `my-app-019ea7df` | Ephemeral usage — a clean slate per conversation |

An explicit `hosts.codex.sessions[cwd]` mapping overrides all strategies.

## How It Works

```
┌──────────────────────────────────────────────────────────────────────┐
│                              Codex                                    │
├──────────────────────────────────────────────────────────────────────┤
│  SessionStart  │  UserPrompt     │  PostToolUse   │  Stop / PreCompact │
│  ───────────   │  ───────────    │  ────────────  │  ───────────────── │
│  recall:       │  prompt:        │  observe:      │  writeback:        │
│  load context  │  (optional)     │  note tool     │  capture the new   │
│  from Honcho   │  per-turn ctx   │  calls         │  transcript tail   │
└──────────────────────────────────────────────────────────────────────┘
                              │
                              ▼
          ~/.honcho/codex/queue/<key>.jsonl   (append-only, local, instant)
                              │
                              ▼  flush (inline, end of turn)
                         Honcho API  →  Persistent Memory
                              │
                              ▼  retrieved as context at the next session start
```

The plugin hooks into Codex's lifecycle events:

- **SessionStart** (`recall`) — creates/materializes the session and injects a lean `<honcho-memory>` context block
- **UserPromptSubmit** (`prompt`) — optional per-turn context injection (off by default; the MCP tools cover depth)
- **PostToolUse** (`observe`) — appends a one-line note for significant tool calls to the local queue
- **Stop / PreCompact** (`writeback`) — captures the new transcript tail, then flushes the queue to Honcho

Capture is **local-first**: hooks only ever append to a plain JSONL queue, so they're instant and never touch the network. The flush is lock-guarded and advances a per-chunk sent marker, so a failed or partial upload simply stays queued and retries on the next turn. Inspect the local queue any time with `tail -f ~/.honcho/codex/queue/*.jsonl`, and run `codex-honcho status` to see the pending depth plus a deep link to your session in the Honcho GUI to confirm what landed server-side.

## Troubleshooting

**No memory loading / MCP not registered.** Run `codex-honcho status` and read the `credential:` line. `none` means the hooks have nothing to send: run `codex-honcho login` (Honcho Cloud) or set an API key, then re-run `codex-honcho install`. Without a credential, install registers the hooks and skill but skips the MCP server.

**"Honcho CLI is signed in through your browser."** The honcho CLI's sign-in belongs to the CLI. Run `codex-honcho login` to give Codex its own.

**MCP tools ask to sign in.** With a Codex sign-in, the MCP server is registered without a stored key. Run `codex mcp login honcho` once.

**Hooks aren't firing.** Restart Codex after installing so it loads `hooks.json` and the `[features].hooks` flag. Check `codex-honcho status` for installed components and pending queue depth.

**Memory not persisting.** Make sure `saveMessages` isn't set to `false` under `hosts.codex`.

## What Install Writes

| Path | Change |
|---|---|
| `~/.codex/honcho/` | staged copy of the bundle the hooks run (kept stable across npm/npx cache eviction) |
| `~/.codex/hooks.json` | adds the four hook entries (merged; your own hooks untouched) |
| `~/.codex/config.toml` | sets `[features].hooks = true`; registers `[mcp_servers.honcho]` → `mcp.honcho.dev` (native HTTP). Skipped for a self-hosted endpoint or with `--no-mcp` |
| `~/.codex/skills/honcho-memory/` | the active-recall skill |
| `~/.honcho/config.json` | writes only `hosts.codex`: the settings 0.1.x used (once), the `peerName`, and a `HONCHO_API_KEY` found with no credential on file. `login` saves `hosts.codex.oauth` |

`codex-honcho remove` reverses exactly these.

## Install from a GitHub Clone (no npm)

```bash
git clone https://github.com/plastic-labs/codex-honcho
cd codex-honcho
./install.sh              # bun install + bun run bin/codex-honcho.ts install
```

The clone path runs the TypeScript source directly and so requires **[bun](https://bun.sh)**; it wires the hooks to `bun run <this dir>/bin/codex-honcho.ts`, so keep the clone in place. The npm install instead stages the bundled `dist/codex-honcho.mjs` to `~/.codex/honcho/` and wires hooks to `node` — node-only, and stable across `npm update`, npx cache eviction, or removing the package.

## Development

```
bin/codex-honcho.ts      CLI: install · login · logout · remove · status · <hook verb>
src/dispatch.ts          verb → handler routing
src/hooks/               recall · prompt · observe · writeback · flush
src/transcript/codex.ts  Codex rollout (.jsonl) parser
src/queue.ts             append-only outbox + sent high-water-mark
src/cursor.ts            per-conversation rollout delta cursor
src/connectors/          hooks.json · config.toml MCP block · skill writers
src/config.ts            hosts.codex through harness-plugin-core; 0.1.x reader; session naming
src/auth.ts              device sign-in, sign-out, credential descriptions
skills/honcho-memory/    when-to-recall guidance for the model
```

```bash
bun test
bun run typecheck
```

### Releases

Maintainers cut releases from the `Release` workflow, which takes the version as a dispatch input:

```bash
gh workflow run release.yml -f version=0.2.0
```

The workflow runs the typecheck and tests, stamps the version into `package.json`, and stages it on npm through trusted publishing. No npm token is stored anywhere, and nothing in the repo needs a version bump. A staged version is not installable until a maintainer approves it with 2FA:

1. Wait for npm's malware scan to finish, then approve the staged version in the package's Staged Packages tab on npmjs.com, or run `npm stage list` and `npm stage approve <id>`.
2. Publish the draft GitHub Release `v0.2.0` that the workflow created. This creates the tag on the commit that was staged.

If the stage is rejected, delete the draft release. Prerelease versions (`0.2.0-rc.1`) stage under the `next` dist-tag. Re-dispatching a version that is already on npm only fills in a missing draft release. Release notes come from the version's section in `CHANGELOG.md`.

## License

MIT — see [LICENSE](LICENSE)

## Links

- **Honcho**: [honcho.dev](https://honcho.dev) — the memory API
- **Documentation**: [docs.honcho.dev](https://docs.honcho.dev)
- **Discord**: [Join the community](https://discord.gg/plasticlabs)
- **X**: [@honchodotdev](https://x.com/honchodotdev)
- **Plastic Labs**: [plasticlabs.ai](https://plasticlabs.ai)
