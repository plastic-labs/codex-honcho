# Changelog

## Unreleased

- Add read-only repo-local `.honcho/config.json` overlays with nearest-ancestor discovery, global-field inheritance, project-root session anchoring, optional pinned session names, and optional nested git-repository splitting.
- Run the Honcho MCP as a credential-free local stdio server so hooks and active-recall tools use the same repo-local endpoint, workspace, and identity. It replaces the hosted server (`mcp.honcho.dev`), so self-hosted servers get the tools too and no API key is written to `config.toml`. Re-running `install` replaces a hosted entry left by an earlier install or by `honcho-cli install`.
- Isolate queued messages and context by destination. Track each live transcript once across route changes and skip turns from disabled intervals.
- Keep keys and dashboard links with their server. Reload configuration on every tool call and pause on invalid project files.
- Add safe config inspection and edits, plus self-hosted dashboard links in status, session recall and get_config.
- Attach missing repository and machine scopes on first use. Use the complete Codex thread ID for chat-instance sessions.
- Preview and import recent or archived rollouts using each project's routing, opt-outs and resumable outbox.
- Stage a standalone Node bundle for checkout installs, register MCP without copying credentials, and retry on SessionEnd.
- Reuse the installed MCP server when Codex removes the installer comments from config.toml.
- Add the Hermes-compatible `per-repo` session strategy: all directories in a Git repository share the Git root's session name, with a per-directory fallback outside Git.
- `install --no-mcp` skips MCP registration. It does not remove an existing entry.
- Keep `.honcho/config.json` out of git (add `.honcho/` to `.gitignore`). Session start and `codex-honcho status` warn when git tracks it, and name the server whenever it sends the project's memory somewhere other than the global server. The search for it stops below the home directory and skips a file owned by another user.
- A project file can turn memory off (`enabled` or `saveMessages` set to `false`), never back on when the global config turned it off.

## 0.1.1

- Fixed uninstall/reinstall wiping foreign config parked inside the honcho comment fence: cleanup now removes only the marker lines and `[mcp_servers.honcho]` tables, preserving anything else Codex left there (e.g. `[hooks.state]`, tool-approval prefs).
- Updated MCP tool names in the docs and plugin descriptions to match the server (`get_peer_context`, `create_conclusions`).

## 0.1.0

- Initial release — harness-level Honcho memory for OpenAI Codex.
- Codex lifecycle hooks (`recall`, `prompt`, `observe`, `writeback`) capture each session and inject context at session start.
- Local-first write path: append-only queue with a lock-guarded background flush to Honcho.
- Native HTTP Honcho MCP server and a `honcho-memory` active-recall skill.
- npm-primary install (`codex-honcho install`) with a GitHub clone fallback.
