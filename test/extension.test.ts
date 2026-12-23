import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { ExtensionContext } from "vscode";
import { commit, git, repo } from "./repo.ts";
import { changedOnDisk, editor, handlers, TextDocumentChangeReason, TextEditorSelectionChangeKind, Uri, window, workspace } from "./vscode.ts";

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "vscode") return { url: new URL("./vscode.ts", import.meta.url).href, shortCircuit: true };
    return next(specifier, context);
  },
});
const { activate } = await import("../src/extension.ts");
hooks.deregister();

test("editing follows the document, cancels stale comparisons and keeps unchanged verdicts", async (t) => {
  const { mine, theirs } = await repo(t);
  await writeFile(join(theirs, "file"), "target");
  await writeFile(join(theirs, "empty"), "other");
  const a = editor(join(mine, "file"), "base\n");
  const b = editor(join(mine, "empty"), "");
  const focus = async (ed: typeof a) => {
    window.activeTextEditor = ed;
    window.visibleTextEditors = [ed, editor(join(theirs, ed === a ? "file" : "empty"), "")];
    await handlers.activate(ed);
  };
  const edit = (text: string) => {
    a.document.text = text;
    handlers.change({ document: a.document, contentChanges: [{}] });
  };
  workspace.workspaceFolders = [{ uri: Uri.file(mine) }];
  workspace.textDocuments = [a.document, b.document];
  activate({ subscriptions: [] } as unknown as ExtensionContext);
  t.after(() => handlers.commands.get("codingCopilot.stop")!());
  await handlers.commands.get("codingCopilot.pickBranch")!();
  await focus(a);

  const requests: string[] = [];
  const slow = Promise.withResolvers<Response>();
  const answer = () => Response.json({
    stop_reason: "end_turn",
    content: [{ type: "text", text: '{"verdicts":[{"id":0,"equivalent":true,"difference":""}]}' }],
  });
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    requests.push(String(options.body));
    return requests.length === 1 ? slow.promise : answer();
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await setImmediate();
  };

  edit("target");
  await focus(b);
  await tick(150);
  const file = handlers.tree.getChildren().find((f) => f.path === "file")!;
  assert.equal(file.blocks[0]?.kind, "same");
  await focus(a);

  edit("old");
  await tick(150);
  for (let i = 0; i < 16; i++) {
    edit("typing " + i);
    await tick(100);
  }
  assert.deepEqual(requests, []);
  await tick(50);
  await tick(1349);
  assert.equal(requests.length, 0);
  await tick(1);
  assert.match(requests[0]!, /typing 15/);
  edit("latest");
  slow.resolve(answer());
  await tick(150);
  assert.deepEqual(a.hints(), ["比对中..."]);
  await tick(1350);
  assert.match(requests[1]!, /latest/);
  assert.deepEqual(a.hints(), ["✓ 逻辑一致"]);
  await handlers.commands.get("codingCopilot.refresh")!();
  await tick(2000);
  assert.equal(requests.length, 2);
  edit("new edit");
  assert.deepEqual(a.hints(), []);
});

