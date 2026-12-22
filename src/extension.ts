import Anthropic from "@anthropic-ai/sdk";
import { join } from "node:path";
import * as vscode from "vscode";
import { toAiLine, type Block } from "./blocks.ts";
import { otherWorktrees, pathToRoot, type Worktree } from "./git.ts";
import { judge, renderComparison, type ModelConfig, type Verdict } from "./judge.ts";
import { Session, type FileState } from "./session.ts";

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

const lineDecoration = (background: string, ruler: string) =>
  vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor(background),
    overviewRulerColor: new vscode.ThemeColor(ruler),
    overviewRulerLane: vscode.OverviewRulerLane.Full,
  });

class Copilot implements vscode.TreeDataProvider<FileState>, vscode.Disposable {
  #session: Session | undefined;
  #current: string | undefined;
  #aiColumn: vscode.ViewColumn | undefined;
  #watchers: vscode.Disposable[] = [];

  /** Keyed by the rendered comparison, so a verdict never outlives the code it was made for. */
  #verdicts = new Map<string, Map<number, Verdict>>();
  #judging: { comparison: string; abort: AbortController } | undefined;
  #judgeError: string | undefined;

  readonly #treeChanged = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.#treeChanged.event;
  readonly #diagnostics = vscode.languages.createDiagnosticCollection("codingCopilot");
  readonly #status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left);
  readonly #todoInAi = lineDecoration("diffEditor.insertedLineBackground", "editorOverviewRuler.addedForeground");
  readonly #todoInMine = lineDecoration("diffEditor.removedLineBackground", "editorOverviewRuler.deletedForeground");
  readonly #differentInAi = lineDecoration("editor.findMatchHighlightBackground", "editorOverviewRuler.warningForeground");
  readonly #cursorInAi = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    border: "1px solid",
    borderColor: new vscode.ThemeColor("focusBorder"),
  });

  readonly #diffSoon = debounce(DIFF_DELAY_MS, () => this.#updateMine());
  readonly #refreshSoon = debounce(REFRESH_DELAY_MS, () => void this.refresh());
  readonly #judgeSoon = debounce(JUDGE_DELAY_MS, () => void this.#judge());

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
    this.#watch(worktree.path, () => this.#refreshSoon.schedule());
    this.#watch(root, (uri) => {
      if (session.fileAt(uri)) this.#refreshSoon.schedule();
    });
    this.#status.show();
    await this.refresh();
  }

  async refresh(): Promise<void> {
    const session = this.#session;
    if (!session || !(await session.refresh()) || session !== this.#session) return;
    if (this.#current && !session.files.has(this.#current)) this.#current = undefined;
    if (!this.#current) await this.activate(vscode.window.activeTextEditor);
    this.#changed();
  }

  stop(): void {
    this.#session = undefined;
    this.#current = undefined;
    this.#aiColumn = undefined;
    this.#watchers.forEach((watcher) => watcher.dispose());
    this.#watchers = [];
    this.#diffSoon.cancel();
    this.#refreshSoon.cancel();
    this.#cancelJudge();
    this.#judgeError = undefined;
    this.#verdicts.clear();
    this.#status.hide();
    this.#render();
  }

  async openMine(file: FileState): Promise<void> {
    const uri = this.#session!.mineUri(file.path);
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
      const shown = await vscode.window.showTextDocument(this.#session!.aiUri(file.path), {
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
    this.#cancelJudge();
    this.#judgeError = undefined;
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
    const item = new vscode.TreeItem(this.#session!.mineUri(file.path));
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
    const uri = this.#session!.aiUri(file.path).toString();
    return vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === uri);
  }

  #compare(file: FileState): string {
    return renderComparison(file.path, file.blocks, file.mine, file.ai);
  }

  /** Blocks I still have to look at. A difference counts until it is judged equivalent. */
  #remaining(file: FileState): { todo: number; different: number } {
    const verdicts = this.#verdicts.get(this.#compare(file));
    return {
      todo: file.blocks.filter((b) => b.kind === "todo").length,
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
    if (this.#judging?.comparison !== comparison) this.#cancelJudge();
    const needsJudge = file?.blocks.some((b) => b.kind === "different") && !this.#verdicts.has(comparison!);
    if (needsJudge && !this.#judging && modelConfig().apiKey) this.#judgeSoon.schedule();
    this.#render();
  }

  // --- Semantic comparison ---

  #cancelJudge(): void {
    this.#judgeSoon.cancel();
    this.#judging?.abort.abort();
    this.#judging = undefined;
  }

  async #judge(): Promise<void> {
    const file = this.#file;
    if (!file) return;
    const comparison = this.#compare(file);
    const ids = file.blocks.flatMap((b, id) => (b.kind === "different" ? [id] : []));
    const run = { comparison, abort: new AbortController() };
    this.#judging = run;
    this.#judgeError = undefined;
    this.#renderStatus();
    try {
      const verdicts = await judge(modelConfig(), comparison, ids, run.abort.signal);
      if (this.#judging !== run) return;
      this.#verdicts.set(comparison, verdicts);
    } catch (error) {
      if (this.#judging !== run) return;
      if (!(error instanceof Anthropic.AnthropicError)) throw error;
      this.#judgeError = error.message;
    } finally {
      if (this.#judging === run) this.#judging = undefined;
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
    if (this.#judging) parts.push("$(sync~spin)");
    if (this.#judgeError) parts.push("$(error) compare failed");
    const hasKey = modelConfig().apiKey !== "";
    if (!hasKey) parts.push("$(key) set API key");
    this.#status.command = hasKey
      ? "codingCopilot.pickBranch"
      : { command: "workbench.action.openSettings", title: "Open Settings", arguments: ["codingCopilot.model"] };
    this.#status.text = parts.join(" ");
    this.#status.tooltip = this.#judgeError ?? this.#session.worktree.path;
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
      editor.setDecorations(this.#todoInMine, this.#isMine(editor) ? ranges("todo", "mine") : []);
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

  #watch(folder: string, onChange: (uri: vscode.Uri) => void): void {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(folder), "**/*"));
    watcher.onDidCreate(onChange);
    watcher.onDidChange(onChange);
    watcher.onDidDelete(onChange);
    this.#watchers.push(watcher);
  }

  dispose(): void {
    this.stop();
    for (const item of [this.#treeChanged, this.#diagnostics, this.#status, this.#todoInAi, this.#todoInMine, this.#differentInAi, this.#cursorInAi]) {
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
    vscode.commands.registerCommand("codingCopilot.refresh", () => copilot.refresh()),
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
