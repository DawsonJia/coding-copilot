import { join, relative, sep } from "node:path";
import { compareWith, splitLines, type Block } from "./blocks.ts";
import { changesSince, mergeBase, onSelectedBranch, readAtCommit, readContent, type Change, type Worktree } from "./git.ts";

const READ_CONCURRENCY = 8;

export interface FileState {
  path: string;
  baseText: string;
  compare: (mine: string[]) => Block[];
  theirs: string[];
  theirsExists: boolean;
  mine: string[];
  mineExists: boolean;
  blocks: Block[];
}

function sameLines(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((line, i) => line === b[i]);
}

/** A pending creation or deletion still needs attention even for empty files. */
export function todoCount(file: FileState): number {
  const todo = file.blocks.filter((b) => b.kind === "todo").length;
  return Math.max(todo, Number(file.mineExists !== file.theirsExists));
}

/** Another worktree ("theirs") compared against my workspace ("mine"). */
export class Session {
  files = new Map<string, FileState>();
  readonly root: string;
  readonly worktree: Worktree;
  #refreshId = 0;
  #base?: string;

  constructor(root: string, worktree: Worktree) {
    this.root = root;
    this.worktree = worktree;
  }

  /** An untitled document can already have the path it will be saved to. */
  fileAt(uri: { scheme: string; fsPath: string }): FileState | undefined {
    if (uri.scheme !== "file" && uri.scheme !== "untitled") return undefined;
    return this.files.get(relative(this.root, uri.fsPath).split(sep).join("/"));
  }

  async #load(base: string, { path, inBase }: Change) {
    const previous = this.#base === base && this.files.get(path);
    const [theirs, mine, baseText] = await Promise.all([
      readContent(join(this.worktree.path, path)),
      readContent(join(this.root, path)),
      previous ? previous.baseText : inBase ? readAtCommit(this.root, base, path) : "",
    ]);
    return { path, theirs, mine, baseText };
  }

  /** Publish only a complete snapshot of the selected branch. */
  async refresh(openText: (path: string) => string | undefined): Promise<"updated" | "switched" | "superseded"> {
    const id = ++this.#refreshId;
    const startedOnBranch = await onSelectedBranch(this.worktree);
    if (id !== this.#refreshId) return "superseded";
    if (!startedOnBranch) return "switched";
    const base = await mergeBase(this.root, this.worktree.path);
    const changes = await changesSince(this.worktree.path, base);
    const loaded = [];
    for (let i = 0; i < changes.length; i += READ_CONCURRENCY) {
      if (id !== this.#refreshId) return "superseded";
      const batch = changes.slice(i, i + READ_CONCURRENCY);
      loaded.push(...(await Promise.all(batch.map((change) => this.#load(base, change)))));
    }
    const selected = await onSelectedBranch(this.worktree);
    if (id !== this.#refreshId) return "superseded";
    if (!selected) return "switched";

    const files = new Map<string, FileState>();
    for (const { path, theirs, mine, baseText } of loaded) {
      if (theirs.kind === "unsupported" || mine.kind === "unsupported" || baseText.includes("\0")) continue;
      const theirsLines = splitLines(theirs.kind === "text" ? theirs.text : "");
      const previous = this.files.get(path);
      const compare = previous && previous.baseText === baseText && sameLines(previous.theirs, theirsLines)
        ? previous.compare
        : compareWith(splitLines(baseText), theirsLines);
      // Read unsaved edits after all disk I/O so typing during a refresh wins.
      const mineLines = splitLines(openText(join(this.root, path)) ?? (mine.kind === "text" ? mine.text : ""));
      const unchanged = previous?.compare === compare && sameLines(previous.mine, mineLines);
      files.set(path, {
        path,
        baseText,
        compare,
        theirs: theirsLines,
        theirsExists: theirs.kind === "text",
        mine: mineLines,
        mineExists: mine.kind === "text",
        blocks: unchanged ? previous.blocks : compare(mineLines),
      });
    }
    this.#base = base;
    this.files = files;
    return "updated";
  }

  updateMine(file: FileState, text: string): void {
    const mine = splitLines(text);
    if (sameLines(file.mine, mine)) return;
    file.mine = mine;
    file.blocks = file.compare(mine);
  }
}
