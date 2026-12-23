// Only the editor surface exercised by extension.test.ts.
import { matchesGlob, relative } from "node:path";
import type { FileState } from "../src/session.ts";

const noop = () => {};
const disposable = { dispose: noop };
export class EventEmitter<T> {
  listeners = new Set<(value: T) => void>();
  event = (listener: (value: T) => void) => {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  };
  fire(value: T) { for (const listener of this.listeners) listener(value); }
  dispose() { this.listeners.clear(); }
}
export class Uri {
  scheme: string;
  path: string;
  fsPath: string;
  constructor(scheme: string, path: string) { this.scheme = scheme; this.path = this.fsPath = path; }
  static file(path: string) { return new Uri("file", path); }
  static from({ scheme, path }: { scheme: string; path: string }) { return new Uri(scheme, path); }
  toString() { return `${this.scheme}:${this.path}`; }
}
interface Position { line: number; character: number }
export class Range {
  start: Position;
  end: Position;
  constructor(...args: [Position, Position] | [number, number, number, number]) {
    [this.start, this.end] = args.length === 2
      ? args
      : [{ line: args[0], character: args[1] }, { line: args[2], character: args[3] }];
  }
}
export class MarkdownString {
  value: string;
  isTrusted?: { enabledCommands: string[] };
  constructor(value: string) { this.value = value; }
}
export class Hover {
  contents: MarkdownString[];
  constructor(links: MarkdownString[]) { this.contents = links; }
}
export class TabInputText {
  uri: Uri;
  constructor(uri: Uri) { this.uri = uri; }
}
export class RelativePattern {
  baseUri: Uri;
  pattern: string;
  constructor(baseUri: Uri, pattern: string) { this.baseUri = baseUri; this.pattern = pattern; }
}
const watchers = new Map<RelativePattern, EventEmitter<Uri>>();
export function changedOnDisk(path: string): void {
  for (const [{ baseUri, pattern }, event] of watchers) {
    if (matchesGlob(relative(baseUri.fsPath, path), pattern)) event.fire(Uri.file(path));
  }
}
export class ThemeColor {}
export const StatusBarAlignment = {};
export const ViewColumn = { Active: -1, Beside: -2, One: 1 };
export const TextEditorRevealType = {};
export const TextEditorSelectionChangeKind = { Keyboard: 1, Mouse: 2, Command: 3 };
export const TextDocumentChangeReason = { Undo: 1, Redo: 2 };
export const OverviewRulerLane = {};

export function editor(path: string | Uri, text: string, viewColumn = 1) {
  const document = {
    isDirty: false,
    uri: typeof path === "string" ? Uri.file(path) : path, text, getText() { return this.text; },
    get lineCount() { return this.text.split("\n").length; },
    lineAt(line: number) {
      const length = this.text.split("\n")[line]!.length;
      return { range: new Range(line, 0, line, length) };
    },
    validateRange({ start, end }: Range) {
      const clamp = ({ line, character }: Position) => {
        const last = this.lineAt(Math.min(line, this.lineCount - 1)).range.end;
        return line > last.line ? last : { line, character: Math.min(character, last.character) };
      };
      return new Range(clamp(start), clamp(end));
    },
  };
  const decorations = new Map<object, string[]>();
  return {
    document, viewColumn, selection: { active: { line: 0, character: 0 } },
    revealed: [] as number[],
    outlined: [] as number[],
    revealRange(range: Range) { this.revealed.push(range.start.line); },
    async edit(callback: (builder: { replace: (range: Range, text: string) => void }) => void) {
      callback({
        replace({ start, end }, text) {
          const lines = document.text.split("\n");
          const before = [...lines.slice(0, start.line), lines[start.line]!.slice(0, start.character)].join("\n");
          const after = [lines[end.line]!.slice(end.character), ...lines.slice(end.line + 1)].join("\n");
          document.text = before + text + after;
        },
      });
      handlers.change({ document, contentChanges: [{}] });
      return true;
    },
    setDecorations(type: { border?: string }, options: (Range | { renderOptions: { after: { contentText: string } } })[]) {
      if (type.border) this.outlined = options.flatMap((o) => o instanceof Range ? o.start.line : []);
      decorations.set(type, options.flatMap((o) => o instanceof Range ? [] : o.renderOptions.after.contentText));
    },
    hints: () => [...decorations.values()].flat(),
  };
}

