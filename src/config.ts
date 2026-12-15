import { join, basename, dirname } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import {
  configPath as coreConfigPath,
  ensureFreshCredential,
  isCloud,
  migrateHost,
  pickCredential,
  readConfigFile,
  readGrant,
  resolveConfig,
  saveHost,
  telemetryHeaders,
  type Credential,
  type Env,
  type HostConfig,
  type LegacyReader,
} from "@honcho-ai/harness-plugin-core";
import { currentBranch } from "./git.ts";
import { PLUGIN_VERSION } from "./version.ts";

export type SessionStrategy = "per-directory" | "git-branch" | "chat-instance";

// Settings resolve through @honcho-ai/harness-plugin-core. codex-honcho owns one
// block, hosts.codex in ~/.honcho/config.json: the shared keys (apiKey or oauth,
// peerName, workspace, aiPeer, baseUrl) plus the Codex-only keys below. Nothing
// else in the file is read once the block is migrated.

export const HOST = "codex";
export const PLUGIN = "codex-honcho";

/** This plugin's OAuth client in Honcho cloud; the approval screen names it. */
export const OAUTH_CLIENT_ID = "codex-honcho";
/** Used while `codex-honcho` is not registered in Honcho cloud. */
export const FALLBACK_CLIENT_ID = "honcho-cli";

/** Codex-only keys kept in hosts.codex beside the shared ones. */
const CODEX_KEYS = ["enabled", "saveMessages", "reasoningLevel", "injectPerPrompt", "sessionStrategy", "sessions"] as const;

interface CodexBlock {
  enabled?: boolean;
  saveMessages?: boolean;
  reasoningLevel?: string;
  injectPerPrompt?: boolean;
  sessionStrategy?: SessionStrategy;
  sessions?: Record<string, string>;
}

export interface Settings {
  peerName: string;
  workspace: string;
  aiPeer: string;
  /** Origin only: the SDK adds `/v3`. */
  baseUrl: string;
  enabled: boolean;
  saveMessages: boolean;
  reasoningLevel: string;
  // Inject prompt-relevant context on every turn. Off by default: lean
  // session-start context plus the MCP tools cover depth on demand.
  injectPerPrompt: boolean;
  sessionStrategy: SessionStrategy;
  sessions?: Record<string, string>;
}

export interface Config extends Settings {
  /** The token in use: HONCHO_API_KEY, the OAuth access token, or hosts.codex.apiKey. */
  apiKey: string;
  /** Where `apiKey` came from. */
  auth: Omit<Credential, "token">;
}

const isObj = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);

/** `process.env`, with 0.1.x's HONCHO_CONFIG_DIR mapped onto core's HONCHO_CONFIG_PATH. */
export function envFor(base: Env = process.env): Env {
  if (base.HONCHO_CONFIG_DIR && !base.HONCHO_CONFIG_PATH) {
    return { ...base, HONCHO_CONFIG_PATH: join(base.HONCHO_CONFIG_DIR, "config.json") };
  }
  return base;
}

export function configPath(env: Env = envFor()): string {
  return coreConfigPath(env);
}

/** Where codex-honcho keeps its own files (queue, cursors, cache): beside the config file. */
export function dataDir(env: Env = envFor()): string {
  return join(dirname(configPath(env)), "codex");
}

/**
 * How codex-honcho 0.1.x read the file: the key from hosts.codex.apiKey, else the
 * top-level apiKey; peerName only from the top level; workspace and aiPeer from
 * hosts.codex, else the top level (the top level wins under globalOverride); the
 * server from hosts.codex.endpoint, else the top-level endpoint (its baseUrl with
 * or without /v3, or localhost:8000 for environment "local"), else Honcho cloud.
 */
export const codexHonchoReader: LegacyReader = (file, host) => {
  const hosts = isObj(file.hosts) ? file.hosts : {};
  const block: Record<string, any> = isObj(hosts[host]) ? hosts[host] : {};
  const override = file.globalOverride === true;
  const endpoint = isObj(block.endpoint) ? block.endpoint : isObj(file.endpoint) ? file.endpoint : undefined;
  return {
    apiKey: str(block.apiKey) ?? str(file.apiKey),
    peerName: str(file.peerName),
    workspace: override ? str(file.workspace) : (str(block.workspace) ?? str(file.workspace)),
    aiPeer: override ? str(file.aiPeer) : (str(block.aiPeer) ?? str(file.aiPeer)),
    baseUrl:
      str(endpoint?.baseUrl)?.replace(/(?:\/v3)+\/?$/i, "") ??
      (endpoint?.environment === "local" ? "http://localhost:8000" : undefined),
  };
};

