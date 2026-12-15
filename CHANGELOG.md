# Changelog

## 0.2.0

### Added

- `codex-honcho login` signs Codex in to Honcho Cloud with a device code, and `codex-honcho logout` signs it out. The sign-in is Codex's own: it is saved in `hosts.codex.oauth` in `~/.honcho/config.json` and refreshed by the hooks. Codex never reads or refreshes the honcho CLI's browser sign-in. A self-hosted Honcho keeps using an API key; sign-in is for Honcho Cloud only. (DEV-3484, #33)
- `status` and `install` show which credential the hooks use (`HONCHO_API_KEY`, the Codex sign-in, or `hosts.codex.apiKey`) and its state, and show the hook API host and the MCP host on separate lines. With only the honcho CLI's browser sign-in, they say: "Honcho CLI is signed in through your browser. Codex needs its own sign-in: run `codex-honcho login`." (DEV-3484)
- `install` offers to sign in when it finds no credential for Honcho Cloud. `--no-login` skips the offer.
- When the Codex sign-in has expired and cannot be refreshed, the hooks say so once ("run `codex-honcho login`") instead of skipping memory silently. (DEV-3484)
- Messages captured from a Codex sub-agent's session carry `{ "subagent": true, "parent_session_id": "<parent thread id>" }` in their metadata. The peer a message is saved under does not change. (DEV-3580)
- Requests to Honcho send `X-Honcho-Host` (`codex/<Codex version> (<platform>)`), `X-Honcho-Plugin` (`codex-honcho/<version>`) and `X-Honcho-Agent-Model` (the Codex model). (DEV-2679)

### Changed

- Settings resolve through `@honcho-ai/harness-plugin-core`. On first run, codex-honcho copies what 0.1.x used (key, server, peer, workspace, AI peer, and the Codex settings `injectPerPrompt`, `sessionStrategy`, `saveMessages`, `enabled`, `reasoningLevel`, `sessions`) into `hosts.codex`, once. Existing config files keep working with the same key, server, peer and workspace. Nothing outside `hosts.codex` is changed, and later changes to the top level no longer affect Codex. (DEV-2679)
- Credential order: `HONCHO_API_KEY`, then the Codex sign-in (`hosts.codex.oauth`), then `hosts.codex.apiKey`. (DEV-2679, DEV-3484)
- `HONCHO_PEER_NAME`, `HONCHO_WORKSPACE`, `HONCHO_AI_PEER` and `HONCHO_BASE_URL` override the file. In 0.1.x a `peerName` in the file won over `HONCHO_PEER_NAME`. `HONCHO_CONFIG_PATH` names the config file; `HONCHO_CONFIG_DIR` still works.
- `install` records the key and peer name in `hosts.codex` instead of at the top level of the config file.
- For a Codex sign-in, `install` registers the Honcho MCP server without a stored key. Run `codex mcp login honcho` once to sign it in.
- The SDK gets the server's origin and adds `/v3` itself, so a self-hosted Honcho behind a path prefix works. (DEV-2679)

### Fixed

- `install` no longer registers the hosted MCP server (`mcp.honcho.dev`) when the configured endpoint is self-hosted (`endpoint.baseUrl` or `environment: "local"`). The hosted server cannot reach self-hosted data, and registering it sent the self-hosted API key to `mcp.honcho.dev`. Re-running `install` removes a hosted MCP entry left by an earlier install. `install --no-mcp` skips MCP registration for any endpoint; it does not remove an existing entry. Thanks to @asdf8675309 (#29, DEV-2917).
- Codex-injected context (`AGENTS.md` instructions, `<environment_context>`, `<recommended_plugins>` and the other injected blocks) is filtered per block instead of only at the start of the message, so it is no longer saved as something the user said. Thanks to @ruslanvasylev (#27, DEV-2870).

## 0.1.1

- Fixed uninstall/reinstall wiping foreign config parked inside the honcho comment fence: cleanup now removes only the marker lines and `[mcp_servers.honcho]` tables, preserving anything else Codex left there (e.g. `[hooks.state]`, tool-approval prefs).
- Updated MCP tool names in the docs and plugin descriptions to match the server (`get_peer_context`, `create_conclusions`).

## 0.1.0

- Initial release — harness-level Honcho memory for OpenAI Codex.
- Codex lifecycle hooks (`recall`, `prompt`, `observe`, `writeback`) capture each session and inject context at session start.
- Local-first write path: append-only queue with a lock-guarded background flush to Honcho.
- Native HTTP Honcho MCP server and a `honcho-memory` active-recall skill.
- npm-primary install (`codex-honcho install`) with a GitHub clone fallback.
