import { diffArrays } from "diff";

/** Half-open, zero-based line range. */
export interface Range {
  start: number;
  end: number;
}

/**
 * same:      both sides agree (ignoring trailing whitespace and blank lines)
 * todo:      the AI changed this, my side is still untouched
 * different: I wrote something here and it is not what the AI wrote
 */
export interface Block {
  kind: "same" | "todo" | "different";
  mine: Range;
  ai: Range;
}

export function splitLines(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.trimEnd());
}

/** For each line of `text`, whether it is carried over from `base`. */
function carriedOver(base: string[], text: string[]): boolean[] {
  return diffArrays(base, text).flatMap((change) =>
    change.removed ? [] : change.value.map(() => !change.added),
  );
}

function classify(mine: string[], ai: string[], mineCarried: boolean[], aiCarried: boolean[]): Block["kind"] {
  const mineHasCode = mine.some((line) => line !== "");
  const aiHasCode = ai.some((line) => line !== "");
  if (!mineHasCode && !aiHasCode) return "same";

  const mineUntouched = mine.every((line, i) => line === "" || mineCarried[i]);
  const aiWroteCode = ai.some((line, i) => line !== "" && !aiCarried[i]);
  // Untouched code of mine that is missing on the AI side means the AI removed it.
  return mineUntouched && (aiWroteCode || mineHasCode) ? "todo" : "different";
}

/** Splits both files into aligned blocks which together cover every line of each side. */
export function computeBlocks(base: string[], mine: string[], ai: string[]): Block[] {
  const mineCarried = carriedOver(base, mine);
  const aiCarried = carriedOver(base, ai);
  const blocks: Block[] = [];
  let m = 0;
  let a = 0;
  let hunk = { mine: 0, ai: 0 };

  const closeHunk = () => {
    if (m === hunk.mine && a === hunk.ai) return;
    const mineRange = { start: hunk.mine, end: m };
    const aiRange = { start: hunk.ai, end: a };
    blocks.push({
      kind: classify(
        mine.slice(mineRange.start, mineRange.end),
        ai.slice(aiRange.start, aiRange.end),
        mineCarried.slice(mineRange.start, mineRange.end),
        aiCarried.slice(aiRange.start, aiRange.end),
      ),
      mine: mineRange,
      ai: aiRange,
    });
  };

  for (const change of diffArrays(mine, ai)) {
    const count = change.value.length;
    if (change.removed) {
      m += count;
    } else if (change.added) {
      a += count;
    } else {
      closeHunk();
      blocks.push({ kind: "same", mine: { start: m, end: m + count }, ai: { start: a, end: a + count } });
      m += count;
      a += count;
      hunk = { mine: m, ai: a };
    }
  }
  closeHunk();
  return blocks;
}

/** Maps a line of my file to the corresponding line of the AI file. */
export function toAiLine(blocks: Block[], line: number): number {
  const block = blocks.find(({ mine }) => line < mine.end) ?? blocks.at(-1)!;
  const lastOffset = Math.max(block.ai.end - block.ai.start - 1, 0);
  return block.ai.start + Math.min(Math.max(line - block.mine.start, 0), lastOffset);
}