function isMigrated(block: unknown): boolean {
  return isObj(block) && typeof block.schemaVersion === "number" && block.schemaVersion >= 2;
}

/**
 * The Codex-only keys. Once the block is migrated, only the block; before that,
 * as 0.1.x read them: the block, else the top level (`sessions` only from the top).
 */
function codexKeys(file: Record<string, any>): CodexBlock {
  const block = isObj(file.hosts?.[HOST]) ? file.hosts[HOST] : {};
  if (isMigrated(block)) return pick(block);
  const top = pick(file);
  const own = pick(block);
  return {
    enabled: own.enabled ?? top.enabled,
    saveMessages: own.saveMessages ?? top.saveMessages,
    reasoningLevel: own.reasoningLevel ?? top.reasoningLevel,
    injectPerPrompt: own.injectPerPrompt ?? top.injectPerPrompt,
    sessionStrategy: own.sessionStrategy ?? top.sessionStrategy,
    sessions: top.sessions,
  };
}

function pick(o: Record<string, any>): CodexBlock {
  const out: CodexBlock = {};
  if (typeof o.enabled === "boolean") out.enabled = o.enabled;
  if (typeof o.saveMessages === "boolean") out.saveMessages = o.saveMessages;
  if (str(o.reasoningLevel)) out.reasoningLevel = o.reasoningLevel;
  if (typeof o.injectPerPrompt === "boolean") out.injectPerPrompt = o.injectPerPrompt;
  if (str(o.sessionStrategy)) out.sessionStrategy = o.sessionStrategy as SessionStrategy;
  if (isObj(o.sessions)) out.sessions = o.sessions as Record<string, string>;
  return out;
}

/**
 * Move a 0.1.x setup into hosts.codex, once: core's migration for the shared keys
 * (with codexHonchoReader) and the Codex-only keys the block took from the top
 * level. Touches nothing outside hosts.codex. A missing file stays missing.
 * Returns what moved.
 */
export async function migrateConfig(env: Env = envFor()): Promise<string[]> {
  const path = configPath(env);
  if (!existsSync(path)) return [];
  let file: Record<string, any>;
  try {
    file = JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return []; // never write over a file we cannot parse
  }
  if (!isObj(file)) return [];
  const block = isObj(file.hosts?.[HOST]) ? file.hosts[HOST] : {};
  if (isMigrated(block)) return migrateHost(path, HOST, [], codexHonchoReader);

  const inherited = codexKeys(file);
  const patch: Record<string, unknown> = {};
  for (const k of CODEX_KEYS) if (inherited[k] !== undefined && block[k] === undefined) patch[k] = inherited[k];
  if (!Object.keys(patch).length) return migrateHost(path, HOST, [], codexHonchoReader);
  await saveHost(path, HOST, patch as Partial<HostConfig>, codexHonchoReader);
  return Object.keys(patch);
}

/** Every setting except the credential. No network, no writes. */
export function loadSettings(env: Env = envFor()): Settings {
  const file = readConfigFile(env);
  const shared = resolveConfig(file, { host: HOST, env, legacy: codexHonchoReader });
  const extra = codexKeys(file);
  return {
    peerName: shared.peerName,
    workspace: shared.workspace,
    aiPeer: shared.aiPeer,
    baseUrl: shared.baseUrl,
    enabled: extra.enabled !== false,
    saveMessages: extra.saveMessages !== false,
    reasoningLevel: extra.reasoningLevel ?? "low",
    injectPerPrompt: extra.injectPerPrompt === true,
    sessionStrategy: extra.sessionStrategy ?? "per-directory",
    sessions: extra.sessions,
  };
}

/** The credential for `baseUrl`, refreshing an OAuth grant near expiry. Highest wins: HONCHO_API_KEY → hosts.codex.oauth → hosts.codex.apiKey. */
export async function resolveCredential(settings: Pick<Settings, "baseUrl">, env: Env = envFor()): Promise<Credential | null> {
  return ensureFreshCredential({ host: HOST, baseUrl: settings.baseUrl, env, path: configPath(env), legacy: codexHonchoReader });
}

/**
 * Settings plus a credential, or null when there is no usable one (callers exit
 * quietly). A dead sign-in (see `signInDead`) counts as none.
 */
export async function loadConfig(env: Env = envFor()): Promise<Config | null> {
  return (await loadConfigDetailed(env)).config;
}

