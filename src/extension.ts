import { join } from "node:path";
import * as vscode from "vscode";
import { pairedLine, type Block } from "./blocks.ts";
import { gitDir, listBranches, pathToRoot } from "./git.ts";
import { ComparisonError, failureMessage, judge, renderComparison, type ModelConfig, type Verdict } from "./judge.ts";
import { Session, todoCount, type FileState } from "./session.ts";

const DIFF_DELAY_MS = 150;
const REFRESH_DELAY_MS = 500;
const JUDGE_DELAY_MS = 1500;
// Up to 0.35s per hunk with Haiku 5.5, so this covers a file with some 170 of them.
const COMPARISON_TIMEOUT_MS = 60_000;
// Read-only documents for a branch that has no files on disk, at /<branch>/<path>.
const COMMITTED_SCHEME = "coding-copilot";
const APPLY_BLOCK = "codingCopilot.applyBlock";
// Git stores refs in loose files, packed-refs or reftable. A linked worktree has its own HEAD.
// Directory removal can arrive as a single event for the parent.
const GIT_METADATA = "{HEAD,refs/heads/**,packed-refs,reftable/tables.list," +
  "worktrees,worktrees/*,worktrees/*/HEAD,worktrees/*/gitdir,worktrees/*/reftable/tables.list}";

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

/** Edits can still be waiting for a diff on my side or a disk refresh on theirs. */
function showsComparison(file: FileState, mine: vscode.TextDocument | undefined, theirs: vscode.TextDocument): boolean {
  return mine?.getText() === file.mineText && theirs.getText().replaceAll("\r\n", "\n") === file.theirsText.replaceAll("\r\n", "\n");
}

function applyTitle(file: FileState, { mine: { start, end } }: Block, deletion: boolean): string {
  // The empty line after a final newline does not count as a replaced line.
  const count = end - start - Number(end === file.mine.length && file.mineText.endsWith("\n"));
  if (deletion) {
    const lines = count === 1 ? `第 ${start + 1} 行` : `第 ${start + 1}-${start + count} 行, 共 ${count} 行`;
    return `应用 (删除编辑区${lines})`;
  }
  return file.mine.slice(start, end).some(Boolean) ? `应用 (替换你这侧 ${count} 行)` : "应用";
}

const lineDecoration = (background: string, ruler: string) =>
  vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor(background),
    overviewRulerColor: new vscode.ThemeColor(ruler),
    overviewRulerLane: vscode.OverviewRulerLane.Full,
  });

type Outcome =
  | { verdicts: Map<number, Verdict>; error?: never }
  | { error: string; verdicts?: never };

/** Only a scheduled or in-flight comparison can own a timer and a controller. */
interface Run {
  blocks: Block[];
  timer: NodeJS.Timeout;
  abort: AbortController;
  started?: number;
  path: string;
}

/** Where their side is read from. */
type Source = Pick<Session, "branch" | "worktree">;

class Copilot implements vscode.TreeDataProvider<FileState>, vscode.TextDocumentContentProvider, vscode.HoverProvider, vscode.Disposable {
  #session: Session | undefined;
  #current: string | undefined;
  #theirsColumn: vscode.ViewColumn | undefined;
  // Only a new pair or a selection change can request scrolling on the next cursor update.
  #revealFrom: vscode.TextEditor | undefined;
  #watchers: vscode.Disposable[] = [];
  #worktreeWatch: { path: string; watcher: vscode.Disposable } | undefined;

  #edits = new Map<string, { timer: NodeJS.Timeout; reason: vscode.TextDocumentChangeReason | undefined }>();
  // A block array belongs to one snapshot. Session preserves it across unchanged refreshes.
  #outcomes = new WeakMap<Block[], Outcome>();
  #run: Run | undefined;
  #applySnapshot: Pick<FileState, "blocks" | "mineText" | "theirsText"> | undefined;
  #applyRevision = 0;

