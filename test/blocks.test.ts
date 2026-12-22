import assert from "node:assert/strict";
import { test } from "node:test";
import { computeBlocks, splitLines, toAiLine } from "../src/blocks.ts";
import { renderComparison } from "../src/judge.ts";

const blocks = (base: string, mine: string, ai: string) =>
  computeBlocks(splitLines(base), splitLines(mine), splitLines(ai));
const kinds = (base: string, mine: string, ai: string) =>
  blocks(base, mine, ai).map((b) => b.kind).filter((k) => k !== "same");

test("identical files have nothing to do", () => {
  assert.deepEqual(kinds("a\nb", "a\nx\nb", "a\nx\nb"), []);
});

test("untouched places are todo: insertion, change, deletion", () => {
  assert.deepEqual(kinds("a\nb", "a\nb", "a\nx\nb"), ["todo"]);
  assert.deepEqual(kinds("a\nb\nc", "a\nb\nc", "a\nx\nc"), ["todo"]);
  assert.deepEqual(kinds("a\nb\nc", "a\nb\nc", "a\nc"), ["todo"]);
});

test("places I wrote differently are different", () => {
  assert.deepEqual(kinds("a\nb\nc", "a\ny\nc", "a\nx\nc"), ["different"]);
  assert.deepEqual(kinds("a\nb", "a\nlog\nb", "a\nb"), ["different"]);
  assert.deepEqual(kinds("a\nb\nc", "a\nc", "a\nb\nc"), ["different"]);
});

test("a partly written new file keeps its progress", () => {
  assert.deepEqual(kinds("", "a\nb", "a\nb\nc\nd"), ["todo"]);
});

test("blank lines, trailing whitespace and CRLF are not differences", () => {
  assert.deepEqual(kinds("a\nb", "a\r\n\r\nb  ", "a\nb"), []);
  assert.deepEqual(kinds("a\nb", "a\n\nb", "a\nx\nb"), ["todo"]);
});

test("blocks cover every line of both sides in order", () => {
  const mine = "a\nq\nc\nd\nz";
  const ai = "n\na\nx\ny\nc\nz\nend";
  let m = 0;
  let a = 0;
  for (const block of blocks("a\nb\nc\nd\nz", mine, ai)) {
    assert.equal(block.mine.start, m);
    assert.equal(block.ai.start, a);
    m = block.mine.end;
    a = block.ai.end;
  }
  assert.deepEqual([m, a], [5, 7]);
});

test("cursor maps by content, not by line number", () => {
  const result = blocks("a\nb\nc", "a\nb\nc", "new1\nnew2\na\nb\nc");
  assert.deepEqual([0, 1, 2].map((line) => toAiLine(result, line)), [2, 3, 4]);
  assert.equal(toAiLine(blocks("a", "a\np\nq\nr", "a\nx"), 3), 1);
  assert.equal(toAiLine(blocks("a", "a", ""), 0), 0);
});

test("comparison marks hunks by block index and keeps todo separate", () => {
  const mine = splitLines("a\ny\nb\nc");
  const ai = splitLines("a\nx\nb\nc\nd");
  const result = computeBlocks(splitLines("a\nb\nc"), mine, ai);
  const text = renderComparison("f.ts", result, mine, ai);
  const id = result.findIndex((b) => b.kind === "different");
  assert.ok(text.includes(`<hunk id="${id}">\n<mine>\ny\n</mine>\n<ai>\nx\n</ai>\n</hunk>`));
  assert.ok(text.includes("<not_written_yet>\n<current>\n</current>\n<ai>\nd\n</ai>\n</not_written_yet>"));
});
