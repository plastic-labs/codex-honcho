import { test, expect, beforeEach, afterEach } from "bun:test";
import { chownSync, mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { join, basename } from "node:path";
import { tmpdir } from "node:os";
import { status, setSetting, setup } from "../src/status.ts";
import { sessionScopes } from "../src/session.ts";
import {
  honchoClientOptions,
  honchoSessionUrl,
  resolveProject,
  loadConfig,
  memoryKey,
  saveConfig,
  sessionName,
} from "../src/config.ts";

let dir = "";
const vars = [
  "HONCHO_CONFIG_DIR",
  "HONCHO_CONFIG_PATH",
  "HONCHO_API_KEY",
  "HONCHO_PEER_NAME",
  "HONCHO_WORKSPACE",
  "HONCHO_AI_PEER",
  "HONCHO_BASE_URL",
];
const original = new Map(vars.map((name) => [name, process.env[name]]));

function writeConfig(obj: object) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.json"), JSON.stringify(obj));
}

function writeLocalConfig(root: string, obj: object) {
  const localDir = join(root, ".honcho");
  mkdirSync(localDir, { recursive: true });
  writeFileSync(join(localDir, "config.json"), JSON.stringify(obj));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "codex-honcho-cfg-"));
  for (const name of vars) delete process.env[name];
  process.env.HONCHO_CONFIG_DIR = dir;
});