test("deadline, manual retry, late response and malformed success all settle the editor", async (t) => {
  const { mine, theirs } = await repo(t);
  await writeFile(join(theirs, "file"), "target");
  const a = editor(join(mine, "file"), "mine");
  workspace.workspaceFolders = [{ uri: Uri.file(mine) }];
  workspace.textDocuments = [a.document];
  window.activeTextEditor = a;
  window.visibleTextEditors = [a, editor(join(theirs, "file"), "target")];
  const status = { ...window.createStatusBarItem(), text: "" };
  t.mock.method(window, "createStatusBarItem", () => status);
  const pending = Promise.withResolvers<Response>();
  const signals: AbortSignal[] = [];
  const answer = () => Response.json({
    stop_reason: "end_turn",
    content: [{ type: "text", text: '{"verdicts":[{"id":0,"equivalent":true,"difference":""}]}' }],
  });
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    signals.push(options.signal!);
    if (signals.length === 1) return pending.promise; // Deliberately ignores abort.
    if (signals.length === 2) return Response.json({});
    return answer();
  });
  activate({ subscriptions: [] } as unknown as ExtensionContext);
  t.after(() => handlers.commands.get("codingCopilot.stop")!());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await setImmediate();
  };
  await handlers.commands.get("codingCopilot.pickBranch")!();
  await tick(1500);
  await tick(59_999);
  assert.match(status.text, /sync~spin/);
  await tick(1);
  assert.equal(signals[0]?.aborted, true);
  assert.match(a.hints()[0]!, /超时/);
  assert.doesNotMatch(status.text, /sync~spin/);
  await handlers.activate(a);
  await tick(120_000);
  assert.equal(signals.length, 1);

  await handlers.commands.get("codingCopilot.refresh")!();
  await tick(1500);
  assert.match(a.hints()[0]!, /HTTP 200.*content/);
  assert.match(status.text, /compare failed/);
  pending.resolve(answer());
  await tick(1);
  assert.match(a.hints()[0]!, /HTTP 200.*content/);

  await handlers.commands.get("codingCopilot.refresh")!();
  await tick(1500);
  assert.deepEqual(a.hints(), ["✓ 逻辑一致"]);
  assert.doesNotMatch(status.text, /sync~spin|compare failed/);
  assert.equal(signals.length, 3);
  assert.deepEqual(window.visibleTextEditors[1]!.revealed, [0], "retries and results do not scroll the reference again");
});

test("a hunk the model skipped is flagged alone, and Refresh asks again", async (t) => {
  const { mine, theirs } = await repo(t);
  await writeFile(join(theirs, "file"), "a1\nbase\na2");
  const a = editor(join(mine, "file"), "m1\nbase\nm2");
  workspace.workspaceFolders = [{ uri: Uri.file(mine) }];
  workspace.textDocuments = [a.document];
  window.activeTextEditor = a;
  window.visibleTextEditors = [a, editor(join(theirs, "file"), "")];
  const replies = [[0], [0, 1]];
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    const verdicts = replies[fetch.mock.callCount()]!.map((id) => ({ id, equivalent: true, difference: "" }));
    return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ verdicts }) }] });
  });
  activate({ subscriptions: [] } as unknown as ExtensionContext);
  t.after(() => handlers.commands.get("codingCopilot.stop")!());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settle = async () => {
    t.mock.timers.tick(1500);
    await setImmediate();
  };
  await handlers.commands.get("codingCopilot.pickBranch")!();
  await settle();
  assert.deepEqual(a.hints(), ["✓ 逻辑一致", "模型漏判了这一处, 请点 Refresh 重试"]);
  await handlers.commands.get("codingCopilot.refresh")!();
  await settle();
  assert.deepEqual(a.hints(), ["✓ 逻辑一致", "✓ 逻辑一致"]);
  await handlers.commands.get("codingCopilot.refresh")!();
  await settle();
  assert.equal(fetch.mock.callCount(), 2);
});

