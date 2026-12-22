import Anthropic from "@anthropic-ai/sdk";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import * as vscode from "vscode";
import { toAiLine, type Block } from "./blocks.ts";
import { headFile, otherWorktrees, pathToRoot, type Worktree } from "./git.ts";
import { judge, renderComparison, type ModelConfig, type Verdict } from "./judge.ts";
import { Session, todoCount, type FileState } from "./session.ts";

const DIFF_DELAY_MS = 150;
const REFRESH_DELAY_MS = 500;
const JUDGE_DELAY_MS = 1500;

function debounce(delay: number, run: () => void): { schedule(): void; cancel(): void } {
  let timer: NodeJS.Timeout | undefined;
  return {
    schedule() {
      clearTimeout(timer);
      timer = setTimeout(run, delay);
    },
    cancel: () => clearTimeout(timer),
  };
}

// TODO(security): the API key is stored as plain text in the user's settings.json, move it to SecretStorage.
function modelConfig(): ModelConfig {
  const settings = vscode.workspace.getConfiguration("codingCopilot.model");
  return { apiKey: settings.get("apiKey", ""), baseUrl: settings.get("baseUrl", ""), name: settings.get("name", "") };
}

function openText(path: string): string | undefined {
  return vscode.workspace.textDocuments
    .find(({ uri }) => (uri.scheme === "file" || uri.scheme === "untitled") && uri.fsPath === path)
    ?.getText();
}

const lineDecoration = (background: string, ruler: string) =>
  vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor(background),
    overviewRulerColor: new vscode.ThemeColor(ruler),
    overviewRulerLane: vscode.OverviewRulerLane.Full,
  });

/** One attempt to judge one exact comparison. Stays around after a failure so the same content is not retried in a loop. */
interface Run {
  comparison: string;
  abort: AbortController;
  error?: string;
}

class Copilot implements vscode.TreeDataProvider<FileState>, vscode.Disposable {
  #session: Session | undefined;
  #current: string | undefined;
  #aiColumn: vscode.ViewColumn | undefined;
  #watchers: vscode.Disposable[] = [];

  /** Keyed by the rendered comparison, so a verdict never outlives the code it was made for. */
  #verdicts = new Map<string, Map<number, Verdict>>();
  #run: Run | undefined;

