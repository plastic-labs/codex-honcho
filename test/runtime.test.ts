import { test, expect, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const entry = resolve("bin/codex-honcho.ts");
let dir: string, repo: string, global: string, baseUrl: string;
let server: ReturnType<typeof Bun.serve>;
let requests: { path: string; key: string | null; body: any }[];
let rejectWorkspace: string;

function jsonFile(path: string, data: object) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
}

function local(data: object, cwd = repo) {
  jsonFile(join(cwd, ".honcho/config.json"), data);
}

function env() {
  return {
    HOME: dir,
    PATH: process.env.PATH!,
    HONCHO_CONFIG_DIR: global,
    CODEX_HOME: join(dir, "codex"),
    CODEX_THREAD_ID: "active",
  };
}

async function cli(args: string[], input: object = {}, code = 0) {
  const proc = Bun.spawn([process.execPath, entry, ...args], {
    cwd: repo,
    env: env(),
    stdin: new Blob([JSON.stringify(input)]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [output, err, exit] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect(exit, err + output).toBe(code);
  return output;
}

function rollout(cwd: string, id: string, messages: string[], archived = false) {
  const root = join(env().CODEX_HOME, archived ? "archived_sessions" : "sessions/2026/12/01");
  mkdirSync(root, { recursive: true });
  const path = join(root, id + ".jsonl");
  const lines = [
    { type: "session_meta", payload: { id, cwd } },
    ...messages.map((content) => ({
      type: "response_item",
      timestamp: "2026-12-01T01:23:45.000Z",
      payload: { type: "message", role: "user", content },
    })),
  ];
  writeFileSync(path, lines.map((line) => JSON.stringify(line)).join("\n"));
  return path;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "honcho-runtime-"));
  global = join(dir, "global");
  repo = join(dir, "repo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  requests = [];
  rejectWorkspace = "";
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const body = req.method === "POST" ? ((await req.json()) as any) : {};
      requests.push({ path, key: req.headers.get("authorization"), body });
      if (path.endsWith("/sessions/list")) {
        const id = body.filters.id;
        return Response.json({ items: [{ id, scopes: ["repo"] }], page: 1, size: 1, total: 1, pages: 1 });
      }
      if (path.endsWith("/messages")) {
        if (rejectWorkspace && path.includes("/" + rejectWorkspace + "/")) return Response.json({}, { status: 403 });
        return Response.json(body.messages);
      }
      if (path.endsWith("/context"))
        return Response.json({ peer_card: ["Sample profile"], representation: "Prior work" });
      return Response.json({ id: body.id });
    },
  });
  baseUrl = server.url.origin;
  jsonFile(join(global, "config.json"), {
    apiKey: "fixture-global",
    peerName: "tester",
    baseUrl,
    workspace: "shared",
    sessionStrategy: "per-repo",
  });
});

afterEach(() => {
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

test("stdio detects missing credentials and applies file changes to each request", async () => {
  jsonFile(join(global, "config.json"), { apiKey: "fixture-global", peerName: "tester" });
  local({ baseUrl, workspace: "one" });
  const client = new Client({ name: "mock-codex", version: "1" });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [entry, "mcp"], env: env(), cwd: repo }),
  );
  try {
    const call = (name: string, args = {}) => client.callTool({ name, arguments: args });
    const missing = await call("get_config");
    expect(JSON.stringify(missing)).toContain(".honcho/config.json");
    expect((await call("get_peer_context", { peer_id: "tester" })).isError).toBe(true);
    expect(requests).toHaveLength(0);
    expect(client.getServerCapabilities()?.resources).toBeUndefined();
    expect((await client.listTools()).tools.every((tool) => !tool._meta?.ui)).toBe(true);
    for (const workspace of ["one", "two"]) {
      local({
        baseUrl,
        workspace,
        apiKey: "fixture-" + workspace,
        sessionName: "Pinned",
        dashboardUrl: "https://view.example/{workspace}/{session}",
      });
      const result = await call("get_config");
      expect(result.structuredContent).toMatchObject({
        current: { sessionUrl: "https://view.example/" + workspace + "/pinned" },
      });
      expect(JSON.stringify(result)).not.toContain("fixture-");
      const card = await call("get_peer_context", { peer_id: "tester" });
      expect(JSON.stringify(card.content)).toContain("Sample profile");
      expect(requests.at(-1)?.key).toBe("Bearer fixture-" + workspace);
      expect(requests.at(-1)?.path).toContain("/" + workspace + "/");
    }
    local({ enabled: false });
    const n = requests.length;
    expect((await call("search", { query: "example" })).isError).toBe(true);
    expect(requests.length).toBe(n);
  } finally {
    await client.close();
  }
});

test("hooks add only missing scopes, switch shared sessions before sending and never replay old turns", async () => {
  const input = { cwd: repo, session_id: "live", transcript_path: rollout(repo, "live", ["first"]) };
  local({ workspace: "first", dashboardUrl: "https://wrong.example" });
  const output = await cli(["recall"], input);
  expect(output).toContain("Sample profile");
  expect(output).not.toContain("https://");
  await cli(["writeback"], input);
  local({ workspace: "second", sessionName: "Renamed" });
  rollout(repo, "live", ["first", "second"]);
  await cli(["writeback"], input);
  await cli(["writeback"], input);
  const joins = requests.filter((r) => r.path.endsWith("/sessions") && r.body.scopes);
  expect(joins.map((r) => r.body.id)).toEqual(["repo", "renamed"]);
  expect(joins[0].body.scopes).not.toContain("repo");
  expect(joins[0].body.peers).toEqual({ tester: {}, codex: {} });
  const writes = requests.filter((r) => r.path.endsWith("/messages"));
  expect(writes.map((r) => r.body.messages.map((m: any) => m.content))).toEqual([["first"], ["second"]]);
  expect(writes[1].path).toBe("/v3/workspaces/second/sessions/renamed/messages");
  expect(requests.indexOf(joins[1])).toBeLessThan(requests.indexOf(writes[1]));
  expect(await cli(["import", "--yes"])).toContain("0 transcripts processed");
});

