import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { mkdir, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gitDir, listBranches } from "../src/git.ts";
import { Session, todoCount } from "../src/session.ts";
import { commit, git, repo } from "./repo.ts";

const diskOnly = () => undefined;

// Observe the real Git reads without a timing assumption or a hook in production code.
function onGit(t: TestContext, observe: (args: string[]) => void) {
  const spawned = channel("tracing:child_process.spawn:end");
  const listener = (event: unknown) => {
    const { process } = event as { process: ChildProcess };
    if (process.spawnfile === "git") observe(process.spawnargs.slice(1));
  };
  spawned.subscribe(listener);
  t.after(() => { spawned.unsubscribe(listener); });
}

test("empty file additions and deletions require the corresponding disk change", async (t) => {
  const { mine, theirs, session } = await repo(t);
  await writeFile(join(theirs, "new"), "");
  await unlink(join(theirs, "empty"));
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
  const { theirs, session } = await repo(t);
  await unlink(join(theirs, "file"));
  await mkdir(join(theirs, "file"));
  await writeFile(join(theirs, "file", "child"), "new");
  await writeFile(join(theirs, "another"), "new");
  assert.equal(await session.refresh(diskOnly), "updated");
  assert.equal(session.files.get("file")?.theirsExists, false);
  assert.equal(session.files.get("file/child")?.mineExists, false);
  assert.equal(session.files.get("another")?.theirsExists, true);
});

test("a failed git show is retried on the next refresh", async (t) => {
  const { mine, theirs, session } = await repo(t);
  await writeFile(join(theirs, "file"), "changed");
  git(theirs, "add", "file");
  const blob = git(mine, "rev-parse", "HEAD:file");
  const object = join(mine, ".git", "objects", blob.slice(0, 2), blob.slice(2));
  await rename(object, object + ".offline");
  await assert.rejects(session.refresh(diskOnly), /git show/);
  await rename(object + ".offline", object);
  assert.equal(await session.refresh(diskOnly), "updated");
  assert.equal(session.files.get("file")?.baseText, "base\n");
});

test("commits I made after the branch forked are not shown as its changes", async (t) => {
  const { mine, theirs, session } = await repo(t);
  await writeFile(join(theirs, "file"), "theirs\n");
  commit(theirs);
  git(theirs, "switch", "-q", "--detach");
  await writeFile(join(mine, "empty"), "my later commit\n");
  await writeFile(join(mine, "mine-only"), "mine\n");
  commit(mine);
  await writeFile(join(mine, "file"), "my uncommitted draft\n");
  const result = await session.refresh(diskOnly);
  assert.ok(typeof result === "object");
  const committed = new Session(mine, result.movedTo);
  assert.equal(await committed.refresh(diskOnly), "updated");
  assert.deepEqual([...committed.files.keys()], ["file"]);
  assert.deepEqual(committed.files.get("file")?.mine, ["my uncommitted draft", ""]);
});

test("a branch that is not checked out is read from its latest commit", async (t) => {
  const { mine } = await repo(t);
  git(mine, "switch", "-qc", "ai/work");
  await writeFile(join(mine, "file"), "changed\n");
  await unlink(join(mine, "empty"));
  await writeFile(join(mine, "[id].ts"), "literal");
  await writeFile(join(mine, "binary"), "\0");
  await symlink("file", join(mine, "link"));
  commit(mine);
  git(mine, "switch", "-q", "main");
  await writeFile(join(mine, "my-own-draft"), "not theirs");

  const branch = (await listBranches(mine)).find(({ name }) => name === "ai/work")!;
  assert.equal(branch.worktree, undefined);
  const session = new Session(mine, branch);
  assert.equal(await session.refresh(diskOnly), "updated");
  assert.deepEqual([...session.files.keys()].sort(), ["[id].ts", "empty", "file"]);
  assert.equal(session.files.get("file")?.theirsText, "changed\n");
  assert.equal(session.files.get("file")?.baseText, "base\n");
  assert.equal(session.files.get("empty")?.theirsExists, false);
  assert.equal(session.files.get("[id].ts")?.mineExists, false);

  git(mine, "stash", "-qu");
  git(mine, "switch", "-q", "ai/work");
  assert.equal(await session.refresh(diskOnly), "updated");
  assert.equal(session.files.size, 0, "nothing to compare while I am on the branch myself");
  await writeFile(join(mine, "file"), "changed again\n");
  commit(mine);
  git(mine, "switch", "-q", "main");
  assert.equal(await session.refresh(diskOnly), "updated");
  assert.equal(session.files.get("file")?.theirsText, "changed again\n");
});

