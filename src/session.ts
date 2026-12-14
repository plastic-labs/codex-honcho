import { createHash } from "node:crypto";
import { basename } from "node:path";
import { hostname } from "node:os";
import { currentBranch, repositoryName, findNearestGitRoot } from "./git.ts";
import type { Config } from "./config.ts";

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9-_]/g, "-");
}

// Honcho session name. On the global-only path an explicit sessions[cwd]
// override wins; repo-local configs anchor to their project root instead.
// Otherwise names are derived per strategy:
//   per-directory  → <repo>                 (one session per project dir)
//   per-repo       → <git root>             (one session per git repository)
//   git-branch     → <repo>-<branch>        (per branch; falls back to repo)
//   chat-instance  → <repo>-<thread id>      (one session per Codex conversation)
// No peer prefix — the workspace already isolates a user's data.
export function sessionName(config: Config, cwd: string, sessionId?: string): string {
  const local = config.localConfig;
  if (!local) {
    const override = config.sessions?.[cwd];
    if (override) return override;
  }

  if (local && config.sessionName) return slug(config.sessionName);

  const anchor = projectAnchor(config, cwd);
  const repo = slug(basename(anchor));
  switch (config.sessionStrategy) {
    case "git-branch": {
      const branch = currentBranch(anchor, local?.root);
      return branch ? `${repo}-${slug(branch)}` : repo;
    }
    case "chat-instance":
      return sessionId ? `${repo}-${slug(sessionId)}` : repo;
    case "per-repo":
    case "per-directory":
    default:
      return repo;
  }
}

function projectAnchor(config: Config, cwd: string): string {
  const root = config.localConfig?.root;
  const split = config.sessionStrategy === "per-repo" || (root && config.splitSubmodules);
  return (split && findNearestGitRoot(cwd, root)) || root || cwd;
}

export function sessionScopes(config: Config, cwd: string): string[] {
  const anchor = projectAnchor(config, cwd);
  const names = [repositoryName(anchor, config.localConfig?.root), hostname().split(".")[0]];
  return [...new Set(names.map(slug).filter((s) => /[a-z0-9]/.test(s)))];
}

// A UUIDv7's first eight digits are time, not a unique conversation ID.
// Hash all routing dimensions without putting keys or raw paths in filenames.
export function memoryKey(config: Config, cwd: string, sessionId?: string): string {
  const route = [
    config.baseUrl,
    config.workspace,
    config.peerName,
    config.aiPeer,
    sessionName(config, cwd, sessionId),
    sessionId,
    // Without a thread ID, unrelated projects may share every other field
    // (for example, two checkouts named "service" in the same workspace).
    config.auth === "project" || !sessionId ? config.localConfig?.path : undefined,
  ];
  return "route-" + createHash("sha256").update(JSON.stringify(route)).digest("hex");
}

export function legacyKey(config: Config, id: string): string {
  return config.localConfig ? `local-${config.workspace}-${id}` : id;
}