test("their pane follows a branch from its worktree to its commits until it is deleted", async (t) => {
  const { mine, theirs } = await repo(t);
  await writeFile(join(theirs, "file"), "committed  \n");
  commit(theirs);
  await writeFile(join(theirs, "file"), "uncommitted\n");
  const a = editor(join(mine, "file"), "base\n");
  workspace.workspaceFolders = [{ uri: Uri.file(mine) }];
  workspace.textDocuments = [a.document];
  window.activeTextEditor = a;
  window.visibleTextEditors = [a];
  const shown = t.mock.method(window, "showTextDocument");
  const panes = () => shown.mock.calls.map(({ arguments: [uri] }) => String(uri));
  const messages = t.mock.method(window, "showInformationMessage");
  activate({ subscriptions: [] } as unknown as ExtensionContext);
  t.after(() => handlers.commands.get("codingCopilot.stop")!());

  await handlers.commands.get("codingCopilot.pickBranch")!();
  assert.deepEqual(panes(), [`file:${join(theirs, "file")}`]);
  assert.equal(shown.mock.calls[0]!.arguments[1].preserveFocus, true);
  window.activeTextEditor = window.visibleTextEditors[1]!;
  git(mine, "worktree", "remove", "--force", theirs);
  await handlers.commands.get("codingCopilot.refresh")!();
  assert.deepEqual(panes().slice(1), ["coding-copilot:/theirs/file"]);
  assert.equal(shown.mock.calls[1]!.arguments[1].preserveFocus, true);
  assert.equal(window.activeTextEditor.viewColumn, 2);
  assert.equal(window.activeTextEditor.document.text, "committed  \n");
  assert.equal(window.visibleTextEditors.length, 2);
  const content = (path: string) => handlers.committed.provideTextDocumentContent(Uri.from({ scheme: "coding-copilot", path }));
  assert.equal(content("/theirs/file"), "committed  \n");
  assert.equal(content("/other/file"), undefined);

  git(mine, "worktree", "add", "-q", theirs, "theirs");
  await writeFile(join(theirs, "file"), "live again\n");
  await handlers.commands.get("codingCopilot.refresh")!();
  assert.equal(window.activeTextEditor.document.uri.fsPath, join(theirs, "file"));
  assert.equal(handlers.tree.getChildren()[0]?.theirsText, "live again\n");
  assert.equal(window.visibleTextEditors.length, 2);
  git(theirs, "switch", "-q", "--discard-changes", "--detach", "main");
  await handlers.commands.get("codingCopilot.refresh")!();
  assert.equal(window.activeTextEditor.document.uri.scheme, "coding-copilot");
  assert.equal(window.activeTextEditor.document.text, "committed  \n");

  git(mine, "branch", "-D", "theirs");
  await handlers.commands.get("codingCopilot.refresh")!();
  assert.equal(messages.mock.callCount(), 1);
  assert.deepEqual(handlers.tree.getChildren(), []);
  assert.deepEqual(window.visibleTextEditors, [a]);
});

test("a replacement reference aligns to the active editor once in either checkout direction", async (t) => {
  const { mine, theirs } = await repo(t);
  await writeFile(join(theirs, "file"), "intro\nbase\nlast");
  commit(theirs);
  const a = editor(join(mine, "file"), "base\nlast");
  a.selection.active.line = 1;
  workspace.workspaceFolders = [{ uri: Uri.file(mine) }];
  workspace.textDocuments = [a.document];
  window.activeTextEditor = a;
  window.visibleTextEditors = [a];
  activate({ subscriptions: [] } as unknown as ExtensionContext);
  t.after(() => handlers.commands.get("codingCopilot.stop")!());
  await handlers.commands.get("codingCopilot.pickBranch")!();
  for (const ref of ["--detach", "theirs"]) {
    const previous = window.visibleTextEditors[1];
    git(theirs, "switch", "-q", ref);
    await handlers.commands.get("codingCopilot.refresh")!();
    const right = window.visibleTextEditors[1]!;
    assert.notEqual(right, previous);
    assert.equal(window.activeTextEditor, a);
    assert.deepEqual(right.outlined, [2]);
    assert.deepEqual(right.revealed, [2]);
  }
});