test("a branch is followed to where it is checked out, never showing another branch's files", async (t) => {
  const { mine, theirs, session } = await repo(t);
  const follow = async (from: Session) => {
    const result = await from.refresh(diskOnly);
    assert.ok(typeof result === "object", String(result));
    assert.equal(from.files.size, 0);
    const next = new Session(mine, result.movedTo);
    assert.equal(await next.refresh(diskOnly), "updated");
    return next;
  };
  assert.equal(await gitDir(theirs), join(mine, ".git"));
  git(theirs, "switch", "-qc", "unrelated");
  await writeFile(join(theirs, "unrelated"), "new");
  const committed = await follow(session);
  assert.equal(committed.worktree, undefined);
  assert.equal(committed.files.size, 0);

  git(theirs, "switch", "-q", "theirs");
  const live = await follow(committed);
  assert.equal(live.worktree, theirs);
  assert.deepEqual([...live.files.keys()], ["unrelated"]);

  await rm(theirs, { recursive: true });
  const result = await live.refresh(diskOnly);
  assert.ok(typeof result === "object" && result.movedTo.worktree === undefined);
  git(mine, "worktree", "prune");
  git(mine, "branch", "-D", "theirs");
  assert.equal(await live.refresh(diskOnly), "deleted");
});

test("a ref moved or deleted during a read never publishes the stale commit", async (t) => {
  const { mine, theirs } = await repo(t);
  await writeFile(join(theirs, "file"), "first");
  commit(theirs);
  git(theirs, "switch", "-q", "--detach");
  await writeFile(join(theirs, "file"), "second");
  commit(theirs);
  const next = git(theirs, "rev-parse", "HEAD");
  const branch = (await listBranches(mine)).find((b) => b.name === "theirs")!;
  const session = new Session(mine, branch);
  let changeRef: (() => void) | undefined = () => git(mine, "branch", "-f", "theirs", next);
  onGit(t, ([command]) => {
    if (command !== "diff") return;
    changeRef?.();
    changeRef = undefined;
  });

  const openText = t.mock.fn(diskOnly);
  assert.equal(await session.refresh(openText), "updated");
  assert.equal(openText.mock.callCount(), 1);
  assert.equal(session.files.get("file")?.theirsText, "second");

  changeRef = () => git(mine, "branch", "-D", "theirs");
  assert.equal(await session.refresh(openText), "deleted");
  assert.equal(openText.mock.callCount(), 1);
});

test("only the latest snapshot keeps its committed file contents cached", async (t) => {
  const { mine, theirs } = await repo(t);
  await writeFile(join(theirs, "file"), "first");
  commit(theirs);
  git(theirs, "switch", "-q", "--detach");
  const branch = (await listBranches(mine)).find((b) => b.name === "theirs")!;
  const session = new Session(mine, branch);
  const reads: string[] = [];
  onGit(t, ([command, object]) => {
    if (command === "show") reads.push(object!);
  });
  await session.refresh(diskOnly);
  reads.length = 0;
  await session.refresh(diskOnly);
  assert.equal(reads.length, 0);
  git(mine, "branch", "-f", "theirs", "main");
  await session.refresh(diskOnly);
  git(mine, "branch", "-f", "theirs", branch.commit);
  await session.refresh(diskOnly);
  assert.ok(reads.includes(`${branch.commit}:file`));
});

test("refresh uses live documents and retains only unchanged diff snapshots", async (t) => {
  const { mine, theirs, session } = await repo(t);
  await writeFile(join(theirs, "file"), "their text");
  await writeFile(join(theirs, "added"), "their text");
  const documents = new Map([[join(mine, "file"), "unsaved"], [join(mine, "added"), "their text"]]);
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
