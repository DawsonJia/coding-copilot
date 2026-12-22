import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { listBranches } from "../src/git.ts";
import { Session } from "../src/session.ts";

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trimEnd();
}

export function commit(cwd: string): void {
  git(cwd, "add", "-A");
  git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "test", "--no-gpg-sign");
}

export async function repo(t: TestContext, refFormat: "files" | "reftable" = "files") {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "coding-copilot-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const mine = join(dir, "mine");
  const theirs = join(dir, "theirs");
  git(dir, "init", "-q", "-b", "main", `--ref-format=${refFormat}`, mine);
  await writeFile(join(mine, "file"), "base\n");
  await writeFile(join(mine, "empty"), "");
  commit(mine);
  git(mine, "worktree", "add", "-q", "-b", "theirs", theirs);
  const head = git(mine, "rev-parse", "HEAD");
  const branches = await listBranches(mine);
  assert.deepEqual(branches, [
    { name: "main", commit: head, current: true, worktree: undefined },
    { name: "theirs", commit: head, current: false, worktree: theirs },
  ]);
  const session = new Session(mine, "theirs");
  return { mine, theirs, session };
}
