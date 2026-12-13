import { DEFAULT_BASE_URL, normalizeBaseUrl, type LegacyReader } from "@honcho-ai/harness-plugin-core";

export const HOST = "codex";
export const STRATEGIES = ["per-directory", "per-repo", "git-branch", "chat-instance"] as const;
export type SessionStrategy = (typeof STRATEGIES)[number];
export const ENV_FIELDS = {
  baseUrl: "HONCHO_BASE_URL",
  peerName: "HONCHO_PEER_NAME",
  workspace: "HONCHO_WORKSPACE",
  aiPeer: "HONCHO_AI_PEER",
} as const;

export interface Settings {
  apiKey?: string;
  baseUrl?: string;
  dashboardUrl?: string;
  workspace?: string;
  peerName?: string;
  aiPeer?: string;
  sessionName?: string;
  sessionStrategy?: SessionStrategy;
  splitSubmodules?: boolean;
  enabled?: boolean;
  saveMessages?: boolean;
  injectPerPrompt?: boolean;
  reasoningLevel?: string;
}

export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

// The SDK resolves absolute /v3/... paths against an origin. A different path
// would silently send the key to the origin's root API instead.
export function apiOrigin(input: string): string {
  const invalid = new Error("Use an HTTP(S) Honcho origin with no credentials, query, fragment or path except /v3.");
  if (/[\s\\?#@]/.test(input) || (/^[^/]+:\/\//.test(input) && !/^https?:\/\//i.test(input))) throw invalid;
  const value = input.replace(/^https?:\/\//i, (s) => s.toLowerCase());
  let url: URL;
  try {
    url = new URL(normalizeBaseUrl(value));
  } catch {
    throw invalid;
  }
  if (!/^https?:$/.test(url.protocol) || !/^\/(v3)?$/.test(url.pathname)) throw invalid;
  return url.origin;
}

function endpoint(block: Record<string, unknown>): string | undefined {
  const legacy = record(block.endpoint);
  return (
    stringValue(block.baseUrl) ??
    stringValue(legacy.baseUrl) ??
    (legacy.environment === "local"
      ? "http://localhost:8000"
      : legacy.environment === "production"
        ? DEFAULT_BASE_URL
        : undefined)
  );
}

// Allowlist typed values. A single parser keeps flat and hosts.codex files
// compatible, including old endpoint objects and the globalOverride switch.
export function settings(file: Record<string, unknown>, local = false): Settings {
  const host = record(record(file.hosts)[HOST]);
  const root = !local && Number(host.schemaVersion) >= 2 ? {} : file;
  const result: Settings = {};
  for (const key of ["apiKey", "workspace", "peerName", "aiPeer", "reasoningLevel", "sessionName"] as const) {
    const flat = !local && root.globalOverride === true && (key === "workspace" || key === "aiPeer");
    const value = (!flat && stringValue(host[key])) || stringValue(root[key]);
    if (value && (local || key !== "sessionName")) result[key] = value;
  }
  for (const key of ["enabled", "saveMessages", "injectPerPrompt", "splitSubmodules"] as const) {
    const value = typeof host[key] === "boolean" ? host[key] : root[key];
    if (typeof value === "boolean") result[key] = value;
  }
  const strategy = host.sessionStrategy ?? root.sessionStrategy;
  if (STRATEGIES.some((s) => s === strategy)) result.sessionStrategy = strategy as SessionStrategy;
  const server = endpoint(host) ?? endpoint(root);
  if (server) result.baseUrl = apiOrigin(server);
  const link = host.dashboardUrl ?? root.dashboardUrl;
  if (typeof link === "string" && link) result.dashboardUrl = link;
  return result;
}

export const codexLegacy: LegacyReader = (file) => {
  const { apiKey, peerName, workspace, aiPeer, baseUrl } = settings(file);
  return { apiKey, peerName, workspace, aiPeer, baseUrl };
};
