import assert from "node:assert/strict";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { headFile } from "../src/git.ts";
import { todoCount } from "../src/session.ts";
import { git, repo } from "./repo.ts";

const diskOnly = () => undefined;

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

test("switching branches or detaching HEAD never publishes another branch's files", async (t) => {
  const { theirs, session } = await repo(t);
  assert.equal(await headFile(theirs), git(theirs, "rev-parse", "--absolute-git-dir") + "/HEAD");
  git(theirs, "switch", "-qc", "unrelated");
  await writeFile(join(theirs, "unrelated"), "new");
  assert.equal(await session.refresh(diskOnly), "switched");
  assert.equal(session.files.size, 0);
  git(theirs, "switch", "-q", "--detach");
  assert.equal(await session.refresh(diskOnly), "switched");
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
