import { dirname, join } from "node:path";
import { configPath } from "./config.ts";

export function stateDir(name: string): string {
  return join(dirname(configPath()), "codex", name);
}
