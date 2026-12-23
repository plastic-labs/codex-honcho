import { existsSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import { codexHome } from "./connectors/codex.ts";
import { codexVersion, loadConfig, memoryKey, sessionName } from "./config.ts";
import { outOfCredits } from "./credits.ts";
import { legacyKey } from "./session.ts";
import { hasCursor, readCursor, selectNewTurns, withTranscriptLock } from "./cursor.ts";
import { captureTurns } from "./hooks/writeback.ts";
import { drain } from "./hooks/flush.ts";
import { pendingCount } from "./queue.ts";
import { parseRollout } from "./transcript/codex.ts";

function* files(dir: string, cutoff: number): Generator<string> {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* files(path, cutoff);
    if (entry.isFile() && path.endsWith(".jsonl") && statSync(path).mtimeMs >= cutoff) yield path;
  }
}

// A rollout's own session_meta chooses the destination. Reuse the live outbox
// and its sent marker as a per-destination, resumable import ledger.
export async function importRollouts(args: string[], log = console.log) {
  const { values } = parseArgs({
    args,
    options: {
      days: { type: "string", default: "30" },
      workspace: { type: "string" },
      yes: { type: "boolean" },
      "dry-run": { type: "boolean" },
    },
  });
  const days = Number(values.days);
  if (!Number.isSafeInteger(days) || days <= 0) throw new Error("--days requires a positive integer");
  if (values.workspace !== undefined && !/^[\w-]{1,512}$/.test(values.workspace)) throw new Error("Invalid workspace");
  const upload = values.yes && !values["dry-run"];
  const cutoff = Date.now() - days * 86400000;
  const counts = { transcripts: 0, skipped: 0, failed: 0 };
  log(upload ? "Uploading Codex history" : "Preview only. Use --yes to upload.");
  const paths = ["sessions", "archived_sessions"].flatMap((dir) => [...files(join(codexHome(), dir), cutoff)]);
  const seen = new Set<string>();
  for (const path of paths.sort()) {
    try {
      const { cwd, id, turns } = parseRollout(path);
      if (!cwd || !isAbsolute(cwd) || !existsSync(cwd) || !id || !/^[\w-]+$/.test(id) || !turns.length) {
        counts.skipped++;
        continue;
      }
      const config = loadConfig(cwd);
      if (
        !config?.enabled ||
        !config.saveMessages ||
        id === process.env.CODEX_THREAD_ID ||
        [id, "live-" + id, legacyKey(config, id)].some(hasCursor)
      ) {
        counts.skipped++;
        continue;
      }
      if (values.workspace) config.workspace = values.workspace;
      const key = memoryKey(config, cwd, id);
      const count = selectNewTurns(turns, readCursor(key)).fresh.length + pendingCount(key);
      if (seen.has(key) || !count) {
        counts.skipped++;
        continue;
      }
      seen.add(key);
      log(
        `${count} messages → ${config.baseUrl} / ${config.workspace} / ${sessionName(config, cwd, id)} (${config.peerName}, ${config.aiPeer})`,
      );
      if (upload) {
        const captured = await withTranscriptLock(id, () => {
          if (hasCursor("live-" + id)) return false;
          captureTurns(key, turns, key, path);
          return true;
        });
        if (!captured) {
          counts.skipped++;
          continue;
        }
        if (!(await drain(config, cwd, id, { hostVersion: codexVersion(path) }))) throw new Error("Queue busy");
      }
      counts.transcripts++;
    } catch (e) {
      counts.failed++;
      const reason = outOfCredits(e);
      log(`Could not import ${path}. ${reason ? `${reason} ` : ""}Retry with the same options to resume.`);
    }
  }
  log(
    `${counts.transcripts} transcripts ${upload ? "processed" : "planned"}, ${counts.skipped} skipped, ${counts.failed} failed.`,
  );
  return counts;
}
