// Only the editor surface exercised by extension.test.ts.
import type { FileState } from "../src/session.ts";

const noop = () => {};
const disposable = { dispose: noop };
export class EventEmitter { fire = noop; dispose = noop; }
export class Uri {
  scheme = "file";
  fsPath: string;
  constructor(path: string) { this.fsPath = path; }
  static file(path: string) { return new Uri(path); }
  toString() { return this.fsPath; }
}
export class Range {}
export class RelativePattern {}
export class ThemeColor {}
export const StatusBarAlignment = {};
export const TextEditorRevealType = {};
export const OverviewRulerLane = {};

export function editor(path: string, text: string) {
  const document = {
    uri: Uri.file(path), text, getText() { return this.text; },
    lineCount: 1, lineAt: () => ({ range: { end: {} } }),
  };
  const decorations = new Map<object, string[]>();
  return {
    document, selection: { active: { line: 0 } }, revealRange: noop,
    setDecorations(type: object, options: { renderOptions?: { after: { contentText: string } } }[]) {
      decorations.set(type, options.flatMap((o) => o.renderOptions?.after.contentText ?? []));
    },
    hints: () => [...decorations.values()].flat(),
  };
}

type Editor = ReturnType<typeof editor>;
export const handlers = {
  commands: new Map<string, () => Promise<void>>(),
  activate: async (_editor: Editor) => {},
  change: (_event: { document: Editor["document"]; contentChanges: object[] }) => {},
  tree: { getChildren: (): FileState[] => [] },
};
export const commands = {
  registerCommand(id: string, action: () => Promise<void>) { handlers.commands.set(id, action); },
};
export const languages = {
  createDiagnosticCollection: () => ({ ...disposable, clear: noop, set: noop }),
};
export const window = {
  activeTextEditor: undefined as Editor | undefined,
  visibleTextEditors: [] as Editor[],
  registerTreeDataProvider(_id: string, tree: typeof handlers.tree) { handlers.tree = tree; },
  createOutputChannel: () => ({ ...disposable, info: noop, error: noop }),
  createTextEditorDecorationType: () => ({ ...disposable }),
  createStatusBarItem: () => ({ ...disposable, show: noop, hide: noop }),
  showQuickPick: (choices: object[]) => choices[0],
  onDidChangeActiveTextEditor(cb: typeof handlers.activate) { handlers.activate = cb; },
  onDidChangeVisibleTextEditors: noop,
  onDidChangeTextEditorSelection: noop,
};
export const workspace = {
  workspaceFolders: [] as { uri: Uri }[],
  textDocuments: [] as Editor["document"][],
  getConfiguration: () => ({ get: (key: string) => key === "baseUrl" ? "https://example.invalid" : "test" }),
  createFileSystemWatcher: () => ({ ...disposable, onDidCreate: noop, onDidChange: noop, onDidDelete: noop }),
  onDidChangeTextDocument(cb: typeof handlers.change) { handlers.change = cb; },
  onDidCloseTextDocument: noop,
  onDidChangeConfiguration: noop,
};