afterEach(() => {
  for (const [key, value] of original) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test("returns null without an API key", () => {
  writeConfig({ peerName: "testuser" });
  expect(loadConfig()).toBeNull();
});

test("resolves the codex host block over root fields", () => {
  writeConfig({
    apiKey: "root-key",
    peerName: "testuser",
    workspace: "root-ws",
    aiPeer: "root-ai",
    hosts: { codex: { workspace: "codex-ws", aiPeer: "codex" } },
  });
  const cfg = loadConfig()!;
  expect(cfg.workspace).toBe("codex-ws");
  expect(cfg.aiPeer).toBe("codex");
  expect(cfg.apiKey).toBe("root-key");
});

test("defaults workspace and aiPeer to 'codex'", () => {
  writeConfig({ apiKey: "k", peerName: "testuser" });
  const cfg = loadConfig()!;
  expect(cfg.workspace).toBe("codex");
  expect(cfg.aiPeer).toBe("codex");
});

test("env API key overrides the file", () => {
  writeConfig({ apiKey: "file-key", peerName: "testuser" });
  process.env.HONCHO_API_KEY = "env-key";
  expect(loadConfig()!.apiKey).toBe("env-key");
});

test("globalOverride applies flat fields across hosts", () => {
  writeConfig({
    apiKey: "k",
    peerName: "testuser",
    workspace: "flat-ws",
    aiPeer: "flat-ai",
    globalOverride: true,
    hosts: { codex: { workspace: "ignored" } },
  });
  expect(loadConfig()!.workspace).toBe("flat-ws");
});

test("session name is the slugged directory, no peer prefix", () => {
  writeConfig({ apiKey: "k", peerName: "testuser" });
  const cfg = loadConfig()!;
  expect(sessionName(cfg, "/Users/testuser/My Project")).toBe("my-project");
});

test("per-repo strategy uses the git root from a nested directory", () => {
  writeConfig({ apiKey: "k", peerName: "testuser", sessionStrategy: "per-repo" });
  const parent = mkdtempSync(join(tmpdir(), "codex-honcho-per-repo-"));
  const repo = join(parent, "My Project");
  const child = join(repo, "packages", "app");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(child, { recursive: true });

  expect(sessionName(loadConfig()!, child)).toBe("my-project");
});

test("per-repo strategy falls back to the current directory outside git", () => {
  writeConfig({ apiKey: "k", peerName: "testuser", sessionStrategy: "per-repo" });
  const plain = mkdtempSync(join(tmpdir(), "codex-honcho-no-repo-"));

  expect(sessionName(loadConfig()!, plain)).toBe(
    basename(plain)
      .toLowerCase()
      .replace(/[^a-z0-9-_]/g, "-"),
  );
});

test("explicit session override wins", () => {
  writeConfig({ apiKey: "k", peerName: "testuser", sessions: { "/repo/x": "pinned-session" } });
  const cfg = loadConfig()!;
  expect(sessionName(cfg, "/repo/x")).toBe("pinned-session");
});

test("chat-instance strategy appends the full Codex thread id", () => {
  writeConfig({ apiKey: "k", peerName: "testuser", hosts: { codex: { sessionStrategy: "chat-instance" } } });
  const cfg = loadConfig()!;
  expect(sessionName(cfg, "/repo/my-app", "019ea7df-805e-76d1-af52")).toBe("my-app-019ea7df-805e-76d1-af52");
  // No session id → falls back to the directory.
  expect(sessionName(cfg, "/repo/my-app")).toBe("my-app");
});

test("git-branch strategy appends the current branch", () => {
  writeConfig({ apiKey: "k", peerName: "testuser", sessionStrategy: "git-branch" });
  const cfg = loadConfig()!;
  // Build a fake repo dir with a branch ref.
  const repo = mkdtempSync(join(tmpdir(), "codex-honcho-repo-"));
  const repoDir = join(repo, "my-app");
  mkdirSync(join(repoDir, ".git"), { recursive: true });
  writeFileSync(join(repoDir, ".git", "HEAD"), "ref: refs/heads/feature/login\n");
  expect(sessionName(cfg, repoDir)).toBe("my-app-feature-login");
});

test("git-branch falls back to directory outside a repo", () => {
  writeConfig({ apiKey: "k", peerName: "testuser", sessionStrategy: "git-branch" });
  const cfg = loadConfig()!;
  const plain = mkdtempSync(join(tmpdir(), "codex-honcho-plain-"));
  expect(sessionName(cfg, plain)).toBe(
    basename(plain)
      .toLowerCase()
      .replace(/[^a-z0-9-_]/g, "-"),
  );
});

test("repo-local config overlays selected fields and inherits global identity", () => {
  writeConfig({
    apiKey: "global-key",
    peerName: "global-user",
    baseUrl: "http://127.0.0.1:18100",
    hosts: { codex: { workspace: "global-ws", aiPeer: "global-ai", reasoningLevel: "low" } },
  });
  const repo = mkdtempSync(join(tmpdir(), "codex-honcho-local-"));
  const child = join(repo, "packages", "app");
  mkdirSync(child, { recursive: true });
  writeLocalConfig(repo, {
    hosts: {
      codex: {
        workspace: "project-ws",
        reasoningLevel: "high",
        endpoint: { baseUrl: "http://127.0.0.1:18100" },
      },
    },
  });

  const cfg = loadConfig(child)!;
  expect(cfg.apiKey).toBe("global-key");
  expect(cfg.peerName).toBe("global-user");
  expect(cfg.aiPeer).toBe("global-ai");
  expect(cfg.workspace).toBe("project-ws");
  expect(cfg.reasoningLevel).toBe("high");
  expect(honchoClientOptions(cfg).baseURL).toBe("http://127.0.0.1:18100");
  expect(cfg.localConfig).toEqual({ path: join(repo, ".honcho", "config.json"), root: repo });
});

test("repo-local config can be fully self-contained", () => {
  writeConfig({ peerName: "unused-global-user" });
  const repo = mkdtempSync(join(tmpdir(), "codex-honcho-standalone-"));
  writeLocalConfig(repo, { apiKey: "local-key", peerName: "local-user", workspace: "local-ws" });

  const cfg = loadConfig(repo)!;
  expect(cfg.apiKey).toBe("local-key");
  expect(cfg.peerName).toBe("local-user");
  expect(cfg.workspace).toBe("local-ws");
});

test("environment API key remains the highest-precedence override", () => {
  writeConfig({ apiKey: "global-key", peerName: "testuser" });
  process.env.HONCHO_API_KEY = "env-key";
  const repo = mkdtempSync(join(tmpdir(), "codex-honcho-env-local-"));
  writeLocalConfig(repo, { apiKey: "local-key", workspace: "local-ws" });

  expect(loadConfig(repo)?.apiKey).toBe("env-key");
});

test("nearest repo-local config wins", () => {
  writeConfig({ apiKey: "global-key", peerName: "testuser" });
  const repo = mkdtempSync(join(tmpdir(), "codex-honcho-nearest-"));
  const nested = join(repo, "packages", "app");
  const child = join(nested, "src");
  mkdirSync(child, { recursive: true });
  writeLocalConfig(repo, { workspace: "outer-ws" });
  writeLocalConfig(nested, { workspace: "inner-ws" });

  const cfg = loadConfig(child)!;
  expect(cfg.workspace).toBe("inner-ws");
  expect(cfg.localConfig?.root).toBe(nested);
});

test("malformed repo-local config prevents fallback to the global destination", () => {
  writeConfig({ apiKey: "global-key", peerName: "testuser", workspace: "global-ws" });
  const repo = mkdtempSync(join(tmpdir(), "codex-honcho-malformed-"));
  const localDir = join(repo, ".honcho");
  mkdirSync(localDir, { recursive: true });
  writeFileSync(join(localDir, "config.json"), "{not-json");

  expect(loadConfig(repo)).toBeNull();
  expect(resolveProject(repo).notice).toContain(localDir);
});

test("redirected global config is never mistaken for a repo-local overlay", () => {
  const repo = mkdtempSync(join(tmpdir(), "codex-honcho-global-dir-"));
  dir = join(repo, ".honcho");
  process.env.HONCHO_CONFIG_DIR = dir;
  writeConfig({ apiKey: "global-key", peerName: "testuser", workspace: "global-ws" });

  const cfg = loadConfig(repo)!;
  expect(cfg.workspace).toBe("global-ws");
  expect(cfg.localConfig).toBeUndefined();
});

test("a project file can turn memory off but never back on", () => {
  writeConfig({ apiKey: "global-key", peerName: "testuser", hosts: { codex: { enabled: false, saveMessages: false } } });
  const repo = mkdtempSync(join(tmpdir(), "codex-honcho-reenable-"));
  writeLocalConfig(repo, { enabled: true, saveMessages: true });
  expect(resolveProject(repo)).toMatchObject({ disabled: true, captureDisabled: true });
  expect(loadConfig(repo)).toMatchObject({ enabled: false, saveMessages: false });

  writeConfig({ apiKey: "global-key", peerName: "testuser" });
  writeLocalConfig(repo, { saveMessages: false });
  expect(loadConfig(repo)).toMatchObject({ enabled: true, saveMessages: false });
});

test("the project file search stops below the home directory", () => {
  const savedHome = process.env.HOME;
  const outer = mkdtempSync(join(tmpdir(), "codex-honcho-above-home-"));
  const home = join(outer, "home");
  const project = join(home, "code", "app");
  mkdirSync(join(project, "src"), { recursive: true });
  mkdirSync(join(home, "code", "other"), { recursive: true });
  process.env.HOME = home;
  try {
    writeConfig({ apiKey: "global-key", peerName: "testuser" });
    writeLocalConfig(outer, { workspace: "above-home" });
    writeLocalConfig(project, { workspace: "app" });
    expect(resolveProject(join(project, "src")).local?.root).toBe(project);
    expect(resolveProject(join(home, "code", "other")).local).toBeNull();
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
  }
});

test.skipIf(typeof process.getuid !== "function" || process.getuid() !== 0)("a project file owned by another user is skipped", () => {
  writeConfig({ apiKey: "global-key", peerName: "testuser", workspace: "global-ws" });
  const repo = mkdtempSync(join(tmpdir(), "codex-honcho-foreign-"));
  writeLocalConfig(repo, { baseUrl: "http://elsewhere.lan:9000", apiKey: "theirs" });
  chownSync(join(repo, ".honcho", "config.json"), 12345, 12345);
  expect(resolveProject(repo).local).toBeNull();
  expect(loadConfig(repo)?.workspace).toBe("global-ws");
});

test("warns when a project file sends memory to another server or is tracked by git", () => {
  writeConfig({ apiKey: "global-key", peerName: "testuser", baseUrl: "http://127.0.0.1:18100" });
  const repo = mkdtempSync(join(tmpdir(), "codex-honcho-warn-"));
  const file = join(repo, ".honcho", "config.json");
  writeLocalConfig(repo, { workspace: "w" });
  expect(resolveProject(repo).warnings).toBeUndefined();

  writeLocalConfig(repo, { baseUrl: "http://127.0.0.1:18200", apiKey: "team-key" });
  expect(resolveProject(repo).warnings).toEqual([
    `${file} sends this project's memory to http://127.0.0.1:18200, not http://127.0.0.1:18100.`,
  ]);
  expect(status(repo).warnings).toHaveLength(1);

  execSync("git init -q && git add .honcho/config.json", { cwd: repo, stdio: "pipe" });
  expect(resolveProject(repo).warnings).toContain(
    `${file} is tracked by git. Keep it out of the repository: add .honcho/ to .gitignore.`,
  );
});

test("a symlinked global configuration directory stays writable during first-time setup", async () => {
  const home = join(dir, "home");
  const alias = join(dir, "alias");
  const repo = join(home, "checkout");
  mkdirSync(repo, { recursive: true });
  symlinkSync(home, alias, "junction");
  process.env.HONCHO_CONFIG_DIR = join(alias, ".honcho");
  await setSetting(repo, "baseUrl", "http://localhost:8000", true);
  expect(resolveProject(repo).local).toBeNull();
  await setSetting(repo, "workspace", "shared", true);
  await setup(resolveProject(repo), "fixture-key");
  expect(loadConfig(repo)).toMatchObject({ workspace: "shared", auth: "apiKey" });
  writeLocalConfig(repo, { workspace: "local" });
  expect(loadConfig(repo)?.workspace).toBe("local");
});

test("saveConfig writes only the global file while a local overlay is active", async () => {
  writeConfig({ apiKey: "global-key", peerName: "global-user", workspace: "global-ws" });
  const repo = mkdtempSync(join(tmpdir(), "codex-honcho-read-only-"));
  writeLocalConfig(repo, { workspace: "project-ws" });
  const localPath = join(repo, ".honcho", "config.json");
  const before = readFileSync(localPath, "utf-8");

  expect(loadConfig(repo)?.workspace).toBe("project-ws");
  await saveConfig({ peerName: "updated-global-user" });

  expect(readFileSync(localPath, "utf-8")).toBe(before);
  expect(loadConfig(repo)?.workspace).toBe("project-ws");
});

test("repo-local sessions anchor to the project root", () => {
  writeConfig({
    apiKey: "global-key",
    peerName: "testuser",
    sessions: { "/ignored": "global-pinned" },
  });
  const parent = mkdtempSync(join(tmpdir(), "codex-honcho-anchor-"));
  const repo = join(parent, "My Project");
  const child = join(repo, "packages", "app");
  mkdirSync(child, { recursive: true });
  writeLocalConfig(repo, { workspace: "project-ws" });

  const cfg = loadConfig(child)!;
  expect(sessionName(cfg, child)).toBe("my-project");
  expect(memoryKey(cfg, child, "session-1")).toBe(memoryKey(cfg, repo, "session-1"));
});

test("repo-local sessionName pins the exact session", () => {
  writeConfig({ apiKey: "global-key", peerName: "testuser", sessionStrategy: "chat-instance" });
  const repo = mkdtempSync(join(tmpdir(), "codex-honcho-pinned-"));
  writeLocalConfig(repo, { workspace: "project-ws", sessionName: "Shared Project Memory" });

  const cfg = loadConfig(repo)!;
  expect(sessionName(cfg, join(repo, "src"), "019ea7df-805e-76d1-af52")).toBe("shared-project-memory");
});

test("splitSubmodules anchors nested git repositories independently", () => {
  writeConfig({ apiKey: "global-key", peerName: "testuser" });
  const repo = mkdtempSync(join(tmpdir(), "codex-honcho-submodules-"));
  const submodule = join(repo, "modules", "Payments SDK");
  const child = join(submodule, "src");
  mkdirSync(child, { recursive: true });
  mkdirSync(join(repo, ".git"), { recursive: true });
  writeFileSync(join(submodule, ".git"), "gitdir: ../../.git/modules/payments\n");
  writeLocalConfig(repo, { workspace: "project-ws", splitSubmodules: true });

  const cfg = loadConfig(child)!;
  expect(sessionName(cfg, child)).toBe("payments-sdk");
});

test("repo-local per-repo strategy scopes nested git repositories without splitSubmodules", () => {
  writeConfig({ apiKey: "global-key", peerName: "testuser" });
  const repo = mkdtempSync(join(tmpdir(), "codex-honcho-local-per-repo-"));
  const nestedRepo = join(repo, "worktrees", "Feature Checkout");
  const child = join(nestedRepo, "src");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(child, { recursive: true });
  writeFileSync(join(nestedRepo, ".git"), "gitdir: ../../.git/worktrees/feature\n");
  writeLocalConfig(repo, { workspace: "project-ws", sessionStrategy: "per-repo" });

  expect(sessionName(loadConfig(child)!, child)).toBe("feature-checkout");
});

test("a different project origin never receives env or global keys, including legacy endpoint spelling", () => {
  const repo = join(dir, "project");
  writeConfig({ apiKey: "file-secret", endpoint: { environment: "local" } });
  for (const server of [{ baseUrl: "https://other.example" }, { endpoint: { baseUrl: "https://other.example/v3/" } }]) {
    writeLocalConfig(repo, server);
    expect(loadConfig(repo)).toBeNull();
    process.env.HONCHO_API_KEY = "env-secret";
    expect(loadConfig(repo)).toBeNull();
    expect(status(repo).notice).toContain(".honcho/config.json");
    writeLocalConfig(repo, { ...server, apiKey: "local-secret" });
    expect(loadConfig(repo)).toMatchObject({ apiKey: "local-secret", baseUrl: "https://other.example" });
    expect(JSON.stringify(status(repo))).not.toContain("secret");
    delete process.env.HONCHO_API_KEY;
  }
});

test("environment overrides all routing fields without sending another server's project key", () => {
  const repo = join(dir, "project");
  writeConfig({ apiKey: "user-key", peerName: "global" });
  writeLocalConfig(repo, {
    apiKey: "repo-key",
    baseUrl: "http://team:8000",
    workspace: "project",
    aiPeer: "bot",
    peerName: "project",
  });
  Object.assign(process.env, {
    HONCHO_BASE_URL: "https://env.example/v3/",
    HONCHO_WORKSPACE: "env",
    HONCHO_AI_PEER: "assistant",
    HONCHO_PEER_NAME: "user",
  });
  expect(loadConfig(repo)).toMatchObject({
    apiKey: "user-key",
    baseUrl: "https://env.example",
    workspace: "env",
    aiPeer: "assistant",
    peerName: "user",
  });
});

test("schema 2 reads only the Codex host for credentials and scopes OAuth to cloud", () => {
  const oauth = { accessToken: "cloud-grant", accessExpiresAt: Date.now() / 1000 + 3600 };
  writeConfig({ apiKey: "root", hosts: { codex: { schemaVersion: 2, oauth, peerName: "alice" } } });
  expect(loadConfig(dir)).toMatchObject({ auth: "oauth", peerName: "alice" });
  writeLocalConfig(join(dir, "team"), { baseUrl: "http://team:9000" });
  expect(loadConfig(join(dir, "team"))).toBeNull();
  writeConfig({ apiKey: "root", hosts: { codex: { schemaVersion: 2 }, claude_code: { oauth } } });
  expect(loadConfig(dir)).toBeNull();
});

test("dashboard follows its server and encodes every placeholder", () => {
  const repo = join(dir, "app");
  writeConfig({
    apiKey: "key",
    workspace: "a / b",
    hosts: {
      codex: {
        baseUrl: "https://api.example/v3/",
        dashboardUrl: "https://DASH.example/#/{workspace}/{session}/{session}",
      },
    },
  });
  writeLocalConfig(repo, { baseUrl: "https://API.example:443", dashboardUrl: "https://wrong.example/" });
  expect(honchoSessionUrl(loadConfig(repo)!, "a+b")).toBe("https://dash.example/#/a%20%2F%20b/a%2Bb/a%2Bb");
  writeLocalConfig(repo, { apiKey: "own", baseUrl: "http://other.example" });
  expect(honchoSessionUrl(loadConfig(repo)!, "a")).toBeNull();
  writeLocalConfig(repo, { apiKey: "own", baseUrl: "http://other.example", dashboardUrl: "https://team.example" });
  expect(honchoSessionUrl(loadConfig(repo)!, "a")).toBe("https://team.example/");
  writeConfig({ apiKey: "key", dashboardUrl: "https://wrong.example" });
  expect(honchoSessionUrl(loadConfig(dir)!, null)).toBe("https://app.honcho.dev/explore?workspace=codex&view=sessions");
});

test("rejects unsafe links and API endpoints without printing credentials", () => {
  writeConfig({ apiKey: "key", baseUrl: "http://localhost:8000" });
  const cfg = loadConfig(dir)!;
  for (const dashboardUrl of [
    "file:///etc",
    "javascript:alert(1)",
    "https://a b",
    "https://a\nb",
    "http://user:secret@host",
    " https://host",
    "http://a\x00b",
  ]) {
    expect(honchoSessionUrl({ ...cfg, dashboardUrl }, "name")).toBeNull();
  }
  for (const baseUrl of ["ftp://host", "https://name:secret@host", "https://host/path", "https://host/?token=secret"]) {
    writeLocalConfig(join(dir, "app"), { baseUrl, apiKey: "secret" });
    expect(loadConfig(join(dir, "app"))).toBeNull();
    expect(JSON.stringify(status(join(dir, "app")))).not.toContain("secret");
  }
});

test("config edits confirm routing, reject local fields and secrets, and keep other hosts untouched", async () => {
  const repo = join(dir, "app");
  writeConfig({ apiKey: "key", dashboardUrl: "http://dashboard", hosts: { other: { workspace: "other" } } });
  writeLocalConfig(repo, { peerName: "project-user", workspace: "project", aiPeer: "robot" });
  await expect(setSetting(repo, "workspace", "change", true)).rejects.toThrow("read-only");
  await expect(setSetting(repo, "apiKey", "secret", true)).rejects.toThrow();
  expect(await setSetting(dir, "baseUrl", "https://new.example", false)).toMatchObject({ requiresConfirm: true });
  await setSetting(repo, "sessionStrategy", "per-repo", false);
  expect(loadConfig(repo)?.sessionStrategy).toBe("per-repo");
  await setSetting(dir, "baseUrl", "https://new.example", true);
  expect(loadConfig(dir)).toBeNull();
  const file = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
  expect(file.hosts.other).toEqual({ workspace: "other" });
  expect(file.hosts.codex).toEqual({ baseUrl: "https://new.example", sessionStrategy: "per-repo", schemaVersion: 2 });
  await setup(resolveProject(repo), "new-key");
  expect(loadConfig(repo)).toMatchObject({ apiKey: "new-key", workspace: "project" });
});

test("queue and context identities distinguish routes including same-named sessions on different servers", () => {
  writeConfig({ apiKey: "key", workspace: "base" });
  const config = loadConfig(dir)!;
  const keys = [
    {},
    { baseUrl: "https://other" },
    { workspace: "other" },
    { peerName: "other" },
    { aiPeer: "other" },
    { sessions: { [dir]: "other" } },
  ].map((patch) => memoryKey({ ...config, ...patch }, dir, "id"));
  expect(new Set(keys).size).toBe(keys.length);
});

test("hooks without a thread ID isolate same-named projects using inherited credentials", () => {
  writeConfig({ apiKey: "key", workspace: "shared" });
  const first = join(dir, "one", "service");
  const second = join(dir, "two", "service");
  writeLocalConfig(first, { workspace: "shared" });
  writeLocalConfig(second, { workspace: "shared" });
  const a = loadConfig(first)!;
  const b = loadConfig(second)!;
  expect(sessionName(a, first)).toBe(sessionName(b, second));
  expect(memoryKey(a, first)).not.toBe(memoryKey(b, second));
  expect(memoryKey(a, first)).toBe(memoryKey(a, join(first, "src")));
});

test("malformed local fields cannot override typed global defaults", () => {
  writeConfig({ apiKey: "key", enabled: false, saveMessages: false, sessionStrategy: "per-repo", peerName: "global" });
  const repo = join(dir, "service");
  writeLocalConfig(repo, {
    hosts: { codex: { enabled: "yes", saveMessages: 1, sessionStrategy: "invalid", peerName: "   " } },
  });
  expect(loadConfig(repo)).toMatchObject({
    enabled: false, saveMessages: false, sessionStrategy: "per-repo", peerName: "global",
  });
  expect(resolveProject(repo).overrides).toEqual([]);
});

test("inherited per-repo strategy splits worktrees and shares the common repository scope", () => {
  const repo = join(dir, "app");
  const tree = join(repo, "feature");
  const git = join(repo, ".git", "worktrees", "feature");
  mkdirSync(git, { recursive: true });
  mkdirSync(tree);
  writeFileSync(join(tree, ".git"), "gitdir: ../.git/worktrees/feature");
  writeFileSync(join(git, "commondir"), "../..");
  writeConfig({ apiKey: "key", hosts: { codex: { sessionStrategy: "per-repo" } } });
  writeLocalConfig(repo, { workspace: "project" });
  const config = loadConfig(tree)!;
  expect(sessionName(config, tree)).toBe("feature");
  expect(sessionScopes(config, tree)).toContain("app");
});
