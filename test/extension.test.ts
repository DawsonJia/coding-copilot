import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { ExtensionContext } from "vscode";
import { repo } from "./repo.ts";
import { editor, handlers, Uri, window, workspace } from "./vscode.ts";

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "vscode") return { url: new URL("./vscode.ts", import.meta.url).href, shortCircuit: true };
    return next(specifier, context);
  },
});
const { activate } = await import("../src/extension.ts");
hooks.deregister();

test("editing follows the document, cancels stale comparisons and keeps unchanged verdicts", async (t) => {
  const { mine, ai } = await repo(t);
  await writeFile(join(ai, "file"), "target");
  await writeFile(join(ai, "empty"), "other");
  const a = editor(join(mine, "file"), "base\n");
  const b = editor(join(mine, "empty"), "");
  const focus = async (ed: typeof a) => {
    window.activeTextEditor = ed;
    window.visibleTextEditors = [ed, editor(join(ai, ed === a ? "file" : "empty"), "")];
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
  const { mine, ai } = await repo(t);
  await writeFile(join(ai, "file"), "target");
  const a = editor(join(mine, "file"), "mine");
  workspace.workspaceFolders = [{ uri: Uri.file(mine) }];
  workspace.textDocuments = [a.document];
  window.activeTextEditor = a;
  window.visibleTextEditors = [a, editor(join(ai, "file"), "target")];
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
  await tick(19_999);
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
});