test("a moved branch only replaces its own visible pane, and never takes the focus", async (t) => {
  const { mine, theirs } = await repo(t);
  await writeFile(join(theirs, "file"), "committed");
  commit(theirs);
  const a = editor(join(mine, "file"), "base\n", 2);
  const unrelated = editor(join(mine, "unrelated"), "draft", 1);
  workspace.workspaceFolders = [{ uri: Uri.file(mine) }];
  workspace.textDocuments = [a.document, unrelated.document];
  window.activeTextEditor = a;
  window.visibleTextEditors = [unrelated, a];
  const shown = t.mock.method(window, "showTextDocument");
  activate({ subscriptions: [] } as unknown as ExtensionContext);
  t.after(() => handlers.commands.get("codingCopilot.stop")!());
  const move = async (checkout: string) => {
    git(theirs, "switch", "-q", ...checkout.split(" "));
    await handlers.commands.get("codingCopilot.refresh")!();
  };
  await handlers.commands.get("codingCopilot.pickBranch")!();
  assert.equal(window.visibleTextEditors[2]?.viewColumn, 3);

  // Dragged to the other side of my file.
  const dragged = editor(window.visibleTextEditors[2]!.document.uri, "", 1);
  window.activeTextEditor = dragged;
  window.visibleTextEditors = [dragged, a];
  await move("--detach");
  assert.equal(shown.mock.callCount(), 2);
  assert.deepEqual(shown.mock.calls.map(({ arguments: [, options] }) => options.preserveFocus), [true, true]);
  assert.deepEqual(window.visibleTextEditors.map((e) => [e.viewColumn, e.document.uri.scheme]), [[2, "file"], [1, "coding-copilot"]]);

  // Another file took its place, then its column was closed altogether.
  for (const [editors, checkout] of [[[a, editor(join(mine, "unrelated"), "draft", 3)], "theirs"], [[unrelated, a], "--detach"]] as const) {
    window.visibleTextEditors = [...editors];
    window.activeTextEditor = editors.find((e) => e !== a)!;
    await move(checkout);
    assert.equal(shown.mock.callCount(), 2);
    assert.deepEqual(window.visibleTextEditors, editors);
  }
  window.visibleTextEditors = [a];
  window.activeTextEditor = a;
  await handlers.commands.get("codingCopilot.openFile")!("file");
  assert.deepEqual(window.visibleTextEditors.map((e) => [e.viewColumn, e.document.uri.scheme]), [[2, "file"], [3, "coding-copilot"]]);
  assert.equal(window.activeTextEditor, a);
  assert.equal(handlers.tree.getChildren()[0]?.theirsText, "committed");
});

test("a committed preview updates in place and closes when the file leaves the diff", async (t) => {
  const { mine, theirs } = await repo(t);
  await writeFile(join(theirs, "file"), "first");
  commit(theirs);
  git(theirs, "switch", "-q", "--detach");
  const a = editor(join(mine, "file"), "base\n");
  workspace.workspaceFolders = [{ uri: Uri.file(mine) }];
  workspace.textDocuments = [a.document];
  window.activeTextEditor = a;
  window.visibleTextEditors = [a];
  activate({ subscriptions: [] } as unknown as ExtensionContext);
  t.after(() => handlers.commands.get("codingCopilot.stop")!());

  await handlers.commands.get("codingCopilot.pickBranch")!();
  const right = window.visibleTextEditors[1]!;
  assert.equal(right.document.text, "first");
  await writeFile(join(theirs, "file"), "second");
  commit(theirs);
  git(mine, "branch", "-f", "theirs", git(theirs, "rev-parse", "HEAD"));
  await handlers.commands.get("codingCopilot.refresh")!();
  assert.equal(right.document.text, "second");

  const other = editor(join(mine, "other"), "unsaved", 3);
  window.visibleTextEditors.push(other);
  git(mine, "branch", "-f", "theirs", "main");
  await handlers.commands.get("codingCopilot.refresh")!();
  assert.deepEqual(handlers.tree.getChildren(), []);
  assert.deepEqual(window.visibleTextEditors, [a, other]);
});

test("only the active pane guides the other pane, leaving both selections intact", async (t) => {
  const { mine, theirs } = await repo(t);
  const text = "new\nbase\nextra\nlast";
  await writeFile(join(theirs, "file"), text);
  const a = editor(join(mine, "file"), "base\nlast");
  const b = editor(join(theirs, "file"), text, 2);
  workspace.workspaceFolders = [{ uri: Uri.file(mine) }];
  workspace.textDocuments = [a.document, b.document];
  window.activeTextEditor = a;
  window.visibleTextEditors = [a, b];
  activate({ subscriptions: [] } as unknown as ExtensionContext);
  t.after(() => handlers.commands.get("codingCopilot.stop")!());
  await handlers.commands.get("codingCopilot.pickBranch")!();
  assert.deepEqual(b.outlined, [1]);
  assert.deepEqual(b.revealed, [1]);

  window.activeTextEditor = b;
  await handlers.activate(b);
  assert.deepEqual(b.outlined, []);
  assert.deepEqual(a.outlined, [0]);
  assert.deepEqual(a.revealed, [], "focus can precede the new selection");
  b.selection.active = { line: 3, character: 2 };
  handlers.selection({ textEditor: b, kind: TextEditorSelectionChangeKind.Mouse });
  assert.deepEqual(a.outlined, [1]);
  assert.deepEqual(a.revealed, [1]);
  assert.equal(window.activeTextEditor, b);
  assert.deepEqual(a.selection.active, { line: 0, character: 0 });
  handlers.selection({ textEditor: a, kind: undefined });
  await handlers.commands.get("codingCopilot.refresh")!();
  assert.deepEqual(b.revealed, [1]);
  assert.deepEqual(a.revealed, [1], "refresh leaves my scroll position alone");
  assert.deepEqual(a.outlined, [1]);

  window.activeTextEditor = a;
  await handlers.activate(a);
  assert.deepEqual(b.revealed, [1]);
  a.selection.active.line = 1;
  handlers.selection({ textEditor: a, kind: TextEditorSelectionChangeKind.Keyboard });
  assert.deepEqual(a.outlined, []);
  assert.deepEqual(b.outlined, [3]);
  assert.deepEqual(b.revealed, [1, 3]);
  await handlers.commands.get("codingCopilot.refresh")!();
  assert.deepEqual(b.revealed, [1, 3], "refresh leaves their scroll position alone");
  assert.deepEqual(b.selection.active, { line: 3, character: 2 });
  await handlers.commands.get("codingCopilot.stop")!();
  assert.deepEqual(b.outlined, []);
});

