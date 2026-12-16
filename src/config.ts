import { homedir } from "node:os";
import { basename, join, dirname, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import {
  DEFAULT_BASE_URL,
  pickCredential,
  ensureFreshCredential,
  telemetryHeaders,
  updateConfigFile,
  type Credential,
  type CredentialSource,
} from "@honcho-ai/harness-plugin-core";
import { apiOrigin, codexLegacy, HOST, record, settings, stringValue, type SessionStrategy } from "./settings.ts";
import { PLUGIN_VERSION } from "./version.ts";

export { findNearestGitRoot } from "./git.ts";
export { memoryKey, sessionName } from "./session.ts";
export type { SessionStrategy } from "./settings.ts";

export function configPath(): string {
  return (
    process.env.HONCHO_CONFIG_PATH || join(process.env.HONCHO_CONFIG_DIR || join(homedir(), ".honcho"), "config.json")
  );
}

export interface Config {
  apiKey: string;
  auth?: CredentialSource | "project";
  baseUrl: string;
  dashboardUrl?: string;
  peerName: string;
  workspace: string;
  aiPeer: string;
  enabled: boolean;
  saveMessages: boolean;
  reasoningLevel: string;
  injectPerPrompt: boolean;
  sessionStrategy: SessionStrategy;
  sessionName?: string;
  splitSubmodules?: boolean;
  sessions?: Record<string, string>;
  localConfig?: LocalConfigInfo;
}

export interface LocalConfigInfo {
  path: string;
  root: string;
}

// The process cwd can be canonical even when HOME or HONCHO_CONFIG_DIR
// contains a symlink, such as /var pointing at /private/var on macOS.
function sameLocation(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    // First-time setup may not have created the global file yet.
    return false;
  }
}

// The nearest project file at or above cwd. The search stops below the home
// directory, so neither the global config's directory nor anything above home
// is a match, and a file owned by another user is skipped, as git skips a
// repository another user owns: a shared folder such as /tmp cannot route
// someone else's memory.
export function findLocalConfig(cwd: string): LocalConfigInfo | null {
  const home = resolve(process.env.HOME || homedir());
  const globalPath = resolve(configPath());
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (sameLocation(dir, home)) return null;
    const path = join(dir, ".honcho", "config.json");
    if (existsSync(path) && !sameLocation(path, globalPath) && ownedByUser(path)) {
      return { path, root: dir };
    }
    if (dirname(dir) === dir) return null;
  }
}

function ownedByUser(path: string): boolean {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  return uid === undefined || statSync(path).uid === uid;
}

// A project file can name a server and hold its key, so it belongs in
// .gitignore, never in the repository.
export function isTrackedByGit(path: string): boolean {
  try {
    execFileSync("git", ["ls-files", "--error-unmatch", "--", join(basename(dirname(path)), basename(path))], {
      cwd: dirname(dirname(path)),
      stdio: "ignore",
      timeout: 3000,
    });
    return true;
  } catch {
    // Not in a repository, not tracked, or no git.
    return false;
  }
}

function readFile(path: string): Record<string, unknown> {
  const value = JSON.parse(readFileSync(path, "utf8"));
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a JSON object");
  return value;
}

// Keep diagnostics separate from credentials. Missing or invalid configuration
// can still be inspected and repaired while the stdio server stays connected.
export interface Project {
  config: Config | null;
  local: LocalConfigInfo | null;
  overrides: string[];
  notice?: string;
  // What the project file does that the user should see: it sends memory to
  // another server than the global one, or git tracks it.
  warnings?: string[];
  disabled?: boolean;
  captureDisabled?: boolean;
  invalid?: boolean;
}