test("import previews, routes archives and nested repos, respects opt-outs, and resumes each failed destination", async () => {
  const child = join(repo, "src");
  mkdirSync(child);
  local({ workspace: "private", apiKey: "fixture-private" });
  rollout(child, "a", ["hello"]);
  const other = join(dir, "other");
  local({ sessionName: "archive" }, other);
  rollout(other, "b", ["world"], true);
  for (const [name, settings] of [
    ["off", { enabled: false }],
    ["read", { saveMessages: false }],
  ] as const) {
    const cwd = join(dir, name);
    local(settings, cwd);
    rollout(cwd, name, ["excluded"]);
  }
  rollout(child, "active", ["active thread"]);
  const plan = await cli(["import"]);
  expect(plan).toContain("private / repo");
  expect(plan).toContain("shared / archive");
  expect(plan).toContain("2 transcripts planned, 3 skipped");
  expect(plan).not.toContain("fixture-");
  expect(requests.length).toBe(0);
  expect(existsSync(join(global, "codex"))).toBe(false);
  rejectWorkspace = "private";
  expect(await cli(["import", "--yes"], {}, 1)).toContain("1 failed");
  rejectWorkspace = "";
  expect(await cli(["import", "--yes"])).toContain("1 transcripts processed");
  expect(await cli(["import", "--yes"])).toContain("0 transcripts processed");
  const sent = requests.filter((r) => r.path.endsWith("/messages"));
  expect(sent.filter((r) => r.key === "Bearer fixture-private")).toHaveLength(2);
  expect(sent.filter((r) => r.key === "Bearer fixture-global")).toHaveLength(1);
  expect(sent[0].body.messages[0].created_at).toBe("2026-12-01T01:23:45.000Z");
  expect(await cli(["import", "--yes", "--dry-run", "--workspace", "override"])).toContain("override / repo");
  expect(await cli(["import", "--days", "0"], {}, 1)).toBe("");
});

test("install registers a local server even without a credential and never rewrites the shared config", async () => {
  local({ baseUrl, apiKey: "fixture-local" });
  const path = join(global, "config.json");
  jsonFile(path, { hosts: { other: { peerName: "other" } } });
  const before = readFileSync(path, "utf8");
  expect(await cli(["install"])).toContain(".honcho/config.json");
  const toml = readFileSync(join(env().CODEX_HOME, "config.toml"), "utf8");
  expect(toml).toContain("mcp_servers.honcho");
  expect(toml).not.toContain("fixture-");
  expect(readFileSync(path, "utf8")).toBe(before);
});

test("upgrades respect the legacy cursor including AGENTS.md entries and omit new instructions", async () => {
  // Codex's AGENTS.md block: older builds saved it as a user turn, so the legacy cursor of 2 covers it and "previous".
  const block = (where: string) => `# AGENTS.md instructions for ${where}\n\n<INSTRUCTIONS>\nrules\n</INSTRUCTIONS>`;
  const messages = [block("example"), "previous", "new", block("other")];
  jsonFile(join(global, "codex/cursors/legacy.json"), { count: 2 });
  const input = { cwd: repo, session_id: "legacy", transcript_path: rollout(repo, "legacy", messages) };
  await cli(["writeback"], input);
  await cli(["writeback"], input);
  const sent = requests.filter((r) => r.path.endsWith("/messages"));
  expect(sent).toHaveLength(1);
  expect(sent[0].body.messages.map((m: any) => m.content)).toEqual(["new"]);
});

test("global capture opt-out applies before the first key is saved", async () => {
  const input = { cwd: repo, session_id: "first", transcript_path: rollout(repo, "first", ["private"]) };
  jsonFile(join(global, "config.json"), { baseUrl, saveMessages: false });
  await cli(["writeback"], input);
  jsonFile(join(global, "config.json"), { baseUrl, apiKey: "fixture-global", peerName: "tester" });
  rollout(repo, "first", ["private", "shared"]);
  await cli(["writeback"], input);
  const sent = requests.filter((r) => r.path.endsWith("/messages"));
  expect(sent).toHaveLength(1);
  expect(sent[0].body.messages.map((m: any) => m.content)).toEqual(["shared"]);
});

test("disabled turns stay private after saving resumes", async () => {
  const input = { cwd: repo, session_id: "toggle", transcript_path: rollout(repo, "toggle", ["private"]) };
  local({ saveMessages: false });
  await cli(["writeback"], input);
  expect(requests.length).toBe(0);
  expect(existsSync(join(global, "codex/queue"))).toBe(false);
  local({ saveMessages: true });
  rollout(repo, "toggle", ["private", "shared"]);
  await Promise.all([cli(["writeback"], input), cli(["writeback"], input)]);
  const sent = requests.filter((r) => r.path.endsWith("/messages"));
  expect(sent).toHaveLength(1);
  expect(sent[0].body.messages.map((m: any) => m.content)).toEqual(["shared"]);
});