test("typing and pasting scroll once using the latest diff, even when selection kind is missing", async (t) => {
  const { mine, theirs } = await repo(t);
  const head = Array.from({ length: 10 }, (_, i) => `head ${i}`);
  const extra = Array.from({ length: 200 }, (_, i) => `extra ${i}`);
  const tail = Array.from({ length: 100 }, (_, i) => `tail ${i}`);
  const text = (...middle: string[]) => [...head, ...middle, ...tail].join("\n");
  const a = editor(join(mine, "file"), text(extra[0]!));
  const b = editor(join(theirs, "file"), text(...extra), 2);
  await writeFile(b.document.uri.fsPath, b.document.text);
  workspace.workspaceFolders = [{ uri: Uri.file(mine) }];
  workspace.textDocuments = [a.document, b.document];
  window.activeTextEditor = a;
  window.visibleTextEditors = [a, b];
  activate({ subscriptions: [] } as unknown as ExtensionContext);
  t.after(() => handlers.commands.get("codingCopilot.stop")!());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await handlers.commands.get("codingCopilot.pickBranch")!();
  b.revealed.length = 0;
  const edit = (value: string, line: number, kind?: number, reason?: number) => {
    a.document.text = value;
    handlers.change({ document: a.document, contentChanges: [{}], reason });
    a.selection.active.line = line;
    handlers.selection({ textEditor: a, kind });
  };
  const settle = (line: number) => {
    t.mock.timers.tick(149);
    assert.deepEqual(b.revealed, [], "no premature jump into the unchanged tail");
    t.mock.timers.tick(1);
    assert.deepEqual(b.revealed.splice(0), [line]);
    assert.deepEqual(b.outlined, [line]);
  };
  a.document.isDirty = true;
  edit(text(extra[0]!, ""), 11, TextEditorSelectionChangeKind.Keyboard);
  settle(11);
  edit(text(extra[0]!), 10); // Backspace
  settle(10);
  edit(text(...extra.slice(0, 50)), 59); // Multi-line paste
  settle(59);
  a.document.isDirty = false;
  edit(text(extra[0]!), 10, undefined, TextDocumentChangeReason.Undo);
  settle(10);
  edit(text(...extra.slice(0, 50)), 59, undefined, TextDocumentChangeReason.Redo);
  settle(59);
  edit(text(extra[0]!), 10); // Disk reload
  t.mock.timers.tick(150);
  assert.deepEqual(b.revealed, []);
  assert.deepEqual(b.outlined, [10]);

  edit(text(extra[0]!, ""), 11, TextEditorSelectionChangeKind.Keyboard);
  t.mock.timers.tick(100);
  edit(text(...extra.slice(0, 3)), 12, TextEditorSelectionChangeKind.Keyboard);
  handlers.selection({ textEditor: b, kind: undefined });
  settle(12);

  edit(text(...extra.slice(0, 4)), 13, TextEditorSelectionChangeKind.Keyboard);
  window.activeTextEditor = b;
  await handlers.activate(b);
  window.activeTextEditor = a;
  await handlers.activate(a);
  t.mock.timers.tick(150);
  assert.deepEqual(b.outlined, [13]);
  assert.deepEqual(b.revealed, [], "changing focus cancels the pending reveal");
  assert.deepEqual(a.revealed, []);
});