export function resolveProject(cwd = process.cwd()): Project {
  const local = findLocalConfig(cwd);
  const state: Project = { config: null, local, overrides: [] };
  let path = configPath();
  try {
    const file = existsSync(path) ? readFile(path) : {};
    const global = settings(file);
    const env = process.env;
    const globalUrl = env.HONCHO_BASE_URL ? apiOrigin(env.HONCHO_BASE_URL) : (global.baseUrl ?? DEFAULT_BASE_URL);
    if (local) path = local.path;
    const repo = local ? settings(readFile(local.path), true) : {};
    state.overrides = Object.keys(repo);
    const values = { ...global, ...repo };
    // A project file can turn memory off, never back on.
    if (global.enabled === false) values.enabled = false;
    if (global.saveMessages === false) values.saveMessages = false;
    state.disabled = values.enabled === false;
    state.captureDisabled = state.disabled || values.saveMessages === false;
    const baseUrl = env.HONCHO_BASE_URL ? globalUrl : (repo.baseUrl ?? globalUrl);
    const same = baseUrl === globalUrl;
    // Never provide an untrusted project server with the global or environment
    // key. A Codex OAuth grant can only authenticate the cloud origin.
    const own = !repo.baseUrl || repo.baseUrl === baseUrl ? repo.apiKey : undefined;
    const credential =
      same && env.HONCHO_API_KEY
        ? { token: env.HONCHO_API_KEY, source: "env" as const }
        : own
          ? { token: own, source: "project" as const }
          : pickCredential(file, { host: HOST, baseUrl, legacy: codexLegacy, env: {} });
    if (!credential || (!same && credential.source === "apiKey")) {
      if (values.enabled === false) state.notice = "Honcho is disabled for this project.";
      else
        state.notice = !same
          ? `Add an apiKey for ${baseUrl} to ${path}. Global credentials stay on ${globalUrl}.`
          : baseUrl === DEFAULT_BASE_URL
            ? hasCliOnlySignIn(file)
              ? CLI_ONLY_MESSAGE
              : `No Honcho credential for Codex: ${LOGIN_HINT}, or pipe an API key to codex-honcho setup.`
            : `No Honcho credential for ${baseUrl}. Run codex-honcho setup or configure ${configPath()}.`;
      return state;
    }
    const config: Config = {
      apiKey: credential.token,
      auth: credential.source,
      baseUrl,
      dashboardUrl: baseUrl === DEFAULT_BASE_URL ? undefined : same ? global.dashboardUrl : repo.dashboardUrl,
      peerName: stringValue(env.HONCHO_PEER_NAME) ?? values.peerName ?? env.USER ?? env.USERNAME ?? "user",
      workspace: stringValue(env.HONCHO_WORKSPACE) ?? values.workspace ?? HOST,
      aiPeer: stringValue(env.HONCHO_AI_PEER) ?? values.aiPeer ?? HOST,
      enabled: values.enabled !== false,
      saveMessages: values.saveMessages !== false,
      reasoningLevel: values.reasoningLevel ?? "low",
      injectPerPrompt: values.injectPerPrompt === true,
      sessionStrategy: values.sessionStrategy ?? "per-directory",
      sessionName: repo.sessionName,
      splitSubmodules: repo.splitSubmodules,
      sessions: Object.fromEntries(
        Object.entries(record(file.sessions)).filter((pair): pair is [string, string] => !!stringValue(pair[1])),
      ),
      localConfig: local ?? undefined,
    };
    const warnings: string[] = [];
    if (local && !same) warnings.push(`${local.path} sends this project's memory to ${baseUrl}, not ${globalUrl}.`);
    if (local && isTrackedByGit(local.path))
      warnings.push(`${local.path} is tracked by git. Keep it out of the repository: add .honcho/ to .gitignore.`);
    return { ...state, config, ...(warnings.length ? { warnings } : {}) };
  } catch {
    return { ...state, invalid: true, notice: `Check the JSON and Honcho API origin in ${path}. Memory is paused.` };
  }
}

export function loadConfig(cwd = process.cwd()): Config | null {
  return resolveProject(cwd).config;
}

