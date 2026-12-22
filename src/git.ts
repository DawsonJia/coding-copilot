import { execFile } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec("git", args, { cwd, maxBuffer: 256 * 1024 * 1024 });
  return stdout;
}

/** A local branch. */
export interface Branch {
  name: string;
  commit: string;
  /** Checked out in my own directory. */
  current: boolean;
  /** Another directory where it is checked out, so its uncommitted changes can be read too. */
  worktree: string | undefined;
}

/** `cdup` instead of `toplevel`: keeps the path spelling VS Code uses, even through symlinks. */
export async function pathToRoot(folder: string): Promise<string> {
  return (await git(folder, "rev-parse", "--show-cdup")).trim();
}

/** Latest commit first. */
export async function listBranches(root: string): Promise<Branch[]> {
  const [refs, worktrees] = await Promise.all([
    git(root, "for-each-ref", "--sort=-committerdate", "--format=%(HEAD)%00%(objectname)%00%(refname)", "refs/heads"),
    git(root, "worktree", "list", "--porcelain", "-z"),
  ]);
  const paths = new Map<string, string>();
  for (const entry of worktrees.split("\0\0")) {
    const fields = entry.split("\0");
    const path = fields.find((f) => f.startsWith("worktree "))?.slice("worktree ".length);
    const ref = fields.find((f) => f.startsWith("branch "))?.slice("branch ".length);
    const prunable = fields.some((f) => f.startsWith("prunable"));
    if (path && ref && !prunable) paths.set(ref, path);
  }
  return refs.split("\n").filter(Boolean).map((line) => {
    const [head, commit, ref] = line.split("\0") as [string, string, string];
    const current = head === "*";
    return { name: ref.slice("refs/heads/".length), commit, current, worktree: current ? undefined : paths.get(ref) };
  });
}

/** Shared by all worktrees. Holds the branches and the HEAD of every worktree. */
export async function gitDir(root: string): Promise<string> {
  return (await git(root, "rev-parse", "--path-format=absolute", "--git-common-dir")).trimEnd();
}

export async function mergeBase(root: string, commit: string): Promise<string> {
  return (await git(root, "merge-base", "HEAD", commit)).trim();
}

/** Paths that differ from `base` on the branch, including uncommitted ones when it is checked out in a worktree. */
export async function changesSince(root: string, base: string, { commit, worktree }: Branch): Promise<string[]> {
  const diff = ["diff", "--name-only", "--no-renames", "--ignore-submodules=all", "-z", base];
  const lists = worktree === undefined
    ? [await git(root, ...diff, commit)]
    : await Promise.all([git(worktree, ...diff), git(worktree, "ls-files", "--others", "--exclude-standard", "-z")]);
  const paths = new Set(lists.flatMap((list) => list.split("\0").filter(Boolean)));
  return [...paths].sort((a, b) => a.localeCompare(b));
}

export type FileContent = { kind: "missing" } | { kind: "unsupported" } | { kind: "text"; text: string };

/** A byte order mark belongs to the encoding, and VS Code's documents do not contain it either. */
function textContent(text: string): FileContent {
  return text.includes("\0") ? { kind: "unsupported" } : { kind: "text", text: text.replace(/^\uFEFF/, "") };
}

/** What `readContent` would find if `commit` were checked out. */
export async function readAtCommit(root: string, commit: string, path: string): Promise<FileContent> {
  const entry = await git(root, "--literal-pathspecs", "ls-tree", "-z", commit, "--", path);
  // "<mode> <type> <object>\t<path>", where a regular file has mode 100644 or 100755.
  if (entry === "" || entry.startsWith("040000 ")) return { kind: "missing" };
  if (!entry.startsWith("100")) return { kind: "unsupported" };
  return textContent(await git(root, "show", `${commit}:${path}`));
}

/** Only regular text files are supported; submodules, symlinks and binaries are not. */
export async function readContent(path: string): Promise<FileContent> {
  try {
    const stat = await lstat(path);
    // A directory replacing a tracked file means the file was removed.
    if (stat.isDirectory()) return { kind: "missing" };
    if (!stat.isFile()) return { kind: "unsupported" };
    return textContent(await readFile(path, "utf8"));
  } catch (error) {
    if (error instanceof Error && "code" in error &&
        (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "EISDIR")) {
      return { kind: "missing" };
    }
    throw error;
  }
}