test("a new preview aligns once, and a selection that precedes focus acts only on activation", async (t) => {
  const { mine, theirs } = await repo(t);
  await writeFile(join(theirs, "file"), "new\nbase\nlast");
  const a = editor(join(mine, "file"), "base\nlast");
  a.selection.active.line = 1;
  workspace.workspaceFolders = [{ uri: Uri.file(mine) }];
  workspace.textDocuments = [a.document];
  window.activeTextEditor = a;
  window.visibleTextEditors = [a];
  activate({ subscriptions: [] } as unknown as ExtensionContext);
  t.after(() => handlers.commands.get("codingCopilot.stop")!());
  await handlers.commands.get("codingCopilot.pickBranch")!();
  const right = window.visibleTextEditors[1]!;
  assert.deepEqual(right.revealed, [2]);
  right.selection.active.line = 1;
  handlers.selection({ textEditor: right, kind: TextEditorSelectionChangeKind.Command });
  assert.deepEqual(a.revealed, []);
  window.activeTextEditor = right;
  await handlers.activate(right);
  assert.deepEqual(a.revealed, [0]);
  await handlers.activate(right);
  assert.deepEqual(a.revealed, [0]);
  // On a worktree reload VS Code shifts the selection before the disk refresh updates the blocks.
  right.document.text = "intro\nnew\nbase\nlast";
  await writeFile(right.document.uri.fsPath, right.document.text);
  right.selection.active.line = 2;
  handlers.selection({ textEditor: right, kind: undefined });
  await handlers.commands.get("codingCopilot.refresh")!();
  assert.deepEqual(a.outlined, [0]);
  assert.deepEqual(a.revealed, [0]);
});

test("switching between views of one document leaves just one paired outline", async (t) => {
  const { mine, theirs } = await repo(t);
  await writeFile(join(theirs, "file"), "new\nbase");
  const a = editor(join(mine, "file"), "base");
  const b = editor(join(theirs, "file"), "new\nbase", 2);
  const second = editor(a.document.uri, a.document.text, 3);
  second.document = a.document;
  workspace.workspaceFolders = [{ uri: Uri.file(mine) }];
  workspace.textDocuments = [a.document, b.document];
  window.activeTextEditor = a;
  window.visibleTextEditors = [a, b, second];
  activate({ subscriptions: [] } as unknown as ExtensionContext);
  t.after(() => handlers.commands.get("codingCopilot.stop")!());
  await handlers.commands.get("codingCopilot.pickBranch")!();
  window.activeTextEditor = b;
  await handlers.activate(b);
  assert.deepEqual(a.outlined, [0]);
  window.activeTextEditor = second;
  await handlers.activate(second);
  assert.deepEqual(window.visibleTextEditors.map((e) => e.outlined), [[], [1], []]);

  const otherReference = editor(b.document.uri, b.document.text, 4);
  otherReference.document = b.document;
  window.visibleTextEditors.push(otherReference);
  window.activeTextEditor = otherReference;
  await handlers.activate(otherReference);
  assert.deepEqual(window.visibleTextEditors.map((e) => e.outlined), [[0], [], [], []]);
});

