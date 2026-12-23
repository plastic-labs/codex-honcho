import { codexVersion, resolveProject, sessionName, memoryKey, honchoSessionUrl, SignInExpired } from "../config.ts";
import { expiredSignInNotice } from "../auth.ts";
import { getSession, clientFor, renderContext } from "../memory.ts";
import type { HookResult } from "./output.ts";
import { withTranscriptLock } from "../cursor.ts";
import { markLive } from "./writeback.ts";
import { readContext, writeContext, isStale, markInjected } from "../cache.ts";

interface RecallInput {
  cwd?: string;
  session_id?: string;
  transcript_path?: string;
  model?: string;
}

const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_CONCLUSIONS = 8;

// Injected once at session start so the model actively queries memory through
// the Honcho MCP tools rather than leaning on heavy per-turn injection.
const TOOL_HINT =
  "Honcho memory tools are available via MCP — call honcho search / get_peer_context to recall facts " +
  "across sessions, and honcho chat for questions about the user's history. Prefer querying over guessing.";

// SessionStart: materialize the session and surface a lean snapshot of what we
// know, plus a nudge to use the MCP tools for anything deeper.
export async function recall(input: RecallInput): Promise<HookResult> {
  try {
    return await recallContext(input);
  } catch (e) {
    if (!(e instanceof SignInExpired)) throw e;
    const notice = expiredSignInNotice(e.credential);
    return notice ? { systemMessage: notice } : "";
  }
}

async function recallContext(input: RecallInput): Promise<HookResult> {
  const cwd = input.cwd || process.cwd();
  const { config, notice, disabled, warnings } = resolveProject(cwd);
  // No credential: tell the user, not the model. A disabled project stays quiet.
  if (!config) return notice && !disabled ? { systemMessage: notice } : "";
  if (!config.enabled) return "";

  const name = sessionName(config, cwd, input.session_id);
  const key = memoryKey(config, cwd, input.session_id);

  const id = input.session_id;
  if (id && config.saveMessages) await withTranscriptLock(id, () => markLive(config, id, key, input.transcript_path));
  const client = { model: input.model, hostVersion: codexVersion(input.transcript_path) };
  const userPeer = config.saveMessages
    ? (await getSession(config, name, cwd, key, client)).userPeer
    : await (await clientFor(config, 8000, client)).peer(config.peerName);

  let ctx = !isStale(key, CACHE_TTL_MS) ? readContext(key) : null;
  if (!ctx) {
    const fetched = await userPeer.context({ maxConclusions: MAX_CONCLUSIONS, includeMostFrequent: true });
    writeContext(key, fetched.representation, fetched.peerCard);
    ctx = { representation: fetched.representation, peerCard: fetched.peerCard, at: Date.now() };
  }

  const block = renderContext(ctx, config.peerName, 5);
  if (block) markInjected(key, block);

  const url = honchoSessionUrl(config, name);
  return [...(warnings ?? []), block, TOOL_HINT, url && `View this session in Honcho: ${url}`].filter(Boolean).join("\n");
}
