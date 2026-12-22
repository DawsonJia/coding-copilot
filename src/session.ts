import { join, relative, sep } from "node:path";
import { compareWith, splitLines, type Block } from "./blocks.ts";
import { changesSince, listBranches, mergeBase, readAtCommit, readContent, type Branch, type FileContent } from "./git.ts";

const READ_CONCURRENCY = 8;

export interface FileState {
  path: string;
  baseText: string;
  compare: (mine: string[]) => Block[];
  /** Lines are for comparing and have no trailing whitespace. The text is what is really there. */
  theirs: string[];
  theirsText: string;
  theirsExists: boolean;
  mine: string[];
  mineText: string;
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

/** Follow a branch across checkouts, comparing it against my workspace. */
export class Session {
  files = new Map<string, FileState>();
  readonly root: string;
  readonly branch: string;
  worktree: string | undefined;
  #refreshId = 0;
  #committed = new Map<string, FileContent>();

  constructor(root: string, branch: string) {
    this.root = root;
    this.branch = branch;
  }

  /** An untitled document can already have the path it will be saved to. */
  fileAt(uri: { scheme: string; fsPath: string }): FileState | undefined {
    if (uri.scheme !== "file" && uri.scheme !== "untitled") return undefined;
    return this.files.get(relative(this.root, uri.fsPath).split(sep).join("/"));
  }

  async #locate(): Promise<Branch | undefined> {
    return (await listBranches(this.root)).find(({ name }) => name === this.branch);
  }

  async #load(branch: Branch, id: number) {
    const baseCommit = await mergeBase(this.root, branch.commit);
    const paths = await changesSince(this.root, baseCommit, branch);
    // Share immutable contents right away, so that a refresh superseding this one resumes from here.
    // Publishing this snapshot then drops everything outside it.
    const committed = new Map<string, FileContent>();
    const read = async (commit: string, path: string) => {
      const key = `${commit}:${path}`;
      const content = this.#committed.get(key) ?? await readAtCommit(this.root, commit, path);
      this.#committed.set(key, content);
      committed.set(key, content);
      return content;
    };
    const load = async (path: string) => {
      const [theirs, mine, base] = await Promise.all([
        branch.worktree === undefined ? read(branch.commit, path) : readContent(join(branch.worktree, path)),
        readContent(join(this.root, path)),
        read(baseCommit, path),
      ]);
      return { path, theirs, mine, base };
    };
    const loaded = [];
    for (let i = 0; i < paths.length; i += READ_CONCURRENCY) {
      if (id !== this.#refreshId) return;
      loaded.push(...(await Promise.all(paths.slice(i, i + READ_CONCURRENCY).map(load))));
    }
    return { loaded, committed };
  }

  /** Watch the source before reading it, then publish its location and files together. */
  async refresh(
    openText: (path: string) => string | undefined,
    watchWorktree?: (path: string | undefined) => void,
  ): Promise<"updated" | "superseded" | "deleted"> {
    const id = ++this.#refreshId;
    const branch = await this.#locate();
    if (id !== this.#refreshId) return "superseded";
    if (!branch) return "deleted";
    watchWorktree?.(branch.worktree);
    const snapshot = await this.#load(branch, id);
    if (!snapshot || id !== this.#refreshId) return "superseded";
    const after = await this.#locate();
    if (id !== this.#refreshId) return "superseded";
    if (!after) return "deleted";
    if (after.worktree !== branch.worktree || after.commit !== branch.commit || after.current !== branch.current) {
      return this.refresh(openText, watchWorktree);
    }

    const files = new Map<string, FileState>();
    for (const { path, theirs, mine, base } of snapshot.loaded) {
      if (theirs.kind === "unsupported" || mine.kind === "unsupported" || base.kind === "unsupported") continue;
      const baseText = base.kind === "text" ? base.text : "";
      const theirsText = theirs.kind === "text" ? theirs.text : "";
      const theirsLines = splitLines(theirsText);
      const previous = this.files.get(path);
      const compare = previous && previous.baseText === baseText && sameLines(previous.theirs, theirsLines)
        ? previous.compare
        : compareWith(splitLines(baseText), theirsLines);
      // Read unsaved edits after all disk I/O so typing during a refresh wins.
      const mineText = openText(join(this.root, path)) ?? (mine.kind === "text" ? mine.text : "");
      const mineLines = splitLines(mineText);
      const unchanged = previous?.compare === compare && sameLines(previous.mine, mineLines);
      files.set(path, {
        path,
        baseText,
        compare,
        theirs: theirsLines,
        theirsText,
        theirsExists: theirs.kind === "text",
        mine: mineLines,
        mineText,
        mineExists: mine.kind === "text",
        blocks: unchanged ? previous.blocks : compare(mineLines),
      });
    }
    this.#committed = snapshot.committed;
    this.worktree = branch.worktree;
    this.files = files;
    return "updated";
  }

  updateMine(file: FileState, text: string): void {
    file.mineText = text;
    const mine = splitLines(text);
    if (sameLines(file.mine, mine)) return;
    file.mine = mine;
    file.blocks = file.compare(mine);
  }
}