/** `loadConfig`, plus the credential it found (null when none), for callers that report on it. */
export async function loadConfigDetailed(env: Env = envFor()): Promise<{ config: Config | null; cred: Credential | null }> {
  try {
    await migrateConfig(env);
  } catch {
    // a locked or unwritable file still reads as it will be migrated
  }
  const settings = loadSettings(env);
  const cred = await resolveCredential(settings, env);
  if (!cred || signInDead(cred)) return { config: null, cred };
  const { token, ...auth } = cred;
  return { config: { ...settings, apiKey: token, auth }, cred };
}

/**
 * Settings when a usable credential is on file, without network or writes: for
 * hooks that only queue or read the local cache (observe, prompt).
 */
export function loadLocalSettings(env: Env = envFor()): Settings | null {
  const settings = loadSettings(env);
  const cred = pickCredential(readConfigFile(env), { host: HOST, baseUrl: settings.baseUrl, env, legacy: codexHonchoReader });
  if (!cred || (cred.source === "oauth" && cred.expired && !readGrantRefreshable(env))) return null;
  return settings;
}

function readGrantRefreshable(env: Env): boolean {
  const g = readGrant(readConfigFile(env), HOST, codexHonchoReader);
  return !!g?.refreshToken;
}

/**
 * A Codex sign-in that cannot work: the server rejected its refresh, or the
 * access token expired with no refresh token. A refresh that failed for a
 * transient reason is not dead; the server judges the old token.
 */
export function signInDead(cred: Credential): boolean {
  return cred.source === "oauth" && (!!cred.reauthRequired || (!!cred.expired && !cred.error));
}

/** True when the API endpoint is Honcho cloud (api.honcho.dev). */
export function usesHostedApi(settings: Pick<Settings, "baseUrl">): boolean {
  return isCloud(settings.baseUrl);
}

/** Codex's version, from the rollout's session_meta (`cli_version`). */
export function codexVersion(transcriptPath?: string): string | undefined {
  if (!transcriptPath) return undefined;
  try {
    const first = readFileSync(transcriptPath, "utf-8").split("\n", 1)[0];
    const v = JSON.parse(first)?.payload?.cli_version;
    return typeof v === "string" && v ? v : undefined;
  } catch {
    return undefined;
  }
}

export interface ClientContext {
  /** The Codex model, from the hook payload. */
  model?: string;
  /** Codex's version. */
  hostVersion?: string;
}

export function honchoClientOptions(config: Config, ctx: ClientContext = {}) {
  return {
    apiKey: config.apiKey,
    baseURL: config.baseUrl,
    workspaceId: config.workspace,
    timeout: 8000,
    maxRetries: 1,
    defaultHeaders: telemetryHeaders({
      host: HOST,
      hostVersion: ctx.hostVersion,
      plugin: PLUGIN,
      pluginVersion: PLUGIN_VERSION,
      model: ctx.model,
    }),
  };
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9-_]/g, "-");
}

// Honcho session name. An explicit sessions[cwd] override always wins; otherwise
// derived per strategy:
//   per-directory  → <repo>                 (one session per project dir)
//   git-branch     → <repo>-<branch>        (per branch; falls back to repo)
//   chat-instance  → <repo>-<short id>      (one session per Codex conversation)
// No peer prefix — the workspace already isolates a user's data.
export function sessionName(config: Settings, cwd: string, sessionId?: string): string {
  const override = config.sessions?.[cwd];
  if (override) return override;

  const repo = slug(basename(cwd));
  switch (config.sessionStrategy) {
    case "git-branch": {
      const branch = currentBranch(cwd);
      return branch ? `${repo}-${slug(branch)}` : repo;
    }
    case "chat-instance":
      return sessionId ? `${repo}-${slug(sessionId).slice(0, 8)}` : repo;
    case "per-directory":
    default:
      return repo;
  }
}

// Stable key for cursor/cache/queue files: the Codex session id when present,
// else the derived session name.
export function memoryKey(config: Settings, cwd: string, sessionId?: string): string {
  return sessionId || sessionName(config, cwd, sessionId);
}

// Deep link into the Honcho GUI for a given session. The web app lives at the
// production host regardless of the API endpoint, so we hardcode it (matching
// the other Honcho integrations).
export function honchoSessionUrl(workspace: string, session: string): string {
  return `https://app.honcho.dev/explore?workspace=${encodeURIComponent(workspace)}&view=sessions&session=${encodeURIComponent(session)}`;
}