test("applying every place makes my file identical to theirs, and hands the focus back", async (t) => {
  const { mine, theirs } = await repo(t);
  const a = editor(join(mine, "file"), "base\n");
  workspace.workspaceFolders = [{ uri: Uri.file(mine) }];
  workspace.textDocuments = [a.document];
  window.activeTextEditor = a;
  window.visibleTextEditors = [a];
  await writeFile(join(theirs, "file"), "new\n");
  activate({ subscriptions: [] } as unknown as ExtensionContext);
  t.after(() => handlers.commands.get("codingCopilot.stop")!());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await handlers.commands.get("codingCopilot.pickBranch")!();
  const right = window.visibleTextEditors[1]!;
  const hover = (line: number, doc = right.document) => handlers.hover.provideHover(doc, { line, character: 0 })?.contents;
  // Walk the document as a reader would. Each line in a block offers the same link.
  const links = () => {
    const found = new Map<string, { line: number; title: string; args: number[] }>();
    for (let line = 0; line < right.document.lineCount; line++) {
      for (const link of hover(line) ?? []) {
        if (found.has(link.value)) continue;
        assert.deepEqual(link.isTrusted, { enabledCommands: ["codingCopilot.applyBlock"] });
        const [, title, args] = /^\[(.+)\]\(command:codingCopilot\.applyBlock\?(.+)\)$/.exec(link.value)!;
        found.set(link.value, { line, title: title!, args: JSON.parse(decodeURIComponent(args!)) });
      }
    }
    return [...found.values()];
  };
  const click = async ({ args }: ReturnType<typeof links>[number]) => {
    window.activeTextEditor = right;
    await handlers.commands.get("codingCopilot.applyBlock")!(...args);
  };
  const start = async (from: string, to: string) => {
    a.document.text = from;
    handlers.change({ document: a.document, contentChanges: [{}] });
    await writeFile(join(theirs, "file"), to);
    right.document.text = to;
    await handlers.commands.get("codingCopilot.refresh")!();
  };

  // My file, theirs, and for each link its title, first line and my file after clicking it alone.
  const cases: [string, string, [string, number, string][]][] = [
    ["base\n", "// why  \nbase\nnew\n", [["应用", 0, "// why  \nbase\n"], ["应用", 2, "base\nnew\n"]]],
    ["base", "base\nnew", [["应用", 1, "base\nnew"]]],
    ["first\nold\n", "first\n", [["应用 (删除编辑区第 2 行)", 0, "first\n"]]],
    ["first\n\nold\n\nend", "first\n\nend", [["应用 (删除编辑区第 2-4 行, 共 3 行)", 2, "first\n\nend"]]],
    ["base\nmine", "base", [["应用 (删除编辑区第 2 行)", 0, "base"]]],
    ["base\nmine\nend", "base\nend", [["应用 (删除编辑区第 2 行)", 1, "base\nend"]]],
    ["old\n", "", [["应用 (删除编辑区第 1 行)", 0, ""]]],
    ["head\nold\nend", "head\nnew\nend", [["应用 (替换编辑区第 2 行)", 1, "head\nnew\nend"]]],
    ["x\nlast\ny", "last", [["应用 (删除编辑区第 1 行)", 0, "last\ny"], ["应用 (删除编辑区第 3 行)", 0, "x\nlast"]]],
    ["x\nlast\ny\n", "last\n", [["应用 (删除编辑区第 1 行)", 0, "last\ny\n"], ["应用 (删除编辑区第 3 行)", 0, "x\nlast\n"]]],
    ["", "a\n\nb  \n", [["应用", 0, "a\n\nb  \n"]]],
    ["x\n\n\ny\nend", "z\nend", [["应用 (替换编辑区第 1-4 行, 共 4 行)", 0, "z\nend"]]],
    ["x\n\n\ny\n", "z\n", [["应用 (替换编辑区第 1-4 行, 共 4 行)", 0, "z\n"]]],
    ["x\n ", "z\n", [["应用 (替换编辑区第 1-2 行, 共 2 行)", 0, "z\n"]]],
    ["f(x)", "f(y)\nbody\n}\n", [["应用 (替换编辑区第 1 行)", 0, "f(y)"], ["应用", 1, "f(x)\nbody\n}\n"]]],
    ["f(x)\n", "f(y)\nbody\n}\n", [["应用 (替换编辑区第 1 行)", 0, "f(y)\n"], ["应用", 1, "f(x)\nbody\n}\n"]]],
    ["f(x)\n\n\n", "f(y)\nbody\n}", [["应用 (替换编辑区第 1 行)", 0, "f(y)\n\n\n"], ["应用", 1, "f(x)\nbody\n}"]]],
    ["b\na\n", "a\nb\n", [["应用", 0, "a\nb\na\n"], ["应用 (删除编辑区第 2 行)", 1, "b\n"]]],
  ];
  for (const [from, to, expected] of cases) {
    for (const [i, [, , result]] of expected.entries()) {
      await start(from, to);
      const actions = links();
      assert.deepEqual(actions.map(({ title, line }) => [title, line]), expected.map(([title, line]) => [title, line]));
      await click(actions[i]!);
      assert.equal(a.document.text, result);
      assert.equal(window.activeTextEditor, a);
    }
    while (links().length) await click(links()[0]!);
    assert.equal(a.document.text, to);
  }

  await start("base\nend\n", "base\nx\ny\nend\n");
  assert.equal(hover(0), undefined);
  assert.equal(hover(3), undefined);
  assert.deepEqual(hover(1), hover(2));
  await click(links()[0]!);
  assert.deepEqual(a.selection.active, { line: 2, character: 1 });

  await start("base\nend\n", "base\nx\nend\n");
  const [outdated] = links();
  a.document.text = "typed\nbase\nend\n";
  handlers.change({ document: a.document, contentChanges: [{}] });
  assert.equal(hover(1), undefined);
  await click(outdated!);
  assert.equal(a.document.text, "typed\nbase\nend\n");

  await start("base\n", "base\nx = 2\n");
  const [unsynced] = links();
  for (const unsaved of ["base\nx = 3\n", "base\nx = 2  \n"]) {
    right.document.text = unsaved;
    await click(unsynced!);
    assert.equal(a.document.text, "base\n");
    assert.deepEqual(links(), [], "no link while their pane shows something that was not compared");
  }
  right.document.text = "base\nx = 2\n";
  assert.equal(links().length, 1);
  assert.equal(hover(1, a.document), undefined);
  await start("base\n", "base\nx = 3\n");
  await click(unsynced!);
  assert.equal(a.document.text, "base\n", "a stale link cannot apply a new block at the same index");

  await start("x\n", "z\n");
  const [oneLine] = links();
  const { blocks } = handlers.tree.getChildren().find((f) => f.path === "file")!;
  a.document.text = "x\n ";
  handlers.change({ document: a.document, contentChanges: [{}] });
  t.mock.timers.tick(150);
  assert.equal(links()[0]?.title, "应用 (替换编辑区第 1-2 行, 共 2 行)");
  await click(oneLine!);
  assert.equal(a.document.text, "x\n ", "the link described a different number of lines");
  assert.equal(handlers.tree.getChildren().find((f) => f.path === "file")!.blocks, blocks, "whitespace does not change the diff");
});

