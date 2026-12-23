# Changelog

## Unreleased

### Fixed

- The plugin now says when your Honcho account is out of credits. You see one line when memory pauses, with Honcho's reason and the billing link, and one when it is saving again. Messages from a paused chat are kept and sent when that chat can save again. `codex-honcho status` shows the reason too.
- The Honcho tools pass on Honcho's own message when the account is out of credits.

## 0.2.0

### Added

- `codex-honcho login` signs Codex in to Honcho Cloud with a device code, and `codex-honcho logout` signs it out. The sign-in is Codex's own, saved in `hosts.codex.oauth` in `~/.honcho/config.json` and refreshed by the hooks. `install` offers to sign in when it finds no credential (`--no-login` skips the offer). A self-hosted Honcho keeps using an API key.
- A repository's `.honcho/config.json` overrides the global config for everything under it (the nearest file wins): its own workspace, peers, server, key, session strategy, or `sessionName` to pin one shared session. Keep it out of git (add `.honcho/` to `.gitignore`): session start and `status` warn when git tracks it, and name the server whenever it sends the project's memory somewhere other than the global server. The search stops below the home directory and skips a file owned by another user. A project file can turn `enabled` or `saveMessages` off, never back on. Thanks to @outpoints (#12).
- `codex-honcho import` previews and uploads recent or archived rollouts, each to its own project's destination, and resumes after a failure.
- The `per-repo` session strategy: every directory in a Git repository shares the Git root's session.
- `codex-honcho config`, `set`, and `setup` (an API key on stdin), and the `get_config` and `set_config` MCP tools, inspect and edit settings without printing credentials. A self-hosted server links sessions to your own dashboard with `dashboardUrl`.
- Messages from a Codex sub-agent's rollout carry `{ "subagent": true, "parent_session_id": "<parent thread id>" }` in their metadata, on the same peers. A forked sub-agent's copy of its parent's history is not saved a second time.
- Requests to Honcho send `X-Honcho-Host` (`codex/<Codex version> (<platform>)`), `X-Honcho-Plugin` (`codex-honcho/<version>`) and `X-Honcho-Agent-Model` (the Codex model).
- `install --no-mcp` skips MCP registration. It does not remove an existing entry.

### Changed

- Tool calls are no longer saved to Honcho. The `PostToolUse` hook queued a line for every tool call, often a third of everything stored, and the only way to stop it was to stop saving the conversation (#30). Re-running `install` removes the hook. claude-honcho 0.4.0 made the same change.
- The Honcho MCP server runs locally (stdio) instead of the hosted `mcp.honcho.dev`, with the same settings and credential as the hooks. No API key is written to `config.toml`, and self-hosted servers get the tools too. Re-running `install` replaces a hosted entry left by an earlier install or by `honcho-cli install`.
- Settings resolve through `@honcho-ai/harness-plugin-core`. Existing 0.1.x files keep working with the same key, server, peer and workspace. The first explicit edit (`set`, `setup` or `login`) moves Codex's settings into `hosts.codex` with `schemaVersion: 2`, and leaves the top level and other hosts untouched.
- `HONCHO_PEER_NAME`, `HONCHO_WORKSPACE`, `HONCHO_AI_PEER` and `HONCHO_BASE_URL` override the file. In 0.1.x a `peerName` in the file won over `HONCHO_PEER_NAME`.
- `chat-instance` sessions use the complete Codex thread ID, so a chat started after the upgrade gets a longer session name.
- Queued messages and cached context are kept per destination (server, workspace, peers, session), and each live transcript is tracked once across route changes. A new session joins its repository and machine scopes on first use.
- `status` shows the credential in use and its state (`HONCHO_API_KEY`, the Codex sign-in with its expiry, or an API key).
- An install from a checkout stages a standalone Node bundle, like the npm install.

### Fixed

- Memory no longer stops silently when Codex has no usable sign-in. When the only sign-in on file is the honcho CLI's own browser sign-in, `status` and session start say: "Honcho CLI is signed in through your browser. Codex needs its own sign-in: run `codex-honcho login`." When the Codex sign-in expires and cannot be refreshed, the hooks say so once, and turns stay queued until you sign in again.
- A self-hosted setup no longer sends its API key to `mcp.honcho.dev`. Thanks to @asdf8675309 (#29) for the first fix.
- Codex-injected context (`AGENTS.md` instructions, `<environment_context>`, `<recommended_plugins>` and the other injected blocks) is filtered per block instead of only at the start of the message, so it is no longer saved as something the user said. Thanks to @ruslanvasylev (#27).
- Pending messages are retried when a chat ends (`SessionEnd`), even after an interrupted turn.

## 0.1.1

- Fixed uninstall/reinstall wiping foreign config parked inside the honcho comment fence: cleanup now removes only the marker lines and `[mcp_servers.honcho]` tables, preserving anything else Codex left there (e.g. `[hooks.state]`, tool-approval prefs).
- Updated MCP tool names in the docs and plugin descriptions to match the server (`get_peer_context`, `create_conclusions`).

## 0.1.0

- Initial release — harness-level Honcho memory for OpenAI Codex.
- Codex lifecycle hooks (`recall`, `prompt`, `observe`, `writeback`) capture each session and inject context at session start.
- Local-first write path: append-only queue with a lock-guarded background flush to Honcho.
- Native HTTP Honcho MCP server and a `honcho-memory` active-recall skill.
- npm-primary install (`codex-honcho install`) with a GitHub clone fallback.
