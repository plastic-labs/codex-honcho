import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig, loadConfigDetailed, loadLocalSettings, OAUTH_CLIENT_ID, FALLBACK_CLIENT_ID } from "../src/config.ts";
import { CLI_ONLY_MESSAGE, describeCredential, expiredSignInNotice, login, logout } from "../src/auth.ts";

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

test("precedence: HONCHO_API_KEY, then the Codex sign-in, then hosts.codex.apiKey", async () => {
  write({ hosts: { codex: { apiKey: "hch-block", oauth: grant() } } });
  process.env.HONCHO_API_KEY = "hch-env";
  expect((await loadConfig())!.auth.source).toBe("env");
  expect((await loadConfig())!.apiKey).toBe("hch-env");

  delete process.env.HONCHO_API_KEY;
  const cfg = (await loadConfig())!;
  expect(cfg.auth.source).toBe("oauth");
  expect(cfg.apiKey).toBe("at-1");

  write({ hosts: { codex: { apiKey: "hch-block", schemaVersion: 2 } } });
  expect((await loadConfig())!.auth.source).toBe("apiKey");
  expect(calls).toEqual([]); // nothing needed a refresh
});

test("a sign-in is cloud only: a self-hosted block uses its key", async () => {
  write({ hosts: { codex: { apiKey: "hch-local", baseUrl: "http://localhost:8000", oauth: grant(), schemaVersion: 2 } } });
  const cfg = (await loadConfig())!;
  expect(cfg.auth.source).toBe("apiKey");
  expect(cfg.baseUrl).toBe("http://localhost:8000");
});

test("the honcho CLI's browser sign-in is never used, and status says what to do", async () => {
  write({ environmentUrl: "https://api.honcho.dev", oauth: grant({ clientId: "honcho-cli" }), peerName: "alice" });
  const { config, cred } = await loadConfigDetailed();
  expect(config).toBeNull();
  expect(cred).toBeNull();
  expect(describeCredential(cred, { hosted: true, file: read() })).toBe(`none. ${CLI_ONLY_MESSAGE}`);
  expect(CLI_ONLY_MESSAGE).toBe(
    "Honcho CLI is signed in through your browser. Codex needs its own sign-in: run `codex-honcho login`.",
  );
  // The CLI's grant is untouched.
  expect(read().oauth.accessToken).toBe("at-1");
  expect(calls).toEqual([]);
});

test("refresh: a grant near expiry is refreshed with its own client and saved", async () => {
  write({ hosts: { codex: { oauth: grant({ accessExpiresAt: now() + 30, clientId: FALLBACK_CLIENT_ID }), schemaVersion: 2 } } });
  serve((form) =>
    form.grant_type === "refresh_token" && form.refresh_token === "rt-1"
      ? { status: 200, body: { access_token: "at-2", refresh_token: "rt-2", expires_in: 3600, scope: "write" } }
      : { status: 400, body: { error: "invalid_request" } },
  );
  const cfg = (await loadConfig())!;
  expect(cfg.apiKey).toBe("at-2");
  expect(calls).toHaveLength(1);
  expect(calls[0].form.client_id).toBe(FALLBACK_CLIENT_ID);
  const stored = read().hosts.codex.oauth;
  expect(stored.accessToken).toBe("at-2");
  expect(stored.refreshToken).toBe("rt-2");
  expect(stored.clientId).toBe(FALLBACK_CLIENT_ID);
});

test("expiry: a rejected refresh turns memory off and is reported once", async () => {
  write({ hosts: { codex: { oauth: grant({ accessExpiresAt: now() - 10 }), schemaVersion: 2 } } });
  serve(() => ({ status: 400, body: { error: "invalid_grant" } }));
  const { config, cred } = await loadConfigDetailed();
  expect(config).toBeNull();
  expect(cred!.reauthRequired).toBe(true);
  expect(describeCredential(cred, { hosted: true, file: read() })).toContain("expired: run `codex-honcho login`");
  const first = expiredSignInNotice(cred);
  expect(first).toContain("codex-honcho login");
  expect(expiredSignInNotice(cred)).toBeNull(); // said once
});

test("expiry: an expired token with no refresh token is dead too; offline it is not", async () => {
  write({ hosts: { codex: { oauth: grant({ accessExpiresAt: now() - 10, refreshToken: "" }), schemaVersion: 2 } } });
  expect(await loadConfig()).toBeNull();
  expect(loadLocalSettings()).toBeNull();

  // A refresh that fails for a transient reason keeps the old token: the server judges it.
  write({ hosts: { codex: { oauth: grant({ accessExpiresAt: now() - 10 }), schemaVersion: 2 } } });
  globalThis.fetch = (async () => {
    throw new Error("offline");
  }) as unknown as typeof fetch;
  const { config, cred } = await loadConfigDetailed();
  expect(config!.apiKey).toBe("at-1");
  expect(cred!.error).toBe("connection_error");
  expect(expiredSignInNotice(cred)).toBeNull();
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
  expect((await loadConfig())!.auth.source).toBe("oauth");

  expect(await logout()).toBe(true);
  expect(read().hosts.codex.oauth).toBeUndefined();
  expect(await logout()).toBe(false);
});

test("login refuses a self-hosted endpoint", async () => {
  write({ hosts: { codex: { apiKey: "k", baseUrl: "http://localhost:8000", schemaVersion: 2 } } });
  await expect(login({ log: () => {} })).rejects.toThrow("Sign-in is for Honcho cloud");
  expect(calls).toEqual([]);
});
