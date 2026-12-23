import {
  configPath,
  honchoSessionUrl,
  memoryKey,
  resolveProject,
  saveConfig,
  sessionName,
  type Project,
} from "./config.ts";
import { sessionScopes } from "./session.ts";
import { apiOrigin, ENV_FIELDS, STRATEGIES } from "./settings.ts";
import { pauseReason } from "./credits.ts";
import { pendingCount } from "./queue.ts";

export function status(cwd: string, id = process.env.CODEX_THREAD_ID, project = resolveProject(cwd)) {
  const { config, local, overrides, notice, warnings } = project;
  const paths = { configPath: configPath(), localConfig: local?.path ?? null, overrides, warnings: warnings ?? [] };
  if (!config) return { ...paths, current: null, notice };
  const unknown =
    config.sessionStrategy === "chat-instance" && !id && !config.sessionName && (local || !config.sessions?.[cwd]);
  const session = unknown ? null : sessionName(config, cwd, id);
  // Explicit whitelist, shared by the CLI and MCP. No key, raw
  // configuration, OAuth token, or unvalidated dashboard template is returned.
  return {
    ...paths,
    notice: config.enabled ? undefined : "Honcho is disabled for this project.",
    current: {
      workspace: config.workspace,
      peerName: config.peerName,
      aiPeer: config.aiPeer,
      baseUrl: config.baseUrl,
      auth: config.auth,
      enabled: config.enabled,
      saveMessages: config.saveMessages,
      sessionStrategy: config.sessionStrategy,
      session,
      sessionUrl: honchoSessionUrl(config, session),
      scopes: sessionScopes(config, cwd),
      pending: id ? pendingCount(memoryKey(config, cwd, id)) : null,
      paused: (id && pauseReason(memoryKey(config, cwd, id))) || null,
    },
  };
}

export const FIELDS = [...Object.keys(ENV_FIELDS), "sessionStrategy"];

export async function setSetting(cwd: string, field: unknown, input: unknown, confirm: boolean) {
  if (typeof field !== "string" || !FIELDS.includes(field) || typeof input !== "string" || !input.trim()) {
    throw new Error(`Choose a field from ${FIELDS.join(", ")} and supply a value.`);
  }
  const state = resolveProject(cwd);
  if (state.overrides.includes(field))
    throw new Error(`${field} is set in ${state.local?.path}. That file is read-only to this plugin.`);
  if (!state.config && state.local) throw new Error(state.notice);
  const shadow = ENV_FIELDS[field as keyof typeof ENV_FIELDS];
  if (shadow && process.env[shadow]) throw new Error(`Unset ${shadow} before changing ${field}.`);
  const value = input.trim();
  if (field === "baseUrl" && process.env.HONCHO_API_KEY) {
    throw new Error("Unset HONCHO_API_KEY before switching servers.");
  }
  if ((field === "workspace" || field === "baseUrl") && !confirm) {
    return { success: false, requiresConfirm: true, field, message: "Confirm the new global Codex destination first." };
  }
  if (field === "baseUrl") {
    await saveConfig({ baseUrl: apiOrigin(value) });
  } else if (field === "sessionStrategy") {
    const strategy = STRATEGIES.find((s) => s === value);
    if (!strategy) throw new Error(`Choose ${STRATEGIES.join(", ")}.`);
    await saveConfig({ sessionStrategy: strategy });
  } else {
    if (!/^[\w-]{1,512}$/.test(value)) throw new Error("Use 1–512 letters, numbers, underscores or hyphens.");
    await saveConfig({ [field]: value });
  }
  return { success: true, ...status(cwd) };
}

export async function setup(project: Project, key: string) {
  if (project.invalid) throw new Error(project.notice);
  if (project.local && (project.overrides.includes("apiKey") || project.overrides.includes("baseUrl"))) {
    throw new Error(`Edit the project credential in ${project.local.path}. Setup only writes global Codex settings.`);
  }
  if (process.env.HONCHO_BASE_URL || process.env.HONCHO_API_KEY) {
    throw new Error("Unset HONCHO_BASE_URL and HONCHO_API_KEY before saving a global key.");
  }
  if (!key || /\s/.test(key)) throw new Error("Pipe one API key to codex-honcho setup on standard input.");
  await saveConfig({ apiKey: key });
}
