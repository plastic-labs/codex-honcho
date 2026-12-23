import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CLI_ONLY_MESSAGE, loadConfig, refreshCredential, resolveProject, SignInExpired } from "../src/config.ts";
import { canSignIn, describeCredential, expiredSignInNotice, FALLBACK_CLIENT_ID, login, logout, OAUTH_CLIENT_ID } from "../src/auth.ts";

const ENV_KEYS = ["HONCHO_API_KEY", "HONCHO_CONFIG_DIR", "HONCHO_CONFIG_PATH", "HONCHO_BASE_URL"];
const saved: Record<string, string | undefined> = {};
const realFetch = globalThis.fetch;
let dir = "";
let path = "";
let calls: Array<{ url: string; form: Record<string, string> }> = [];

const now = () => Math.floor(Date.now() / 1000);
const grant = (o: Partial<Record<string, unknown>> = {}) => ({
  accessToken: "at-1",
  refreshToken: "rt-1",
  accessExpiresAt: now() + 3600,
  clientId: OAUTH_CLIENT_ID,
  scope: "write",
  ...o,
});

function write(obj: object) {
  writeFileSync(path, JSON.stringify(obj));
}
function read() {
  return JSON.parse(readFileSync(path, "utf-8"));
}

// The OAuth server, answering by grant type.
function serve(handler: (form: Record<string, string>, url: string) => { status: number; body: unknown }) {
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const form = Object.fromEntries(new URLSearchParams(String(init.body)));
    calls.push({ url: String(url), form });
    const r = handler(form, String(url));
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

beforeEach(() => {
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  dir = mkdtempSync(join(tmpdir(), "codex-honcho-auth-"));
  path = join(dir, "config.json");
  process.env.HONCHO_CONFIG_PATH = path;
  calls = [];
  serve(() => ({ status: 500, body: { error: "unexpected" } }));
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

test("the honcho CLI's browser sign-in is not Codex's, and the notice says what to do", () => {
  write({ environmentUrl: "https://api.honcho.dev", oauth: grant({ clientId: "honcho-cli" }), peerName: "alice" });
  const project = resolveProject(dir);
  expect(project.config).toBeNull();
  expect(project.notice).toBe(CLI_ONLY_MESSAGE);
  expect(CLI_ONLY_MESSAGE).toBe(
    "Honcho CLI is signed in through your browser. Codex needs its own sign-in: run `codex-honcho login`.",
  );
});

async function signInError(): Promise<SignInExpired> {
  const config = loadConfig(dir)!;
  expect(config.auth).toBe("oauth");
  try {
    await refreshCredential(config);
  } catch (e) {
    if (e instanceof SignInExpired) return e;
    throw e;
  }
  throw new Error("refresh did not fail");
}

test("expiry: a rejected refresh turns memory off and is reported once", async () => {
  write({ hosts: { codex: { oauth: grant({ accessExpiresAt: now() - 10 }), schemaVersion: 2 } } });
  serve(() => ({ status: 400, body: { error: "invalid_grant" } }));
  const { credential } = await signInError();
  expect(describeCredential(credential)).toContain("expired: run `codex-honcho login`");
  expect(expiredSignInNotice(credential)).toContain("codex-honcho login");
  expect(expiredSignInNotice(credential)).toBeNull(); // said once
});

test("expiry: an expired token with no refresh token is dead too; offline it is not", async () => {
  write({ hosts: { codex: { oauth: grant({ accessExpiresAt: now() - 10, refreshToken: "" }), schemaVersion: 2 } } });
  await signInError();

  // A refresh that fails offline keeps the old token: the server judges it.
  write({ hosts: { codex: { oauth: grant({ accessExpiresAt: now() - 10 }), schemaVersion: 2 } } });
  globalThis.fetch = (async () => {
    throw new Error("offline");
  }) as unknown as typeof fetch;
  const config = loadConfig(dir)!;
  await refreshCredential(config);
  expect(config.apiKey).toBe("at-1");
});

test("login: device flow falls back to honcho-cli while codex-honcho is unregistered, and saves to hosts.codex", async () => {
  write({ apiKey: "hch-root", peerName: "alice", hosts: { codex: { apiKey: "hch-codex" }, claude_code: { apiKey: "hch-claude" } } });
  serve((form, url) => {
    if (url.endsWith("/device_authorization")) {
      if (form.client_id === OAUTH_CLIENT_ID) return { status: 400, body: { error: "invalid_client" } };
      return {
        status: 200,
        body: { device_code: "dc", user_code: "ABCD-EFGH", verification_uri: "https://app.honcho.dev/device", expires_in: 600, interval: 1 },
      };
    }
    return { status: 200, body: { access_token: "at-new", refresh_token: "rt-new", expires_in: 3600, scope: "write" } };
  });
  const lines: string[] = [];
  await login({ log: (l) => lines.push(l), sleep: async () => {} });
  expect(calls.map((c) => c.form.client_id)).toEqual([OAUTH_CLIENT_ID, FALLBACK_CLIENT_ID, FALLBACK_CLIENT_ID]);
  expect(calls[0].form.source).toBe("codex");
  expect(lines.join("\n")).toContain("ABCD-EFGH");
  const file = read();
  expect(file.hosts.codex.oauth).toMatchObject({ accessToken: "at-new", refreshToken: "rt-new", clientId: FALLBACK_CLIENT_ID });
  expect(file.hosts.codex.apiKey).toBeUndefined(); // signing in replaces the key
  expect(file.hosts.codex.peerName).toBe("alice"); // migrated first
  expect(file.apiKey).toBe("hch-root");
  expect(file.hosts.claude_code).toEqual({ apiKey: "hch-claude" });
  expect(loadConfig(dir)!.auth).toBe("oauth");

  expect(await logout()).toBe(true);
  expect(read().hosts.codex.oauth).toBeUndefined();
  expect(await logout()).toBe(false);
});

test("login refuses a self-hosted endpoint", async () => {
  write({ hosts: { codex: { apiKey: "k", baseUrl: "http://localhost:8000", schemaVersion: 2 } } });
  await expect(login({ log: () => {} })).rejects.toThrow("Sign-in is for Honcho cloud");
  expect(calls).toEqual([]);
});

test("login and canSignIn refuse a self-hosted file even when HONCHO_BASE_URL names the cloud", async () => {
  write({ hosts: { codex: { apiKey: "hch-local", baseUrl: "http://localhost:8000", schemaVersion: 2 } } });
  const before = readFileSync(path, "utf-8");
  process.env.HONCHO_BASE_URL = "https://api.honcho.dev";
  expect(canSignIn()).toBe(false);
  await expect(login({ log: () => {} })).rejects.toThrow("this config points at http://localhost:8000");
  expect(calls).toEqual([]);
  expect(readFileSync(path, "utf-8")).toBe(before); // the self-hosted key stays
});
