import { join, relative, sep } from "node:path";
import * as vscode from "vscode";
import { compareWith, splitLines, type Block } from "./blocks.ts";
import { changesSince, mergeBase, readAtCommit, readContent, type Worktree } from "./git.ts";

export interface FileState {
  path: string;
  compare: (mine: string[]) => Block[];
  ai: string[];
  aiExists: boolean;
  mine: string[];
  mineExists: boolean;
  blocks: Block[];
}

/** One AI worktree compared against my workspace. */
export class Session {
  files = new Map<string, FileState>();
  readonly root: string;
  readonly worktree: Worktree;
  #refreshId = 0;
  #baseTexts = new Map<string, Promise<string>>();

  constructor(root: string, worktree: Worktree) {
    this.root = root;
    this.worktree = worktree;
  }

  mineUri(path: string): vscode.Uri {
    return vscode.Uri.file(join(this.root, path));
  }

  aiUri(path: string): vscode.Uri {
    return vscode.Uri.file(join(this.worktree.path, path));
  }

  /** The changed file a URI of mine refers to. `untitled` covers new files not saved yet. */
  fileAt(uri: vscode.Uri): FileState | undefined {
    if (uri.scheme !== "file" && uri.scheme !== "untitled") return undefined;
    return this.files.get(relative(this.root, uri.fsPath).split(sep).join("/"));
  }

  /** Reloads everything. Returns false if a newer refresh superseded this one. */
  async refresh(): Promise<boolean> {
    const id = ++this.#refreshId;
    const base = await mergeBase(this.root, this.worktree.branch);
    const changes = await changesSince(this.worktree.path, base);
    const loaded = await Promise.all(
      changes.map(async ({ path, inBase }) => {
        const [ai, mine, baseText] = await Promise.all([
          readContent(this.aiUri(path).fsPath),
          readContent(this.mineUri(path).fsPath),
          inBase ? this.#baseText(base, path) : "",
        ]);
        return { path, ai, mine, baseText };
      }),
    );
    if (id !== this.#refreshId) return false;

    this.files = new Map();
    for (const { path, ai, mine, baseText } of loaded) {
      if (ai.kind === "unsupported" || mine.kind === "unsupported" || baseText.includes("\0")) continue;
      const mineText = this.#openText(path) ?? (mine.kind === "text" ? mine.text : "");
      const aiLines = splitLines(ai.kind === "text" ? ai.text : "");
      const file: FileState = {
        path,
        compare: compareWith(splitLines(baseText), aiLines),
        ai: aiLines,
        aiExists: ai.kind === "text",
        mine: [],
        mineExists: mine.kind === "text",
        blocks: [],
      };
      this.updateMine(file, mineText);
      this.files.set(path, file);
    }
    return true;
  }

  updateMine(file: FileState, text: string): void {
    file.mine = splitLines(text);
    file.blocks = file.compare(file.mine);
  }

  /** Unsaved editor content wins over what is on disk. */
  #openText(path: string): string | undefined {
    const { fsPath } = this.mineUri(path);
    return vscode.workspace.textDocuments
      .find((doc) => (doc.uri.scheme === "file" || doc.uri.scheme === "untitled") && doc.uri.fsPath === fsPath)
      ?.getText();
  }

  #baseText(base: string, path: string): Promise<string> {
    const key = `${base}:${path}`;
    let text = this.#baseTexts.get(key);
    if (!text) {
      text = readAtCommit(this.root, base, path);
      this.#baseTexts.set(key, text);
    }
    return text;
  }
}
