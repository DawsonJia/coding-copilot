/** Half-open, zero-based line range. */
export interface Range {
  start: number;
  end: number;
}

export interface Block {
  kind: "same" | "todo" | "different";
  mine: Range;
  theirs: Range;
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

/** Keep the theirs-to-base alignment across edits to my document. */
export function compareWith(base: string[], theirs: string[]): (mine: string[]) => Block[] {
  const theirsBase = origins(base, theirs);
  return (mine) => {
    const mineBase = origins(base, mine);
    const retained = new Set(mineBase);
    const matches = origins(theirs, mine);

    // Pair unmatched additions one-to-one across hunks. An exact line moved
    // elsewhere in my rewrite is already written, even if its order differs.
    const moved = new Map<string, number>();
    for (const [i, line] of mine.entries()) {
      if (line && mineBase[i] === -1 && matches[i] === -1) moved.set(line, (moved.get(line) ?? 0) + 1);
    }

    const blocks: Block[] = [];
    let m = 0;
    let t = 0;
    function emit(kind: Block["kind"], mineEnd: number, theirsEnd: number) {
      if (m === mineEnd && t === theirsEnd) return;
      const last = blocks.at(-1);
      // A run of blank lines can change the offset of subsequent matches.
      if (
        last?.kind === kind && mineEnd - m === theirsEnd - t &&
        last.mine.end - last.mine.start === last.theirs.end - last.theirs.start
      ) {
        last.mine.end = mineEnd;
        last.theirs.end = theirsEnd;
      } else {
        blocks.push({ kind, mine: { start: m, end: mineEnd }, theirs: { start: t, end: theirsEnd } });
      }
      m = mineEnd;
      t = theirsEnd;
    }

    function gap(mineEnd: number, theirsEnd: number) {
      if (m === mineEnd && t === theirsEnd) return;
      let written = false;
      let mineCount = 0;
      let mineReached = m;
      let lastLine = "";
      for (let i = m; i < mineEnd; i++) {
        if (!mine[i]) continue;
        lastLine = mine[i]!;
        mineCount++;
        mineReached = i + 1;
        if (mineBase[i] === -1) written = true;
      }
      let theirsCount = 0;
      let reached = t;
      let lastTheirsLine = "";
      for (let i = t; i < theirsEnd; i++) {
        const line = theirs[i]!;
        if (!line) continue;
        lastTheirsLine = line;
        const copies = moved.get(line) ?? 0;
        if (copies) moved.set(line, copies - 1);
        // A base line still present in theirs but deleted by me is also my edit.
        const original = theirsBase[i]!;
        if (copies || (original !== -1 && !retained.has(original))) written = true;
        if (++theirsCount <= mineCount || copies || original !== -1) reached = i + 1;
      }
      if (!mineCount && !theirsCount) return emit("same", mineEnd, theirsEnd);
      // This includes old code both sides removed while I have not typed the replacement yet.
      if (!written) return emit("todo", mineEnd, theirsEnd);

      // At the open end of a rewrite there is no following anchor. Compare
      // through the lines reached so far, keeping their untouched additions apart.
      // My trailing blank lines are where those additions go.
      const atEnd = lastLine.endsWith(lastTheirsLine.trimStart());
      if (reached > t && mineEnd === mine.length && !atEnd && theirs.slice(reached, theirsEnd).some(Boolean)) {
        emit("different", mineReached, reached);
        emit("todo", mineEnd, theirsEnd);
      } else {
        emit("different", mineEnd, theirsEnd);
      }
    }

    for (const [i, j] of matches.entries()) {
      if (j === -1) continue;
      gap(i, j);
      emit("same", i + 1, j + 1);
    }
    gap(mine.length, theirs.length);
    return blocks;
  };
}

/** A missing span points to its insertion line, or the last line at EOF. */
export function pairedLine(blocks: Block[], from: "mine" | "theirs", line: number): number {
  const to = from === "mine" ? "theirs" : "mine";
  const last = blocks.at(-1)!;
  const block = blocks.find((b) => line < b[from].end) ?? last;
  const { start, end } = block[to];
  const offset = Math.min(line - block[from].start, Math.max(end - start - 1, 0));
  return Math.min(start + offset, last[to].end - 1);
}
