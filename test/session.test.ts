import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { headFile, otherWorktrees } from "../src/git.ts";
import { Session, todoCount } from "../src/session.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trimEnd();
}

async function repo(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "coding-copilot-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const mine = join(dir, "mine");
  const ai = join(dir, "ai");
  git(dir, "init", "-q", "-b", "main", mine);
  await writeFile(join(mine, "file"), "base\n");
  await writeFile(join(mine, "empty"), "");
  git(mine, "add", ".");
  git(mine, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "base", "--no-gpg-sign");
  git(mine, "worktree", "add", "-q", "-b", "ai", ai);
  const worktrees = await otherWorktrees(mine);
  assert.deepEqual(worktrees, [{ path: ai, branch: "ai" }]);
  const session = new Session(mine, worktrees[0]!);
  return { mine, ai, session };
}

const diskOnly = () => undefined;

test("empty file additions and deletions require the corresponding disk change", async (t) => {
  const { mine, ai, session } = await repo(t);
  await writeFile(join(ai, "new"), "");
  await unlink(join(ai, "empty"));
  await session.refresh(diskOnly);
  assert.equal(todoCount(session.files.get("new")!), 1);
  assert.equal(todoCount(session.files.get("empty")!), 1);
  await writeFile(join(mine, "new"), "");
  await unlink(join(mine, "empty"));
  await session.refresh(diskOnly);
  assert.equal(todoCount(session.files.get("new")!), 0);
  assert.equal(todoCount(session.files.get("empty")!), 0);
});

test("a directory replacing a file does not prevent loading other changes", async (t) => {
  const { ai, session } = await repo(t);
  await unlink(join(ai, "file"));
  await mkdir(join(ai, "file"));
  await writeFile(join(ai, "file", "child"), "new");
  await writeFile(join(ai, "another"), "new");
  assert.equal(await session.refresh(diskOnly), "updated");
  assert.equal(session.files.get("file")?.aiExists, false);
  assert.equal(session.files.get("file/child")?.mineExists, false);
  assert.equal(session.files.get("another")?.aiExists, true);
});

test("a failed git show is retried on the next refresh", async (t) => {
  const { mine, ai, session } = await repo(t);
  await writeFile(join(ai, "file"), "changed");
  git(ai, "add", "file");
  const blob = git(mine, "rev-parse", "HEAD:file");
  const object = join(mine, ".git", "objects", blob.slice(0, 2), blob.slice(2));
  await rename(object, object + ".offline");
  await assert.rejects(session.refresh(diskOnly), /git show/);
  await rename(object + ".offline", object);
  assert.equal(await session.refresh(diskOnly), "updated");
  assert.equal(session.files.get("file")?.baseText, "base\n");
});

test("switching branches or detaching HEAD never publishes another branch's files", async (t) => {
  const { ai, session } = await repo(t);
  assert.equal(await headFile(ai), git(ai, "rev-parse", "--absolute-git-dir") + "/HEAD");
  git(ai, "switch", "-qc", "unrelated");
  await writeFile(join(ai, "unrelated"), "new");
  assert.equal(await session.refresh(diskOnly), "switched");
  assert.equal(session.files.size, 0);
  git(ai, "switch", "-q", "--detach");
  assert.equal(await session.refresh(diskOnly), "switched");
});

test("refresh uses live documents and retains only unchanged diff snapshots", async (t) => {
  const { mine, ai, session } = await repo(t);
  await writeFile(join(ai, "file"), "ai text");
  await writeFile(join(ai, "added"), "ai text");
  const documents = new Map([[join(mine, "file"), "unsaved"], [join(mine, "added"), "ai text"]]);
  const openText = (path: string) => documents.get(path);
  const first = session.refresh(openText);
  const second = session.refresh(openText);
  assert.deepEqual(await Promise.all([first, second]), ["superseded", "updated"]);
  const file = session.files.get("file")!;
  const blocks = file.blocks;
  assert.deepEqual(file.mine, ["unsaved"]);
  const added = session.fileAt({ scheme: "untitled", fsPath: join(mine, "added") })!;
  assert.equal(added.blocks[0]?.kind, "same");
  assert.equal(todoCount(added), 1);
  await session.refresh(openText);
  assert.equal(session.files.get("file")!.blocks, blocks);
  documents.clear();
  await session.refresh(openText);
  assert.notEqual(session.files.get("file")!.blocks, blocks);
  assert.deepEqual(session.files.get("file")!.mine, ["base", ""]);
});
