import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

// A .git file counts too, for linked worktrees and submodules. A project
// overlay bounds discovery, even if the project is nested inside another repo.
export function findNearestGitRoot(cwd: string, projectRoot?: string): string | null {
  let dir = resolve(cwd);
  const root = projectRoot ? resolve(projectRoot) : parse(dir).root;
  const rel = relative(root, dir);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) return null;
  for (;;) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dir === root || dir === dirname(dir)) return null;
    dir = dirname(dir);
  }
}

function gitDir(root: string): string | undefined {
  const path = join(root, ".git");
  try {
    if (statSync(path).isDirectory()) return path;
    const match = readFileSync(path, "utf8").match(/^gitdir:\s*(.+)/);
    if (match) return resolve(root, match[1].trim());
  } catch {
    /* absent or unreadable */
  }
  return undefined;
}

// Current branch or a short SHA when HEAD is detached. No subprocess.
export function currentBranch(cwd: string, projectRoot?: string): string | undefined {
  const root = findNearestGitRoot(cwd, projectRoot);
  const dir = root && gitDir(root);
  if (!dir) return undefined;
  try {
    const head = readFileSync(join(dir, "HEAD"), "utf8").trim();
    const ref = head.match(/^ref:\s*refs\/heads\/(.+)$/);
    if (ref) return ref[1];
    if (/^[0-9a-f]{40}$/i.test(head)) return head.slice(0, 7);
  } catch {
    /* absent or unreadable */
  }
  return undefined;
}

// Linked worktrees have their own session name but share a repository scope.
export function repositoryName(cwd: string, projectRoot?: string): string {
  const root = findNearestGitRoot(cwd, projectRoot);
  if (!root) return basename(resolve(cwd));
  const dir = gitDir(root);
  if (dir) {
    try {
      const common = resolve(dir, readFileSync(join(dir, "commondir"), "utf8").trim());
      return basename(common) === ".git" ? basename(dirname(common)) : basename(common).replace(/\.git$/, "");
    } catch {
      /* ordinary checkout or submodule */
    }
  }
  return basename(root);
}