export async function saveConfig(patch: {
  apiKey?: string;
  peerName?: string;
  workspace?: string;
  aiPeer?: string;
  baseUrl?: string;
  sessionStrategy?: SessionStrategy;
}): Promise<string> {
  const path = configPath();
  if (existsSync(path)) {
    try {
      readFile(path);
    } catch {
      throw new Error(`Invalid Honcho configuration in ${path}.`);
    }
  }
  await updateConfigFile(path, (file) => {
    if (file.schemaVersion > 2 || file.hosts?.codex?.schemaVersion > 2)
      throw new Error("Update codex-honcho before changing this newer configuration.");
    const current = settings(file);
    const hosts = record(file.hosts);
    const block = record(hosts[HOST]);
    // Migrate just Codex on an explicit edit. Never persist env or local values.
    const next: Record<string, unknown> = { ...block, ...current, ...patch, schemaVersion: 2 };
    // Under globalOverride, 0.1.x ignored the block's own workspace and aiPeer.
    if (file.globalOverride === true && !(Number(block.schemaVersion) >= 2))
      for (const key of ["workspace", "aiPeer"] as const)
        if (current[key] === undefined && patch[key] === undefined) delete next[key];
    if (patch.baseUrl && patch.baseUrl !== (current.baseUrl ?? DEFAULT_BASE_URL)) {
      delete next.dashboardUrl;
      if (!patch.apiKey) delete next.apiKey;
    }
    if (patch.apiKey) {
      delete next.oauth;
      delete next.auth;
    }
    delete next.endpoint;
    file.hosts = { ...hosts, [HOST]: next };
  });
  return path;
}

export const LOGIN_HINT = "run `codex-honcho login`";
export const CLI_ONLY_MESSAGE =
  "Honcho CLI is signed in through your browser. Codex needs its own sign-in: run `codex-honcho login`.";

// The honcho CLI's own browser sign-in, which Codex does not use.
export function hasCliOnlySignIn(file: Record<string, any>): boolean {
  const grant = (v: unknown) => typeof record(v).accessToken === "string" && record(v).accessToken !== "";
  return grant(file.oauth) || grant(record(record(file.hosts)["honcho-cli"]).oauth);
}

export interface ClientContext {
  model?: string;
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
      plugin: "codex-honcho",
      pluginVersion: PLUGIN_VERSION,
      model: ctx.model,
    }),
  };
}

// Codex's version, from the rollout's session_meta.
export function codexVersion(transcriptPath?: string): string | undefined {
  if (!transcriptPath) return undefined;
  try {
    const first = readFileSync(transcriptPath, "utf-8").split("\n", 1)[0];
    return stringValue(JSON.parse(first)?.payload?.cli_version);
  } catch {
    return undefined;
  }
}

// Rejected by the server, or expired with no refresh token. A failed refresh is not dead.
export function signInDead(cred: Credential): boolean {
  return cred.source === "oauth" && (!!cred.reauthRequired || (!!cred.expired && !cred.error));
}

export class SignInExpired extends Error {
  constructor(readonly credential: Credential) {
    super(`Your Codex sign-in has expired: ${LOGIN_HINT}.`);
  }
}

export async function codexCredential(baseUrl: string): Promise<Credential | null> {
  return ensureFreshCredential({ path: configPath(), host: HOST, baseUrl, legacy: codexLegacy, env: {} });
}

export async function refreshCredential(config: Config): Promise<void> {
  if (config.auth !== "oauth") return;
  const fresh = await codexCredential(config.baseUrl);
  if (fresh?.source !== "oauth") throw new Error("Renew the Codex Honcho sign-in.");
  if (signInDead(fresh)) throw new SignInExpired(fresh);
  config.apiKey = fresh.token;
}

export function honchoSessionUrl(config: Config, session: string | null): string | null {
  if (config.baseUrl === DEFAULT_BASE_URL) {
    const root = `https://app.honcho.dev/explore?workspace=${encodeURIComponent(config.workspace)}&view=sessions`;
    return session ? root + "&session=" + encodeURIComponent(session) : root;
  }
  const template = config.dashboardUrl;
  if (!template || !/^https?:\/\//i.test(template) || /[\s\u0000-\u001f\u007f-\u009f\\]/.test(template)) return null;
  if (!session && template.includes("{session}")) return null;
  try {
    const url = new URL(
      template
        .replaceAll("{workspace}", encodeURIComponent(config.workspace))
        .replaceAll("{session}", encodeURIComponent(session ?? "")),
    );
    return url.username || url.password ? null : url.href;
  } catch {
    return null;
  }
}
