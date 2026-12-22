import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_BASE_URL,
  OAuthError,
  isCloud,
  pollForToken,
  requestDeviceCode,
  saveGrant,
  type Credential,
  type DeviceCode,
  type OAuthTokens,
  type OAuthTransport,
} from "@honcho-ai/harness-plugin-core";
import { LOGIN_HINT, configPath, saveConfig, signInDead } from "./config.ts";
import { apiOrigin, HOST, record, settings } from "./settings.ts";
import { stateDir } from "./state.ts";

// The approval screen names the client. `honcho-cli` is used until Honcho cloud registers `codex-honcho`.
export const OAUTH_CLIENT_ID = "codex-honcho";
export const FALLBACK_CLIENT_ID = "honcho-cli";

function globalFile(): Record<string, any> {
  const path = configPath();
  return existsSync(path) ? record(JSON.parse(readFileSync(path, "utf8"))) : {};
}

function globalBaseUrl(file = globalFile()): string {
  const env = process.env.HONCHO_BASE_URL;
  return env ? apiOrigin(env) : savedBaseUrl(file);
}

function savedBaseUrl(file = globalFile()): string {
  return settings(file).baseUrl ?? DEFAULT_BASE_URL;
}

// The server sign-in would serve. Signing in drops the block's apiKey and baseUrl,
// so the server saved in the file must be the cloud too, whatever HONCHO_BASE_URL says.
function signInServer(): string {
  const file = globalFile();
  const saved = savedBaseUrl(file);
  return isCloud(saved) ? globalBaseUrl(file) : saved;
}

// The grant keeps the client that issued it, and refresh uses that one.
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
}

// Device sign-in to Honcho cloud, saved to hosts.codex.oauth.
export async function login(io: LoginIO): Promise<OAuthTokens> {
  const baseUrl = signInServer();
  if (!isCloud(baseUrl)) {
    throw new Error(
      `Sign-in is for Honcho cloud, and this config points at ${baseUrl}. ` +
        "For a self-hosted Honcho, pipe an API key to codex-honcho setup or set HONCHO_API_KEY.",
    );
  }
  const { device, clientId } = await requestDevice(io.transport);
  io.log(`Open ${device.verificationUriComplete}`);
  io.log(`and confirm the code ${device.userCode}. Waiting for approval…`);
  const tokens = await pollForToken(device, { clientId, sleep: io.sleep, ...io.transport });
  const path = await saveConfig({});
  await saveGrant(path, HOST, tokens);
  io.log(`Signed in. Saved to hosts.${HOST}.oauth in ${path}.`);
  if (process.env.HONCHO_API_KEY) io.log("HONCHO_API_KEY is set in this shell and takes precedence while it is set.");
  return tokens;
}

// Returns false when there was no sign-in.
export async function logout(): Promise<boolean> {
  if (!record(record(record(globalFile().hosts)[HOST]).oauth).accessToken) return false;
  await saveGrant(configPath(), HOST, null);
  return true;
}

export function canSignIn(): boolean {
  return isCloud(signInServer());
}

export type CredentialState = Credential | { source: "project" };

// One line for `status` and `install`: which credential is in use, and its state.
export function describeCredential(cred: CredentialState): string {
  switch (cred.source) {
    case "env":
      return "HONCHO_API_KEY (environment)";
    case "apiKey":
      return `API key (hosts.${HOST}.apiKey)`;
    case "project":
      return "API key (repo-local .honcho/config.json)";
    case "oauth": {
      if (signInDead(cred)) return `Codex sign-in (hosts.${HOST}.oauth), expired: ${LOGIN_HINT}`;
      const until = cred.expiresAt ? new Date(cred.expiresAt * 1000).toISOString() : "unknown";
      return cred.expired
        ? `Codex sign-in (hosts.${HOST}.oauth), access token expired at ${until}${cred.error ? ` (refresh failed: ${cred.error})` : ""}`
        : `Codex sign-in (hosts.${HOST}.oauth), access token valid until ${until}`;
    }
  }
}

// Said once per grant, or null when there is nothing to say.
export function expiredSignInNotice(cred: Credential | null): string | null {
  if (!cred || !signInDead(cred)) return null;
  const stamp = String(cred.expiresAt ?? 0);
  const dir = stateDir("auth");
  const path = join(dir, "signin-notice");
  try {
    if (existsSync(path) && readFileSync(path, "utf-8").trim() === stamp) return null;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(path, stamp, { mode: 0o600 });
  } catch {
    // Said again next session at worst.
  }
  return `Honcho: your Codex sign-in has expired, so memory is paused. To turn it back on, ${LOGIN_HINT}.`;
}
