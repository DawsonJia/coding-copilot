import { execFile } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec("git", args, { cwd, maxBuffer: 256 * 1024 * 1024 });
  return stdout;
}

export interface Worktree {
  path: string;
  branch: string;
}

/** `cdup` instead of `toplevel`: keeps the path spelling VS Code uses, even through symlinks. */
export async function pathToRoot(folder: string): Promise<string> {
  return (await git(folder, "rev-parse", "--show-cdup")).trim();
}

/** Worktrees other than the one `root` is in, limited to those with a branch checked out. */
export async function otherWorktrees(root: string): Promise<Worktree[]> {
  const self = (await git(root, "rev-parse", "--show-toplevel")).trim();
  const output = await git(root, "worktree", "list", "--porcelain", "-z");
  return output.split("\0\0").flatMap((entry) => {
    const fields = entry.split("\0");
    const path = fields.find((f) => f.startsWith("worktree "))?.slice("worktree ".length);
    const branch = fields.find((f) => f.startsWith("branch "))?.slice("branch refs/heads/".length);
    const prunable = fields.some((f) => f.startsWith("prunable"));
    return path && branch && !prunable && path !== self ? [{ path, branch }] : [];
  });
}

export async function headFile(worktree: string): Promise<string> {
  return (await git(worktree, "rev-parse", "--path-format=absolute", "--git-path", "HEAD")).trimEnd();
}

export async function onSelectedBranch(worktree: Worktree): Promise<boolean> {
  const branch = await git(worktree.path, "branch", "--show-current");
  return branch.trimEnd() === worktree.branch;
}

export async function mergeBase(root: string, worktree: string): Promise<string> {
  const mine = (await git(root, "rev-parse", "HEAD")).trim();
  return (await git(worktree, "merge-base", "HEAD", mine)).trim();
}

export interface Change {
  path: string;
  inBase: boolean;
}

/** Everything that differs from `base` in the worktree, committed or not. */
export async function changesSince(worktree: string, base: string): Promise<Change[]> {
  const [tracked, untracked] = await Promise.all([
    git(worktree, "diff", "--name-status", "--no-renames", "--ignore-submodules=all", "-z", base),
    git(worktree, "ls-files", "--others", "--exclude-standard", "-z"),
  ]);
  const changes = new Map<string, Change>();
  for (const path of untracked.split("\0").filter(Boolean)) changes.set(path, { path, inBase: false });
  const fields = tracked.split("\0");
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const path = fields[i + 1]!;
    changes.set(path, { path, inBase: fields[i] !== "A" });
  }
  return [...changes.values()].sort((a, b) => a.path.localeCompare(b.path));
}

export async function readAtCommit(root: string, commit: string, path: string): Promise<string> {
  return git(root, "show", `${commit}:${path}`);
}

export type FileContent = { kind: "missing" } | { kind: "unsupported" } | { kind: "text"; text: string };

/** Only regular text files are supported; submodules, symlinks and binaries are not. */
export async function readContent(path: string): Promise<FileContent> {
  try {
    const stat = await lstat(path);
    // A directory replacing a tracked file means the file was removed.
    if (stat.isDirectory()) return { kind: "missing" };
    if (!stat.isFile()) return { kind: "unsupported" };
    const text = await readFile(path, "utf8");
    return text.includes("\0") ? { kind: "unsupported" } : { kind: "text", text };
  } catch (error) {
    if (error instanceof Error && "code" in error &&
        (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "EISDIR")) {
      return { kind: "missing" };
    }
    throw error;
  }
}