test("reftable notifications follow checkout and deletion without manual refresh", { timeout: 5000 }, async (t) => {
  const { mine, theirs } = await repo(t, "reftable");
  await writeFile(join(theirs, "file"), "committed");
  commit(theirs);
  const a = editor(join(mine, "file"), "base\n");
  workspace.workspaceFolders = [{ uri: Uri.file(mine) }];
  workspace.textDocuments = [a.document];
  window.activeTextEditor = a;
  window.visibleTextEditors = [a];
  activate({ subscriptions: [] } as unknown as ExtensionContext);
  t.after(() => handlers.commands.get("codingCopilot.stop")!());
  await handlers.commands.get("codingCopilot.pickBranch")!();

  const shown = Promise.withResolvers<void>();
  const show = window.showTextDocument;
  t.mock.method(window, "showTextDocument", async (...args: Parameters<typeof show>) => {
    const result = await show(...args);
    shown.resolve();
    return result;
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  git(theirs, "switch", "-q", "--detach");
  changedOnDisk(join(mine, ".git/worktrees/theirs/reftable/tables.list"));
  t.mock.timers.tick(500);
  await shown.promise;
  assert.equal(window.visibleTextEditors[1]?.document.text, "committed");

  const stopped = Promise.withResolvers<void>();
  t.mock.method(window, "showInformationMessage", () => stopped.resolve());
  git(mine, "branch", "-D", "theirs");
  changedOnDisk(join(mine, ".git/reftable/tables.list"));
  t.mock.timers.tick(500);
  await stopped.promise;
  assert.deepEqual(handlers.tree.getChildren(), []);
  assert.deepEqual(window.visibleTextEditors, [a]);
});
