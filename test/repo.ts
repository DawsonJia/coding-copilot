import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { otherWorktrees } from "../src/git.ts";
import { Session } from "../src/session.ts";

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trimEnd();
}

export async function repo(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "coding-copilot-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const mine = join(dir, "mine");
  const theirs = join(dir, "theirs");
  git(dir, "init", "-q", "-b", "main", mine);
  await writeFile(join(mine, "file"), "base\n");
  await writeFile(join(mine, "empty"), "");
  git(mine, "add", ".");
  git(mine, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "base", "--no-gpg-sign");
  git(mine, "worktree", "add", "-q", "-b", "theirs", theirs);
  const worktrees = await otherWorktrees(mine);
  assert.deepEqual(worktrees, [{ path: theirs, branch: "theirs" }]);
  const session = new Session(mine, worktrees[0]!);
  return { mine, theirs, session };
}