  readonly #log = vscode.window.createOutputChannel("Coding Copilot", { log: true });
  readonly #stateChanged = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.#stateChanged.event;
  readonly #committedChanged = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.#committedChanged.event;
  readonly #diagnostics = vscode.languages.createDiagnosticCollection("codingCopilot");
  readonly #status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left);
  readonly #todoInTheirs = lineDecoration("diffEditor.insertedLineBackground", "editorOverviewRuler.addedForeground");
  readonly #todoInMine = lineDecoration("diffEditor.removedLineBackground", "editorOverviewRuler.deletedForeground");
  readonly #differentInTheirs = lineDecoration("editor.findMatchHighlightBackground", "editorOverviewRuler.warningForeground");
  readonly #hintInMine = vscode.window.createTextEditorDecorationType({});
  readonly #pairedLine = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    border: "1px solid",
    borderColor: new vscode.ThemeColor("focusBorder"),
  });

  #refreshTimer: NodeJS.Timeout | undefined;

  #scheduleRefresh(): void {
    clearTimeout(this.#refreshTimer);
    this.#refreshTimer = setTimeout(() => void this.refresh(), REFRESH_DELAY_MS);
  }

  // --- Commands ---

  async pickBranch(): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      void vscode.window.showInformationMessage("Open a folder first.");
      return;
    }
    const root = join(folder.uri.fsPath, await pathToRoot(folder.uri.fsPath));
    const branches = (await listBranches(root)).filter(({ current }) => !current);
    if (branches.length === 0) {
      void vscode.window.showInformationMessage("No other branch to compare with.");
      return;
    }
    const picked = await vscode.window.showQuickPick(
      branches.map(({ name, worktree }) => ({ label: name, description: worktree ?? "committed changes only" })),
      { placeHolder: "Select a branch to compare with" },
    );
    if (picked) await this.follow(root, picked.label);
  }

  async follow(root: string, branch: string): Promise<void> {
    this.#reset();
    const session = new Session(root, branch);
    this.#session = session;
    this.#log.info(`following ${branch}`);
    const shared = await gitDir(root);
    if (this.#session !== session) return;
    this.#watchers = [
      this.#watch(shared, () => this.#scheduleRefresh(), GIT_METADATA),
      this.#watch(root, (uri) => {
        if (session.fileAt(uri)) this.#scheduleRefresh();
      }),
    ];
    this.#status.show();
    await this.refresh();
  }

  async refresh(): Promise<void> {
    const session = this.#session;
    if (!session) return;
    const previousWorktree = session.worktree;
    let result;
    try {
      result = await session.refresh(openText, (path) => {
        if (this.#session !== session || this.#worktreeWatch?.path === path) return;
        this.#worktreeWatch?.watcher.dispose();
        this.#worktreeWatch = path === undefined
          ? undefined
          : { path, watcher: this.#watch(path, () => this.#scheduleRefresh()) };
      });
    } catch (error) {
      if (!(error instanceof Error && "cmd" in error)) throw error;
      if (this.#session !== session) return;
      this.#log.error(error);
      void vscode.window.showWarningMessage(`Coding Copilot could not refresh. ${error.message}`);
      return;
    }
    if (this.#session !== session || result === "superseded") return;
    if (result === "deleted") {
      await this.stop();
      void vscode.window.showInformationMessage(`Stopped following ${session.branch}. The branch no longer exists.`);
      return;
    }
    for (const { uri } of vscode.workspace.textDocuments) {
      if (uri.scheme === COMMITTED_SCHEME) this.#committedChanged.fire(uri);
    }
    if (this.#current && !session.files.has(this.#current)) this.#current = undefined;
    if (!this.#current) await this.activate(vscode.window.activeTextEditor);
    else if (previousWorktree !== session.worktree) {
      // Nobody asked for a pane here, so only replace the outdated one, and only where it is still visible.
      const outdated = this.#theirsEditor({ branch: session.branch, worktree: previousWorktree });
      if (outdated?.viewColumn && this.#file?.theirsExists) await this.#showTheirs(session, this.#current, outdated.viewColumn);
    }
    if (this.#session !== session) return;
    this.#changed();
    await this.#closeStalePreviews();
  }

  /** Unlike a refresh caused by file events, this also retries a failed or incomplete comparison. */
  async retry(): Promise<void> {
    const file = this.#file;
    if (file) {
      const verdicts = this.#outcomes.get(file.blocks)?.verdicts;
      const incomplete = file.blocks.some((b, id) => b.kind === "different" && !verdicts?.has(id));
      if (incomplete) this.#outcomes.delete(file.blocks);
    }
    this.#cancelRun();
    this.#render();
    await this.refresh();
  }

  async stop(): Promise<void> {
    this.#reset();
    await this.#closeStalePreviews();
  }

  #reset(): void {
    this.#session = undefined;
    this.#current = undefined;
    this.#applySnapshot = undefined;
    this.#theirsColumn = undefined;
    this.#watchers.forEach((watcher) => watcher.dispose());
    this.#watchers = [];
    this.#worktreeWatch?.watcher.dispose();
    this.#worktreeWatch = undefined;
    this.#edits.forEach(({ timer }) => clearTimeout(timer));
    this.#edits.clear();
    clearTimeout(this.#refreshTimer);
    this.#cancelRun();
    this.#outcomes = new WeakMap();
    this.#status.hide();
    this.#render();
  }

  async openMine(path: string): Promise<void> {
    const session = this.#session;
    const file = session?.files.get(path);
    if (!session || !file) return;
    const uri = vscode.Uri.file(join(session.root, path));
    // An untitled document with a path gets created there on first save.
    const target = file.mineExists ? uri : uri.with({ scheme: "untitled" });
    // Clicking from their pane must not replace it.
    const viewColumn =
      this.#theirsColumn !== undefined && vscode.window.tabGroups.activeTabGroup.viewColumn === this.#theirsColumn
        ? vscode.ViewColumn.One
        : vscode.ViewColumn.Active;
    const editor = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(target), { viewColumn });
    // No editor event follows if my file was active already, but their pane may have been closed.
    await this.activate(editor);
  }

  // --- Editor events ---

  async activate(editor: vscode.TextEditor | undefined): Promise<void> {
    const session = this.#session;
    if (!session) return;
    const file = editor && session.fileAt(editor.document.uri);
    if (!editor || !file) return this.#syncCursor();
    const opening = this.#current !== file.path;
    this.#current = file.path;
    if (!this.#edits.has(file.path)) session.updateMine(file, editor.document.getText());
    const existing = this.#theirsEditor();
    if (opening && existing) this.#revealFrom = editor;
    this.#changed();
    if (existing) this.#theirsColumn = existing.viewColumn;
    else if (file.theirsExists) {
      const paneIsOpen = vscode.window.tabGroups.all.some((group) => group.viewColumn === this.#theirsColumn);
      const viewColumn =
        paneIsOpen && this.#theirsColumn !== editor.viewColumn ? this.#theirsColumn! : vscode.ViewColumn.Beside;
      await this.#showTheirs(session, file.path, viewColumn);
    }
  }

  async #showTheirs(session: Session, path: string, viewColumn: vscode.ViewColumn): Promise<void> {
    const shown = await vscode.window.showTextDocument(this.#theirsUri(session, path), {
      viewColumn,
      preserveFocus: true,
      preview: true,
    });
    if (this.#session !== session || this.#current !== path) return;
    this.#theirsColumn = shown.viewColumn;
    this.#revealFrom = this.#mineEditor();
    this.editorsChanged();
  }

  edited({ document, contentChanges, reason }: vscode.TextDocumentChangeEvent): void {
    if (!contentChanges.length) return;
    // Their pane catches up with new commits only after the refresh that already decorated it.
    if (document.uri.scheme === COMMITTED_SCHEME) this.editorsChanged();
    const session = this.#session;
    const path = session?.fileAt(document.uri)?.path;
    if (!session || !path) return;
    const previous = this.#edits.get(path);
    clearTimeout(previous?.timer);
    const timer = setTimeout(() => {
      this.#edits.delete(path);
      const file = session.files.get(path);
      if (!file || document.isClosed) return;
      session.updateMine(file, document.getText());
      this.#changed(path === this.#current ? JUDGE_DELAY_MS - DIFF_DELAY_MS : JUDGE_DELAY_MS);
    }, DIFF_DELAY_MS);
    this.#edits.set(path, { timer, reason });
    // Cancel immediately, including when typing never pauses long enough for a diff.
    if (!previous) this.#changed();
  }

  closed(document: vscode.TextDocument): void {
    const path = this.#session?.fileAt(document.uri)?.path;
    if (!path) return;
    clearTimeout(this.#edits.get(path)?.timer);
    this.#edits.delete(path);
    if (path === this.#current) {
      this.#current = undefined;
      this.#changed();
    }
    this.#scheduleRefresh();
  }

  cursorMoved({ textEditor, kind }: vscode.TextEditorSelectionChangeEvent): void {
    if (!this.#current) return;
    // Paste and backspace can lack a selection kind. Undo/redo can even leave the document clean.
    const edit = this.#isMine(textEditor) && this.#edits.get(this.#current);
    if (kind !== undefined || (edit && (textEditor.document.isDirty || edit.reason !== undefined))) {
      this.#revealFrom = textEditor;
    } else if (this.#revealFrom === textEditor) {
      this.#revealFrom = undefined;
    }
    // The selection can arrive first. In that case, wait for the pane to become active.
    if (textEditor === vscode.window.activeTextEditor) this.#syncCursor();
  }

  /** Verdicts of another model or a failed setup no longer count. */
  modelChanged(): void {
    this.#cancelRun();
    this.#outcomes = new WeakMap();
    this.#changed();
  }

  editorsChanged(): void {
    if (this.#current && !this.#mineEditor()) {
      this.#current = undefined;
      this.#changed();
      return;
    }
    this.#decorate();
    this.#syncCursor();
  }

  /** Their side as of the last refresh, so its lines always match the blocks. */
  provideTextDocumentContent(uri: vscode.Uri): string | undefined {
    const session = this.#session;
    if (!session || session.worktree !== undefined) return undefined;
    const prefix = `/${session.branch}/`;
    if (!uri.path.startsWith(prefix)) return undefined;
    const file = session.files.get(uri.path.slice(prefix.length));
    return file?.theirsExists ? file.theirsText : undefined;
  }

  // Returning undefined from the provider leaves the previous contents in an open document.
  async #closeStalePreviews(): Promise<void> {
    const stale = vscode.window.tabGroups.all.flatMap((group) => group.tabs).filter(({ input }) =>
      input instanceof vscode.TabInputText && input.uri.scheme === COMMITTED_SCHEME &&
      this.provideTextDocumentContent(input.uri) === undefined
    );
    if (stale.length) await vscode.window.tabGroups.close(stale, true);
  }

  // --- Applying their side ---

  // A command URI cannot carry block identity. Whitespace edits can even reuse the same blocks.
  #matchesSnapshot({ blocks, mineText, theirsText }: FileState): boolean {
    const last = this.#applySnapshot;
    return last?.blocks === blocks && last.mineText === mineText && last.theirsText === theirsText;
  }

  provideHover(document: vscode.TextDocument, { line }: vscode.Position): vscode.Hover | undefined {
    const file = this.#file;
    if (!file || document !== this.#theirsEditor()?.document) return;
    // Two deletions can share the same surviving line. Keep their original block indices.
    const changes = [];
    for (const [index, block] of file.blocks.entries()) {
      const { start, end } = block.theirs;
      if (block.kind === "same" || line < start - 1 || line > end) continue;
      const deletion = !file.theirs.slice(start, end).some(Boolean);
      // Gaps include the surrounding blanks. The next match is nonblank, as is the previous one at EOF.
      const anchor = end < file.theirs.length ? end : Math.max(0, start - 1);
      if (deletion ? line === anchor : start <= line && line < end) {
        changes.push({ index, title: applyTitle(file, block, deletion) });
      }
    }
    if (!changes.length || !showsComparison(file, this.#mineEditor()?.document, document)) return;

    if (!this.#matchesSnapshot(file)) {
      const { blocks, mineText, theirsText } = file;
      this.#applySnapshot = { blocks, mineText, theirsText };
      this.#applyRevision++;
    }
    const links = changes.map(({ index, title }) => {
      const args = encodeURIComponent(JSON.stringify([this.#applyRevision, index]));
      const link = new vscode.MarkdownString(`[${title}](command:${APPLY_BLOCK}?${args})`);
      link.isTrusted = { enabledCommands: [APPLY_BLOCK] };
      return link;
    });
    return new vscode.Hover(links);
  }

  async applyBlock(revision: number, index: number): Promise<void> {
    const session = this.#session;
    const file = this.#file;
    const editor = this.#mineEditor();
    const pane = this.#theirsEditor();
    if (!session || !file || !editor || !pane || revision !== this.#applyRevision || !this.#matchesSnapshot(file)) return;
    const { document } = editor;
    const block = file.blocks[index];
    if (!Number.isInteger(index) || !block || block.kind === "same" || !showsComparison(file, document, pane.document)) return;

    const { start, end } = block.mine;
    const theirs = file.theirsText.split(/\r?\n/).slice(block.theirs.start, block.theirs.end);
    // Lines are replaced with the line break after them. My last line has none, so there it is the one before.
    const atEnd = end === document.lineCount;
    const range = atEnd && start > 0
      ? new vscode.Range(start - 1, Number.MAX_SAFE_INTEGER, end, 0)
      : new vscode.Range(start, 0, end, 0);
    const lines = !atEnd ? [...theirs, ""] : start > 0 ? ["", ...theirs] : theirs;
    if (!(await editor.edit((builder) => builder.replace(document.validateRange(range), lines.join("\n"))))) return;

    // Invalidate the old hover links even if the next hover precedes the delayed diff.
    session.updateMine(file, document.getText());
    const last = Math.min(start + Math.max(theirs.length - 1, 0), document.lineCount - 1);
    const cursor = document.lineAt(last).range.end;
    // Give focus back to my file so undo reaches the edit.
    await vscode.window.showTextDocument(document, { viewColumn: editor.viewColumn, selection: new vscode.Range(cursor, cursor) });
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
    item.description = [folder, todo && `${todo} todo`, different && `${different} diff`, !file.theirsExists && "deleted in branch"]
      .filter(Boolean)
      .join(" · ");
    item.command = { command: "codingCopilot.openFile", title: "Open", arguments: [file.path] };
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

  #theirsUri({ branch, worktree }: Source, path: string): vscode.Uri {
    return worktree === undefined
      ? vscode.Uri.from({ scheme: COMMITTED_SCHEME, path: `/${branch}/${path}` })
      : vscode.Uri.file(join(worktree, path));
  }

  #theirsEditor(source: Source | undefined = this.#session): vscode.TextEditor | undefined {
    if (!source || this.#current === undefined) return undefined;
    const uri = this.#theirsUri(source, this.#current).toString();
    const active = vscode.window.activeTextEditor;
    if (active?.document.uri.toString() === uri) return active;
    return vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === uri);
  }

  #outcome(file: FileState): Outcome | undefined {
    return this.#edits.has(file.path) ? undefined : this.#outcomes.get(file.blocks);
  }

  /** Blocks I still have to look at. A difference counts until it is judged equivalent. */
  #remaining(file: FileState): { todo: number; different: number } {
    const verdicts = this.#outcome(file)?.verdicts;
    return {
      todo: todoCount(file),
      different: file.blocks.filter((b, id) => b.kind === "different" && !verdicts?.get(id)?.equivalent).length,
    };
  }

  #changed(delay = JUDGE_DELAY_MS): void {
    const file = this.#file;
    const ready = file && !this.#edits.has(file.path);
    if (!ready || this.#run?.blocks !== file.blocks) this.#cancelRun();
    if (
      ready && !this.#run && !this.#outcomes.has(file.blocks) &&
      file.blocks.some((b) => b.kind === "different") && modelConfig().apiKey
    ) {
      const run: Run = {
        path: file.path,
        blocks: file.blocks,
        timer: setTimeout(() => void this.#judge(file, run), delay),
        abort: new AbortController(),
      };
      this.#run = run;
    }
    this.#render();
  }

  // --- Semantic comparison ---

  #cancelRun(): void {
    const run = this.#run;
    if (!run) return;
    this.#run = undefined;
    clearTimeout(run.timer);
    run.abort.abort();
    if (run.started !== undefined) this.#log.info(`${run.path}: cancelled after ${Date.now() - run.started}ms`);
  }

  async #judge(file: FileState, run: Run): Promise<void> {
    run.started = Date.now();
    const { signal } = run.abort;
    const config = modelConfig();
    let outcome: Outcome | undefined;
    try {
      const ids = run.blocks.flatMap((b, id) => (b.kind === "different" ? [id] : []));
      const comparison = renderComparison(file.path, run.blocks, file.mine, file.theirs);
      this.#log.info(`${run.path}: comparing ${ids.length} hunks`);
      // End the wait independently of whether the underlying fetch honours abort.
      const interrupted = new Promise<never>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      run.timer = setTimeout(() => {
        run.abort.abort(new ComparisonError(`比对超时 (${COMPARISON_TIMEOUT_MS / 1000}s), 请点 Refresh 重试`));
      }, COMPARISON_TIMEOUT_MS);
      const verdicts = await Promise.race([interrupted, judge(config, comparison, ids, signal)]);
      outcome = { verdicts };
    } catch (error) {
      if (signal.aborted && error === signal.reason && this.#run !== run) return;
      outcome = { error: failureMessage(error, config.apiKey) };
    } finally {
      clearTimeout(run.timer);
      if (this.#run === run) {
        this.#run = undefined;
        // An unexpected exception still propagates, but must not strand the UI in "comparing".
        const result = outcome ?? { error: "比对异常中断, 请检查扩展宿主日志" };
        this.#outcomes.set(run.blocks, result);
        const ms = Date.now() - run.started;
        if (result.error) this.#log.error(`${run.path}: failed after ${ms}ms. ${result.error}`);
        else this.#log.info(`${run.path}: done in ${ms}ms, ${result.verdicts!.size} verdicts`);
        this.#render();
      }
    }
  }

  // --- Rendering ---

  #render(): void {
    this.#stateChanged.fire();
    this.#renderStatus();
    this.#renderDiagnostics();
    this.#decorate();
    this.#syncCursor();
  }

  #renderStatus(): void {
    if (!this.#session) return;
    const parts = [`$(git-branch) ${this.#session.branch}`];
    const file = this.#file;
    if (file) {
      const { todo, different } = this.#remaining(file);
      parts.push(todo + different === 0 ? "$(check)" : `${todo} todo, ${different} diff`);
    }
    const error = file && this.#outcome(file)?.error;
    if (this.#run) parts.push("$(sync~spin)");
    if (error) parts.push("$(error) compare failed");
    const hasKey = modelConfig().apiKey !== "";
    if (!hasKey) parts.push("$(key) set API key");
    this.#status.command = hasKey
      ? "codingCopilot.pickBranch"
      : { command: "workbench.action.openSettings", title: "Open Settings", arguments: ["codingCopilot.model"] };
    this.#status.text = parts.join(" ");
    this.#status.tooltip = error ?? this.#session.worktree ?? "committed changes only";
  }

  #renderDiagnostics(): void {
    this.#diagnostics.clear();
    const file = this.#file;
    const document = this.#mineEditor()?.document;
    if (!file || !document) return;
    const verdicts = this.#outcome(file)?.verdicts;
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
    if (this.#edits.has(file.path)) return [];
    const outcome = this.#outcome(file);
    if (!outcome && !this.#run && modelConfig().apiKey) return [];
    const hint = (id: number): { text: string; color: string } => {
      const verdict = outcome?.verdicts?.get(id);
      if (verdict?.equivalent) return { text: "✓ 逻辑一致", color: "editorCodeLens.foreground" };
      if (verdict) return { text: `✗ ${verdict.difference}`, color: "editorWarning.foreground" };
      if (!modelConfig().apiKey) return { text: "未设置 API key, 无法比对", color: "editorWarning.foreground" };
      if (outcome?.error) return { text: `比对失败: ${outcome.error}`, color: "editorError.foreground" };
      if (outcome) return { text: "模型漏判了这一处, 请点 Refresh 重试", color: "editorWarning.foreground" };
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
    const verdicts = file && this.#outcome(file)?.verdicts;
    const ranges = (kind: Block["kind"], side: "mine" | "theirs") =>
      (file?.blocks ?? []).flatMap((block, id) => {
        const { start, end } = block[side];
        const resolved = block.kind === "different" && verdicts?.get(id)?.equivalent;
        return block.kind === kind && !resolved && end > start ? [new vscode.Range(start, 0, end - 1, 0)] : [];
      });
    const theirs = this.#theirsEditor();
    for (const editor of vscode.window.visibleTextEditors) {
      const isMine = this.#isMine(editor);
      editor.setDecorations(this.#todoInMine, isMine ? ranges("todo", "mine") : []);
      editor.setDecorations(this.#hintInMine, isMine ? this.#hints(file!, editor.document) : []);
      editor.setDecorations(this.#todoInTheirs, editor === theirs ? ranges("todo", "theirs") : []);
      editor.setDecorations(this.#differentInTheirs, editor === theirs ? ranges("different", "theirs") : []);
    }
  }

  #syncCursor(): void {
    const file = this.#file;
    const source = vscode.window.activeTextEditor;
    // Never map the new cursor through the old blocks. Keep only the active pane's pending move.
    if (file && this.#edits.has(file.path)) {
      if (this.#revealFrom !== source) this.#revealFrom = undefined;
      return;
    }
    const reveal = source === this.#revealFrom;
    this.#revealFrom = undefined;
    const mine = this.#mineEditor();
    const theirs = this.#theirsEditor();
    const target = source && (source === mine ? theirs : source === theirs ? mine : undefined);
    for (const editor of vscode.window.visibleTextEditors) {
      if (editor !== target) editor.setDecorations(this.#pairedLine, []);
    }
    if (!file || !source || !target) return;
    const line = pairedLine(file.blocks, source === mine ? "mine" : "theirs", source.selection.active.line);
    const range = new vscode.Range(line, 0, line, 0);
    target.setDecorations(this.#pairedLine, [range]);
    if (reveal) target.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }

  #watch(folder: string, onChange: (uri: vscode.Uri) => void, pattern = "**/*"): vscode.Disposable {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(folder), pattern));
    watcher.onDidCreate(onChange);
    watcher.onDidChange(onChange);
    watcher.onDidDelete(onChange);
    return watcher;
  }

  dispose(): void {
    this.#reset();
    for (const item of [this.#log, this.#stateChanged, this.#committedChanged, this.#diagnostics, this.#status, this.#todoInTheirs, this.#todoInMine, this.#differentInTheirs, this.#hintInMine, this.#pairedLine]) {
      item.dispose();
    }
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const copilot = new Copilot();
  context.subscriptions.push(
    copilot,
    vscode.window.registerTreeDataProvider("codingCopilot.files", copilot),
    vscode.workspace.registerTextDocumentContentProvider(COMMITTED_SCHEME, copilot),
    vscode.languages.registerHoverProvider([{ scheme: "file" }, { scheme: COMMITTED_SCHEME }], copilot),
    vscode.commands.registerCommand("codingCopilot.pickBranch", () => copilot.pickBranch()),
    vscode.commands.registerCommand("codingCopilot.refresh", () => copilot.retry()),
    vscode.commands.registerCommand("codingCopilot.stop", () => copilot.stop()),
    vscode.commands.registerCommand("codingCopilot.openFile", (path: string) => copilot.openMine(path)),
    vscode.commands.registerCommand(APPLY_BLOCK, (revision: number, index: number) => copilot.applyBlock(revision, index)),
    vscode.window.onDidChangeActiveTextEditor((editor) => copilot.activate(editor)),
    vscode.window.onDidChangeVisibleTextEditors(() => copilot.editorsChanged()),
    vscode.window.onDidChangeTextEditorSelection((event) => copilot.cursorMoved(event)),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("codingCopilot.model")) copilot.modelChanged();
    }),
    vscode.workspace.onDidChangeTextDocument((event) => copilot.edited(event)),
    vscode.workspace.onDidCloseTextDocument((document) => copilot.closed(document)),
  );
}