  readonly #log = vscode.window.createOutputChannel("Coding Copilot", { log: true });
  readonly #treeChanged = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.#treeChanged.event;
  readonly #diagnostics = vscode.languages.createDiagnosticCollection("codingCopilot");
  readonly #status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left);
  readonly #todoInAi = lineDecoration("diffEditor.insertedLineBackground", "editorOverviewRuler.addedForeground");
  readonly #todoInMine = lineDecoration("diffEditor.removedLineBackground", "editorOverviewRuler.deletedForeground");
  readonly #differentInAi = lineDecoration("editor.findMatchHighlightBackground", "editorOverviewRuler.warningForeground");
  readonly #hintInMine = vscode.window.createTextEditorDecorationType({});
  readonly #cursorInAi = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    border: "1px solid",
    borderColor: new vscode.ThemeColor("focusBorder"),
  });

  readonly #diffSoon = debounce(DIFF_DELAY_MS, () => this.#updateMine());
  readonly #refreshSoon = debounce(REFRESH_DELAY_MS, () => void this.refresh());

  // --- Commands ---

  async pickBranch(): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      void vscode.window.showInformationMessage("Open a folder first.");
      return;
    }
    const root = join(folder.uri.fsPath, await pathToRoot(folder.uri.fsPath));
    const worktrees = await otherWorktrees(root);
    if (worktrees.length === 0) {
      void vscode.window.showInformationMessage("No other worktree found. Create one with: git worktree add <path> -b <branch>");
      return;
    }
    const picked = await vscode.window.showQuickPick(
      worktrees.map((worktree) => ({ label: worktree.branch, description: worktree.path, worktree })),
      { placeHolder: "Select the branch the AI writes to" },
    );
    if (picked) await this.follow(root, picked.worktree);
  }

  async follow(root: string, worktree: Worktree): Promise<void> {
    this.stop();
    const session = new Session(root, worktree);
    this.#session = session;
    const head = await headFile(worktree.path);
    if (this.#session !== session) return;
    this.#watch(dirname(head), () => this.#refreshSoon.schedule(), "HEAD");
    this.#watch(worktree.path, () => this.#refreshSoon.schedule());
    this.#watch(root, (uri) => {
      if (session.fileAt(uri)) this.#refreshSoon.schedule();
    });
    this.#status.show();
    await this.refresh();
  }

  async refresh(): Promise<void> {
    const session = this.#session;
    if (!session) return;
    let result;
    try {
      result = await session.refresh(openText);
    } catch (error) {
      if (!(error instanceof Error && "cmd" in error)) throw error;
      if (this.#session !== session) return;
      this.#log.error(error);
      void vscode.window.showWarningMessage(`Coding Copilot could not refresh. ${error.message}`);
      return;
    }
    if (this.#session !== session || result === "superseded") return;
    if (result === "switched") {
      this.stop();
      void vscode.window.showInformationMessage(`Stopped following ${session.worktree.branch}. The worktree switched branches.`);
      return;
    }
    if (this.#current && !session.files.has(this.#current)) this.#current = undefined;
    if (!this.#current) await this.activate(vscode.window.activeTextEditor);
    this.#changed();
  }

  /** Unlike a refresh caused by file events, this also retries a failed comparison. */
  async retry(): Promise<void> {
    this.#cancelRun();
    await this.refresh();
  }

  stop(): void {
    this.#session = undefined;
    this.#current = undefined;
    this.#aiColumn = undefined;
    this.#watchers.forEach((watcher) => watcher.dispose());
    this.#watchers = [];
    this.#diffSoon.cancel();
    this.#refreshSoon.cancel();
    this.#cancelRun();
    this.#verdicts.clear();
    this.#status.hide();
    this.#render();
  }

  async openMine(file: FileState): Promise<void> {
    const uri = vscode.Uri.file(join(this.#session!.root, file.path));
    // An untitled document with a path gets created there on first save.
    const target = file.mineExists ? uri : uri.with({ scheme: "untitled" });
    // Clicking from the AI pane must not replace the AI pane.
    const viewColumn =
      this.#aiColumn !== undefined && vscode.window.tabGroups.activeTabGroup.viewColumn === this.#aiColumn
        ? vscode.ViewColumn.One
        : vscode.ViewColumn.Active;
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(target), { viewColumn });
  }

  // --- Editor events ---

  async activate(editor: vscode.TextEditor | undefined): Promise<void> {
    const file = editor && this.#session?.fileAt(editor.document.uri);
    if (!editor || !file) return;
    this.#current = file.path;
    if (file.aiExists && !this.#aiEditor()) {
      const paneIsOpen = vscode.window.tabGroups.all.some((group) => group.viewColumn === this.#aiColumn);
      const viewColumn =
        paneIsOpen && this.#aiColumn !== editor.viewColumn ? this.#aiColumn! : vscode.ViewColumn.Beside;
      const shown = await vscode.window.showTextDocument(vscode.Uri.file(join(this.#session!.worktree.path, file.path)), {
        viewColumn,
        preserveFocus: true,
        preview: true,
      });
      this.#aiColumn = shown.viewColumn;
    }
    this.#changed();
  }

  edited(document: vscode.TextDocument): void {
    const file = this.#session?.fileAt(document.uri);
    if (file && file.path === this.#current) this.#diffSoon.schedule();
    else if (file) this.#refreshSoon.schedule();
  }

  cursorMoved(editor: vscode.TextEditor): void {
    if (this.#isMine(editor)) this.#syncCursor();
  }

  /** Verdicts of another model or a failed setup no longer count. */
  modelChanged(): void {
    this.#cancelRun();
    this.#verdicts.clear();
    this.#changed();
  }

  editorsChanged(): void {
    this.#decorate();
    this.#syncCursor();
  }

  // --- Tree ---

  getChildren(element?: FileState): FileState[] {
    return element ? [] : [...(this.#session?.files.values() ?? [])];
  }

  getTreeItem(file: FileState): vscode.TreeItem {
    const { todo, different } = this.#remaining(file);
    const item = new vscode.TreeItem(vscode.Uri.file(join(this.#session!.root, file.path)));
    item.id = file.path;
    item.iconPath = todo + different === 0 ? new vscode.ThemeIcon("check") : vscode.ThemeIcon.File;
    const folder = file.path.split("/").slice(0, -1).join("/");
    item.description = [folder, todo && `${todo} todo`, different && `${different} diff`, !file.aiExists && "deleted by AI"]
      .filter(Boolean)
      .join(" · ");
    item.command = { command: "codingCopilot.openFile", title: "Open", arguments: [file] };
    return item;
  }

  // --- State ---

  get #file(): FileState | undefined {
    return this.#current === undefined ? undefined : this.#session?.files.get(this.#current);
  }

  #isMine(editor: vscode.TextEditor): boolean {
    return this.#file !== undefined && this.#session?.fileAt(editor.document.uri) === this.#file;
  }

  #mineEditor(): vscode.TextEditor | undefined {
    const active = vscode.window.activeTextEditor;
    return active && this.#isMine(active) ? active : vscode.window.visibleTextEditors.find((e) => this.#isMine(e));
  }

  #aiEditor(): vscode.TextEditor | undefined {
    const file = this.#file;
    if (!file) return undefined;
    const uri = vscode.Uri.file(join(this.#session!.worktree.path, file.path)).toString();
    return vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === uri);
  }

  #compare(file: FileState): string {
    return renderComparison(file.path, file.blocks, file.mine, file.ai);
  }

  /** Blocks I still have to look at. A difference counts until it is judged equivalent. */
  #remaining(file: FileState): { todo: number; different: number } {
    const verdicts = this.#verdicts.get(this.#compare(file));
    return {
      todo: todoCount(file),
      different: file.blocks.filter((b, id) => b.kind === "different" && !verdicts?.get(id)?.equivalent).length,
    };
  }

  #updateMine(): void {
    const file = this.#file;
    const editor = this.#mineEditor();
    if (!file || !editor) return;
    this.#session!.updateMine(file, editor.document.getText());
    this.#changed();
  }

  #changed(): void {
    const file = this.#file;
    const comparison = file && this.#compare(file);
    if (this.#run?.comparison !== comparison) this.#cancelRun();
    const needsJudge = file?.blocks.some((b) => b.kind === "different") && !this.#verdicts.has(comparison!);
    if (needsJudge && !this.#run && modelConfig().apiKey) void this.#judge(file!, comparison!);
    this.#render();
  }

  // --- Semantic comparison ---

  #cancelRun(): void {
    this.#run?.abort.abort();
    this.#run = undefined;
  }

  async #judge(file: FileState, comparison: string): Promise<void> {
    const ids = file.blocks.flatMap((b, id) => (b.kind === "different" ? [id] : []));
    const run: Run = { comparison, abort: new AbortController() };
    this.#run = run;
    try {
      await delay(JUDGE_DELAY_MS, undefined, { signal: run.abort.signal });
      const started = Date.now();
      this.#log.info(`${file.path}: comparing ${ids.length} hunks`);
      const verdicts = await judge(modelConfig(), comparison, ids, run.abort.signal);
      if (this.#run !== run) return;
      this.#log.info(`${file.path}: done in ${Date.now() - started}ms`);
      this.#verdicts.set(comparison, verdicts);
      this.#run = undefined;
    } catch (error) {
      if (run.abort.signal.aborted && error instanceof Error && error.name === "AbortError") return;
      if (!(error instanceof Anthropic.AnthropicError || error instanceof SyntaxError)) throw error;
      if (this.#run !== run) return;
      this.#log.error(error);
      run.error = error.message;
    }
    this.#render();
  }

  // --- Rendering ---

  #render(): void {
    this.#treeChanged.fire();
    this.#renderStatus();
    this.#renderDiagnostics();
    this.#decorate();
    this.#syncCursor();
  }

  #renderStatus(): void {
    if (!this.#session) return;
    const parts = [`$(git-branch) ${this.#session.worktree.branch}`];
    const file = this.#file;
    if (file) {
      const { todo, different } = this.#remaining(file);
      parts.push(todo + different === 0 ? "$(check)" : `${todo} todo, ${different} diff`);
    }
    if (this.#run) parts.push(this.#run.error ? "$(error) compare failed" : "$(sync~spin)");
    const hasKey = modelConfig().apiKey !== "";
    if (!hasKey) parts.push("$(key) set API key");
    this.#status.command = hasKey
      ? "codingCopilot.pickBranch"
      : { command: "workbench.action.openSettings", title: "Open Settings", arguments: ["codingCopilot.model"] };
    this.#status.text = parts.join(" ");
    this.#status.tooltip = this.#run?.error ?? this.#session.worktree.path;
  }

  #renderDiagnostics(): void {
    this.#diagnostics.clear();
    const file = this.#file;
    const document = this.#mineEditor()?.document;
    if (!file || !document) return;
    const verdicts = this.#verdicts.get(this.#compare(file));
    if (!verdicts) return;
    const diagnostics = file.blocks.flatMap((block, id) => {
      const verdict = verdicts.get(id);
      if (block.kind !== "different" || !verdict || verdict.equivalent) return [];
      const { start, end } = block.mine;
      const range = document.validateRange(new vscode.Range(start, 0, Math.max(end - 1, start), Number.MAX_SAFE_INTEGER));
      const diagnostic = new vscode.Diagnostic(range, verdict.difference, vscode.DiagnosticSeverity.Warning);
      diagnostic.source = "Coding Copilot";
      return [diagnostic];
    });
    this.#diagnostics.set(document.uri, diagnostics);
  }

  /** Says at the end of the line what is known about each place I wrote differently. */
  #hints(file: FileState, document: vscode.TextDocument): vscode.DecorationOptions[] {
    const verdicts = this.#verdicts.get(this.#compare(file));
    const hint = (id: number): { text: string; color: string } => {
      const verdict = verdicts?.get(id);
      if (verdict?.equivalent) return { text: "✓ 逻辑一致", color: "editorCodeLens.foreground" };
      if (verdict) return { text: `✗ ${verdict.difference}`, color: "editorWarning.foreground" };
      if (!modelConfig().apiKey) return { text: "未设置 API key, 无法比对", color: "editorWarning.foreground" };
      if (this.#run?.error) return { text: `比对失败: ${this.#run.error}`, color: "editorError.foreground" };
      return { text: "比对中...", color: "editorCodeLens.foreground" };
    };
    return file.blocks.flatMap((block, id) => {
      if (block.kind !== "different") return [];
      const { text, color } = hint(id);
      const { end } = document.lineAt(Math.min(block.mine.start, document.lineCount - 1)).range;
      const after = { contentText: text, color: new vscode.ThemeColor(color), margin: "0 0 0 2em" };
      return [{ range: new vscode.Range(end, end), renderOptions: { after } }];
    });
  }

  #decorate(): void {
    const file = this.#file;
    const verdicts = file && this.#verdicts.get(this.#compare(file));
    const ranges = (kind: Block["kind"], side: "mine" | "ai") =>
      (file?.blocks ?? []).flatMap((block, id) => {
        const { start, end } = block[side];
        const resolved = block.kind === "different" && verdicts?.get(id)?.equivalent;
        return block.kind === kind && !resolved && end > start ? [new vscode.Range(start, 0, end - 1, 0)] : [];
      });
    const ai = this.#aiEditor();
    for (const editor of vscode.window.visibleTextEditors) {
      const isMine = this.#isMine(editor);
      editor.setDecorations(this.#todoInMine, isMine ? ranges("todo", "mine") : []);
      editor.setDecorations(this.#hintInMine, isMine ? this.#hints(file!, editor.document) : []);
      editor.setDecorations(this.#todoInAi, editor === ai ? ranges("todo", "ai") : []);
      editor.setDecorations(this.#differentInAi, editor === ai ? ranges("different", "ai") : []);
      if (editor !== ai) editor.setDecorations(this.#cursorInAi, []);
    }
  }

  #syncCursor(): void {
    const file = this.#file;
    const mine = this.#mineEditor();
    const ai = this.#aiEditor();
    if (!file || !mine || !ai) return;
    const line = toAiLine(file.blocks, mine.selection.active.line);
    const range = new vscode.Range(line, 0, line, 0);
    ai.setDecorations(this.#cursorInAi, [range]);
    // While I am reading the AI pane itself, leave its scroll position alone.
    if (vscode.window.activeTextEditor !== ai) ai.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }

  #watch(folder: string, onChange: (uri: vscode.Uri) => void, pattern = "**/*"): void {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(folder), pattern));
    watcher.onDidCreate(onChange);
    watcher.onDidChange(onChange);
    watcher.onDidDelete(onChange);
    this.#watchers.push(watcher);
  }

  dispose(): void {
    this.stop();
    for (const item of [this.#log, this.#treeChanged, this.#diagnostics, this.#status, this.#todoInAi, this.#todoInMine, this.#differentInAi, this.#hintInMine, this.#cursorInAi]) {
      item.dispose();
    }
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const copilot = new Copilot();
  context.subscriptions.push(
    copilot,
    vscode.window.registerTreeDataProvider("codingCopilot.files", copilot),
    vscode.commands.registerCommand("codingCopilot.pickBranch", () => copilot.pickBranch()),
    vscode.commands.registerCommand("codingCopilot.refresh", () => copilot.retry()),
    vscode.commands.registerCommand("codingCopilot.stop", () => copilot.stop()),
    vscode.commands.registerCommand("codingCopilot.openFile", (file: FileState) => copilot.openMine(file)),
    vscode.window.onDidChangeActiveTextEditor((editor) => copilot.activate(editor)),
    vscode.window.onDidChangeVisibleTextEditors(() => copilot.editorsChanged()),
    vscode.window.onDidChangeTextEditorSelection(({ textEditor }) => copilot.cursorMoved(textEditor)),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("codingCopilot.model")) copilot.modelChanged();
    }),
    vscode.workspace.onDidChangeTextDocument(({ document }) => copilot.edited(document)),
  );
}
