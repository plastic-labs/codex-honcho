import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  OAuthError,
  pollForToken,
  readConfigFile,
  requestDeviceCode,
  saveGrant,
  type Credential,
  type DeviceCode,
  type Env,
  type OAuthTokens,
  type OAuthTransport,
} from "@honcho-ai/harness-plugin-core";
import {
  FALLBACK_CLIENT_ID,
  HOST,
  OAUTH_CLIENT_ID,
  configPath,
  dataDir,
  envFor,
  loadSettings,
  migrateConfig,
  signInDead,
  usesHostedApi,
} from "./config.ts";

const isObj = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v);

export const LOGIN_HINT = "run `codex-honcho login`";
export const CLI_ONLY_MESSAGE =
  "Honcho CLI is signed in through your browser. Codex needs its own sign-in: run `codex-honcho login`.";

/**
 * Start a device sign-in with this plugin's client, or with `honcho-cli` while
 * Honcho cloud does not know `codex-honcho` (`invalid_client`). The grant records
 * the client that issued it, and refresh uses that one.
 */
export async function requestDevice(transport: OAuthTransport = {}): Promise<{ device: DeviceCode; clientId: string }> {
  for (const clientId of [OAUTH_CLIENT_ID, FALLBACK_CLIENT_ID]) {
    try {
      return { device: await requestDeviceCode({ clientId, source: HOST, ...transport }), clientId };
    } catch (e) {
      if (clientId === FALLBACK_CLIENT_ID || !(e instanceof OAuthError && e.code === "invalid_client")) throw e;
    }
  }
  throw new Error("unreachable");
}

export interface LoginIO {
  log: (line: string) => void;
  transport?: OAuthTransport;
  sleep?: (ms: number) => Promise<void>;
  env?: Env;
}

/** Device sign-in to Honcho cloud; the grant goes to hosts.codex.oauth. Returns the saved grant. */
export async function login(io: LoginIO): Promise<OAuthTokens> {
  const env = io.env ?? envFor();
  const settings = loadSettings(env);
  if (!usesHostedApi(settings)) {
    throw new Error(
      `Sign-in is for Honcho cloud, and this config points at ${settings.baseUrl}. ` +
        "For a self-hosted Honcho, set hosts.codex.apiKey in the config file or HONCHO_API_KEY.",
    );
  }
  const { device, clientId } = await requestDevice(io.transport);
  io.log(`Open ${device.verificationUriComplete}`);
  io.log(`and confirm the code ${device.userCode}. Waiting for approval…`);
  const tokens = await pollForToken(device, { clientId, sleep: io.sleep, ...io.transport });
  await migrateConfig(env);
  const path = configPath(env);
  await saveGrant(path, HOST, tokens);
  io.log(`Signed in. Saved to hosts.${HOST}.oauth in ${path}.`);
  if (env.HONCHO_API_KEY) io.log("HONCHO_API_KEY is set in this shell and takes precedence over the sign-in while it is set.");
  return tokens;
}

/** Remove hosts.codex.oauth. Returns false when there was no sign-in. */
export async function logout(env: Env = envFor()): Promise<boolean> {
  const path = configPath(env);
  const block = readConfigFile(env).hosts?.[HOST];
  if (!isObj(block) || !isObj(block.oauth)) return false;
  await saveGrant(path, HOST, null);
  return true;
}

/** True when the file holds only the honcho CLI's own browser sign-in, which Codex does not use. */
export function hasCliOnlySignIn(file: Record<string, any>): boolean {
  const grant = (v: unknown) => isObj(v) && typeof v.accessToken === "string" && v.accessToken !== "";
  return grant(file.oauth) || grant(file.hosts?.["honcho-cli"]?.oauth);
}

/** One line for `status` / `install`: which credential is in use, and its state. */
export function describeCredential(cred: Credential | null, opts: { hosted: boolean; file: Record<string, any> }): string {
  if (!cred) {
    if (opts.hosted && hasCliOnlySignIn(opts.file)) return `none. ${CLI_ONLY_MESSAGE}`;
    if (opts.hosted) return `none: ${LOGIN_HINT}, or set HONCHO_API_KEY`;
    return `none: set hosts.${HOST}.apiKey or HONCHO_API_KEY (sign-in is for Honcho cloud only)`;
  }
  switch (cred.source) {
    case "env":
      return "HONCHO_API_KEY (environment)";
    case "apiKey":
      return `API key (hosts.${HOST}.apiKey)`;
    case "oauth": {
      if (signInDead(cred)) return `Codex sign-in (hosts.${HOST}.oauth), expired: ${LOGIN_HINT}`;
      const until = cred.expiresAt ? new Date(cred.expiresAt * 1000).toISOString() : "unknown";
      return cred.expired
        ? `Codex sign-in (hosts.${HOST}.oauth), access token expired at ${until}${cred.error ? ` (refresh failed: ${cred.error})` : ""}`
        : `Codex sign-in (hosts.${HOST}.oauth), access token valid until ${until}`;
    }
  }
}

// ── expired sign-in notice ────────────────────────────────────────────────────

function noticePath(env: Env): string {
  return join(dataDir(env), "signin-notice");
}

/**
 * The message to show once when the sign-in is dead: the server rejected its
 * refresh, or the access token expired with nothing to refresh it. Returns null
 * when there is nothing to say, or it was already said for this grant.
 */
export function expiredSignInNotice(cred: Credential | null, env: Env = envFor()): string | null {
  if (!cred || !signInDead(cred)) return null;
  const stamp = String(cred.expiresAt ?? 0);
  const path = noticePath(env);
  try {
    if (existsSync(path) && readFileSync(path, "utf-8").trim() === stamp) return null;
    mkdirSync(dataDir(env), { recursive: true });
    writeFileSync(path, stamp);
  } catch {
    // still say it; at worst it is said again next session
  }
  return `Honcho: your Codex sign-in has expired, so memory is off for this session. To turn it back on, ${LOGIN_HINT}.`;
}