type Editor = ReturnType<typeof editor>;
type Tab = { input: TabInputText };
export const handlers = {
  commands: new Map<string, (...args: unknown[]) => Promise<void>>(),
  activate: async (_editor: Editor) => {},
  selection: (_event: { textEditor: Editor; kind: number | undefined }) => {},
  change: (_event: { document: Editor["document"]; contentChanges: object[]; reason?: number }) => {},
  tree: { getChildren: (): FileState[] => [] },
  committed: { provideTextDocumentContent: (_uri: Uri): string | undefined => undefined },
  hover: { provideHover: (_document: Editor["document"], _position: Position): Hover | undefined => undefined },
};
export const commands = {
  registerCommand(id: string, action: (...args: unknown[]) => Promise<void>) { handlers.commands.set(id, action); },
};
export const languages = {
  createDiagnosticCollection: () => ({ ...disposable, clear: noop, set: noop }),
  registerHoverProvider(_selector: object, provider: typeof handlers.hover) { handlers.hover = provider; },
};
export const window = {
  activeTextEditor: undefined as Editor | undefined,
  visibleTextEditors: [] as Editor[],
  registerTreeDataProvider(_id: string, tree: typeof handlers.tree) { handlers.tree = tree; },
  createOutputChannel: () => ({ ...disposable, info: noop, error: noop }),
  createTextEditorDecorationType: (options: object) => ({ ...disposable, ...options }),
  createStatusBarItem: () => ({ ...disposable, show: noop, hide: noop }),
  showQuickPick: (choices: object[]) => choices[0],
  showInformationMessage: noop,
  showTextDocument: async (target: Uri | { uri: Uri }, options: { viewColumn: number; preserveFocus?: boolean; selection?: Range }) => {
    const uri = "uri" in target ? target.uri : target;
    const active = window.activeTextEditor?.viewColumn ?? 1;
    const column = { [ViewColumn.Active]: active, [ViewColumn.Beside]: active + 1 }[options.viewColumn] ?? options.viewColumn;
    const open = window.visibleTextEditors.find((e) => e.viewColumn === column && String(e.document.uri) === String(uri));
    if (open) {
      if (options.selection) open.selection = { active: options.selection.end };
      if (!options.preserveFocus) window.activeTextEditor = open;
      return open;
    }
    const text = uri.scheme === "file" ? "" : handlers.committed.provideTextDocumentContent(uri);
    if (text === undefined) throw new Error(`Missing document ${uri}`);
    const shown = editor(uri, text, column);
    if (!options.preserveFocus || window.activeTextEditor?.viewColumn === column) window.activeTextEditor = shown;
    window.visibleTextEditors = window.visibleTextEditors.filter((e) => e.viewColumn !== column);
    window.visibleTextEditors.push(shown);
    workspace.textDocuments.push(shown.document);
    return shown;
  },
  tabGroups: {
    get activeTabGroup() { return { viewColumn: window.activeTextEditor?.viewColumn ?? 1 }; },
    get all(): { viewColumn: number; tabs: Tab[] }[] {
      return window.visibleTextEditors.map(({ viewColumn, document }) => ({
        viewColumn, tabs: [{ input: new TabInputText(document.uri) }],
      }));
    },
    async close(tabs: Tab[], _preserveFocus: boolean) {
      const closed = new Set(tabs.map(({ input }) => input.uri));
      window.visibleTextEditors = window.visibleTextEditors.filter((e) => !closed.has(e.document.uri));
      workspace.textDocuments = workspace.textDocuments.filter((doc) => !closed.has(doc.uri));
      if (window.activeTextEditor && closed.has(window.activeTextEditor.document.uri)) {
        window.activeTextEditor = window.visibleTextEditors[0];
      }
      return true;
    },
  },
  onDidChangeActiveTextEditor(cb: typeof handlers.activate) { handlers.activate = cb; },
  onDidChangeVisibleTextEditors: noop,
  onDidChangeTextEditorSelection(cb: typeof handlers.selection) { handlers.selection = cb; },
};
export const workspace = {
  workspaceFolders: [] as { uri: Uri }[],
  textDocuments: [] as Editor["document"][],
  openTextDocument: async (uri: Uri) => ({ uri }),
  getConfiguration: () => ({ get: (key: string) => key === "baseUrl" ? "https://example.invalid" : "test" }),
  registerTextDocumentContentProvider(_scheme: string, provider: typeof handlers.committed & { onDidChange: EventEmitter<Uri>["event"] }) {
    handlers.committed = provider;
    return provider.onDidChange((uri) => {
      const doc = workspace.textDocuments.find((doc) => doc.uri === uri);
      const text = provider.provideTextDocumentContent(uri);
      if (doc && text !== undefined && doc.text !== text) {
        doc.text = text;
        handlers.change({ document: doc, contentChanges: [{}] });
      }
    });
  },
  createFileSystemWatcher(pattern: RelativePattern) {
    const event = new EventEmitter<Uri>();
    watchers.set(pattern, event);
    return { onDidCreate: noop, onDidChange: event.event, onDidDelete: noop, dispose: () => watchers.delete(pattern) };
  },
  onDidChangeTextDocument(cb: typeof handlers.change) { handlers.change = cb; },
  onDidCloseTextDocument: noop,
  onDidChangeConfiguration: noop,
};
