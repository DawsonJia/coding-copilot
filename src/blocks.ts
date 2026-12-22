import { diffArrays } from "diff";

/** Half-open, zero-based line range. */
export interface Range {
  start: number;
  end: number;
}

export interface Block {
  kind: "same" | "todo" | "different";
  mine: Range;
  ai: Range;
}

export function splitLines(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.trimEnd());
}

/** For each line on the right, its original line number, or -1 for an insertion.
 * Lines absent on the other side cannot be anchors. Removing them before Myers
 * avoids quadratic work on whole-file rewrites, including indentation changes.
 */
function origins(left: string[], right: string[]): Int32Array {
  const result = new Int32Array(right.length).fill(-1);
  const leftLines = new Set(left);
  const rightLines = new Set(right);
  const l = left.flatMap((line, i) => (line && rightLines.has(line) ? [i] : []));
  const r = right.flatMap((line, i) => (line && leftLines.has(line) ? [i] : []));
  let i = 0;
  let j = 0;
  for (const change of diffArrays(l.map((n) => left[n]), r.map((n) => right[n]))) {
    if (change.removed) i += change.count;
    else if (change.added) j += change.count;
    else {
      for (let k = 0; k < change.count; k++) result[r[j++]!] = l[i++]!;
    }
  }
  return result;
}

/** Keep the AI-to-base alignment across edits to my document. */
export function compareWith(base: string[], ai: string[]): (mine: string[]) => Block[] {
  const aiBase = origins(base, ai);
  return (mine) => {
    const mineBase = origins(base, mine);
    const retained = new Set(mineBase);
    const matches = origins(mine, ai);
    const matched = new Set(matches);

    // Pair unmatched additions one-to-one across hunks. An exact line moved
    // elsewhere in my rewrite is already written, even if its order differs.
    const moved = new Map<string, number>();
    for (const [i, line] of mine.entries()) {
      if (line && mineBase[i] === -1 && !matched.has(i)) moved.set(line, (moved.get(line) ?? 0) + 1);
    }

    const blocks: Block[] = [];
    let m = 0;
    let a = 0;
    function emit(kind: Block["kind"], mineEnd: number, aiEnd: number) {
      if (m === mineEnd && a === aiEnd) return;
      const last = blocks.at(-1);
      // A run of blank lines can change the offset of subsequent matches.
      if (last?.kind === kind && mineEnd - m === aiEnd - a &&
          last.mine.end - last.mine.start === last.ai.end - last.ai.start) {
        last.mine.end = mineEnd;
        last.ai.end = aiEnd;
      } else {
        blocks.push({ kind, mine: { start: m, end: mineEnd }, ai: { start: a, end: aiEnd } });
      }
      m = mineEnd;
      a = aiEnd;
    }

    function gap(mineEnd: number, aiEnd: number) {
      if (m === mineEnd && a === aiEnd) return;
      let written = false;
      let mineCount = 0;
      let lastLine = "";
      for (let i = m; i < mineEnd; i++) {
        if (!mine[i]) continue;
        lastLine = mine[i]!;
        mineCount++;
        if (mineBase[i] === -1) written = true;
      }
      let aiCount = 0;
      let reached = a;
      let lastAiLine = "";
      for (let i = a; i < aiEnd; i++) {
        const line = ai[i]!;
        if (!line) continue;
        lastAiLine = line;
        const copies = moved.get(line) ?? 0;
        if (copies) moved.set(line, copies - 1);
        // A base line still present in AI but deleted by me is also my edit.
        const original = aiBase[i]!;
        if (copies || (original !== -1 && !retained.has(original))) written = true;
        if (++aiCount <= mineCount || copies || original !== -1) reached = i + 1;
      }
      if (!mineCount && !aiCount) return emit("same", mineEnd, aiEnd);
      if (!written) return emit("todo", mineEnd, aiEnd);

      // At the open end of a rewrite there is no following anchor. Compare
      // through the lines reached so far, keeping untouched AI additions apart.
      const atEnd = lastLine.endsWith(lastAiLine.trimStart());
      if (mineEnd === mine.length && !atEnd && ai.slice(reached, aiEnd).some(Boolean)) {
        emit("different", mineEnd, reached);
        emit("todo", mineEnd, aiEnd);
      } else {
        emit("different", mineEnd, aiEnd);
      }
    }

    for (const [i, j] of matches.entries()) {
      if (j === -1) continue;
      gap(j, i);
      emit("same", j + 1, i + 1);
    }
    gap(mine.length, ai.length);
    return blocks;
  };
}

/** Maps a line of my file to the corresponding line of the AI file. */
export function toAiLine(blocks: Block[], line: number): number {
  const last = blocks.at(-1)!;
  const block = blocks.find(({ mine }) => line < mine.end) ?? last;
  const lastOffset = Math.max(block.ai.end - block.ai.start - 1, 0);
  const mapped = block.ai.start + Math.min(Math.max(line - block.mine.start, 0), lastOffset);
  return Math.min(mapped, last.ai.end - 1);
}
