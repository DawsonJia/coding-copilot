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

/**
 * Map each nonblank line on the right to its original line number, or -1.
 * Anchor unique lines first. Between anchors, pair repeated lines in order.
 * Each pass finds the longest increasing subsequence of the paired positions,
 * so even a fully reordered file takes O(n log n) time and O(n) space.
 */
function origins(left: string[], right: string[]): Int32Array {
  const result = new Int32Array(right.length).fill(-1);
  const source = new Int32Array(right.length);
  const previous = new Int32Array(right.length);
  const counts = new Map<string, number>();
  for (const lines of [left, right]) {
    for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1);
  }

  function align(start: number, end: number, from: number, to: number, uniqueOnly: boolean) {
    if (start === end || from === to) return;
    const positions = new Map<string, number[]>();
    for (let j = to - 1; j >= from; j--) {
      const line = right[j]!;
      if (!line || (uniqueOnly && counts.get(line) !== 2)) continue;
      const list = positions.get(line);
      if (list) list.push(j);
      else positions.set(line, [j]);
    }

    // tails[k] is the smallest right-hand position ending a chain of k + 1 lines.
    const tails: number[] = [];
    for (let i = start; i < end; i++) {
      const j = positions.get(left[i]!)?.pop();
      if (j === undefined) continue;
      let lo = 0;
      let hi = tails.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (tails[mid]! < j) lo = mid + 1;
        else hi = mid;
      }
      source[j] = i;
      previous[j] = lo ? tails[lo - 1]! : -1;
      tails[lo] = j;
    }
    for (let j = tails.at(-1) ?? -1; j >= 0; j = previous[j]!) result[j] = source[j]!;
  }

  align(0, left.length, 0, right.length, true);
  let l = 0;
  let r = 0;
  for (const [j, i] of result.entries()) {
    if (i === -1) continue;
    align(l, i, r, j, false);
    l = i + 1;
    r = j + 1;
  }
  align(l, left.length, r, right.length, false);
  return result;
}

/** Keep the AI-to-base alignment across edits to my document. */
export function compareWith(base: string[], ai: string[]): (mine: string[]) => Block[] {
  const aiBase = origins(base, ai);
  return (mine) => {
    const mineBase = origins(base, mine);
    const retained = new Set(mineBase);
    const matches = origins(ai, mine);

    // Pair unmatched additions one-to-one across hunks. An exact line moved
    // elsewhere in my rewrite is already written, even if its order differs.
    const moved = new Map<string, number>();
    for (const [i, line] of mine.entries()) {
      if (line && mineBase[i] === -1 && matches[i] === -1) moved.set(line, (moved.get(line) ?? 0) + 1);
    }

    const blocks: Block[] = [];
    let m = 0;
    let a = 0;
    function emit(kind: Block["kind"], mineEnd: number, aiEnd: number) {
      if (m === mineEnd && a === aiEnd) return;
      const last = blocks.at(-1);
      // A run of blank lines can change the offset of subsequent matches.
      if (
        last?.kind === kind && mineEnd - m === aiEnd - a &&
        last.mine.end - last.mine.start === last.ai.end - last.ai.start
      ) {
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
      // Both sides may have removed the old code while only AI supplied a
      // replacement. The surviving neighbours still delimit my deletion.
      if (!written && !mineCount) {
        const before = m === 0 ? -1 : mineBase[m - 1]!;
        const after = mineEnd === mine.length ? base.length : mineBase[mineEnd]!;
        if ((m === 0 || before >= 0) && after > before + 1) {
          written = base.slice(before + 1, after).some(Boolean);
        }
      }
      if (!written) return emit("todo", mineEnd, aiEnd);

      // At the open end of a rewrite there is no following anchor. Compare
      // through the lines reached so far, keeping untouched AI additions apart.
      const atEnd = lastLine.endsWith(lastAiLine.trimStart());
      if (reached > a && mineEnd === mine.length && !atEnd && ai.slice(reached, aiEnd).some(Boolean)) {
        emit("different", mineEnd, reached);
        emit("todo", mineEnd, aiEnd);
      } else {
        emit("different", mineEnd, aiEnd);
      }
    }

    for (const [i, j] of matches.entries()) {
      if (j === -1) continue;
      gap(i, j);
      emit("same", i + 1, j + 1);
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
