import assert from "node:assert/strict";
import { test } from "node:test";
import { compareWith, pairedLine, splitLines } from "../src/blocks.ts";
import { renderComparison } from "../src/judge.ts";

const blocks = (base: string, mine: string, theirs: string) =>
  compareWith(splitLines(base), splitLines(theirs))(splitLines(mine));
const kinds = (base: string, mine: string, theirs: string) =>
  blocks(base, mine, theirs).map((b) => b.kind).filter((k) => k !== "same");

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
  const theirs = "n\na\nx\ny\nc\nz\nend";
  let m = 0;
  let t = 0;
  for (const block of blocks("a\nb\nc\nd\nz", mine, theirs)) {
    assert.equal(block.mine.start, m);
    assert.equal(block.theirs.start, t);
    m = block.mine.end;
    t = block.theirs.end;
  }
  assert.deepEqual([m, t], [5, 7]);
});

test("cursor maps by content in either direction, including unwritten lines", () => {
  const result = blocks("a\nb\nc", "a\nb\nc", "new1\nnew2\na\nb\nc");
  assert.deepEqual([0, 1, 2].map((line) => pairedLine(result, "mine", line)), [2, 3, 4]);
  assert.deepEqual([0, 1, 2, 3, 4].map((line) => pairedLine(result, "theirs", line)), [0, 0, 0, 1, 2]);
  assert.equal(pairedLine(blocks("a", "a\np\nq\nr", "a\nx"), "mine", 3), 1);
  assert.equal(pairedLine(blocks("a", "a", ""), "mine", 0), 0);
  assert.equal(pairedLine(blocks("", "", "a\nb"), "theirs", 1), 0);
  const middle = blocks("a\nb\nc", "a\nb\nc", "a\nx\ny\nb\nc");
  assert.equal(pairedLine(middle, "theirs", 2), 1);
});

test("comparison numbers hunks consecutively and keeps todo separate", () => {
  const mine = splitLines("a\ny\nb\nq\nc");
  const theirs = splitLines("a\nx\nb\np\nc\nd");
  const result = compareWith(splitLines("a\nb\nc"), theirs)(mine);
  const text = renderComparison("f.ts", result, mine, theirs);
  assert.ok(text.startsWith("File: f.ts\nHunks: 2, numbered 0 to 1\n"));
  assert.ok(text.includes('<hunk id="0">\n<mine>\ny\n</mine>\n<theirs>\nx\n</theirs>\n</hunk>'));
  assert.ok(text.includes('<hunk id="1">\n<mine>\nq\n</mine>\n<theirs>\np\n</theirs>\n</hunk>'));
  assert.ok(text.includes("<not_written_yet>\n<current>\n</current>\n<theirs>\nd\n</theirs>\n</not_written_yet>"));
});

test("deleting a different base line is my edit, even if all surviving lines came from base", () => {
  assert.deepEqual(kinds("check()\nlog()", "log()", "check()"), ["different"]);
  assert.deepEqual(kinds("a\nb\nc\nd", "a\nc\nd", "a\nb\nd"), ["different"]);
  assert.deepEqual(kinds("a\nb\nc", "a\nc", "a\nc"), []);
});

test("old code I removed like they did, without typing the replacement yet, is todo", () => {
  assert.deepEqual(kinds("a\nb\nc", "a\nc", "a\nx\nc"), ["todo"]);
  assert.deepEqual(kinds("a\nb", "a", "a\nx"), ["todo"]);
  assert.deepEqual(kinds("b\nc", "c", "x\nc"), ["todo"]);
  assert.deepEqual(kinds("a\n\nc", "a\nc", "a\nx\nc"), ["todo"]);
});

test("a renamed signature does not send an unwritten body for judgment", () => {
  const mine = splitLines("function add(left, right) {\n");
  const theirs = splitLines("function add(a, b) {\n  return a + b;\n}\n");
  const result = compareWith(splitLines(""), theirs)(mine);
  const text = renderComparison("f.ts", result, mine, theirs);
  assert.deepEqual(result, [
    { kind: "different", mine: { start: 0, end: 1 }, theirs: { start: 0, end: 1 } },
    { kind: "todo", mine: { start: 1, end: 2 }, theirs: { start: 1, end: 4 } },
  ]);
  assert.ok(text.includes("<not_written_yet>\n<current>\n\n</current>\n<theirs>\n  return a + b;\n}"));
});

test("a reordered line is compared once on each side, not counted as unwritten", () => {
  assert.deepEqual(kinds("", "b\na", "a\nb"), ["different", "different"]);
  assert.deepEqual(kinds("", "b\na", "a\nb\nb"), ["different", "different", "todo"]);
  assert.deepEqual(kinds("a\nb", "a\nb", "b\na"), ["todo", "todo"]);
});

test("cursor stays within the last line after an EOF deletion on either side", () => {
  assert.equal(pairedLine(blocks("a\nb", "a\nb", "a"), "mine", 1), 0);
  assert.equal(pairedLine(blocks("a", "a", "a\nb\nc"), "theirs", 2), 0);
});

test("a complete single-line function is compared with its whole body", () => {
  assert.deepEqual(kinds("", "function f() { return 1; }", "function f() {\n  return 1;\n}"), ["different"]);
});

test("blank lines shift the cursor without becoming edits", () => {
  assert.equal(pairedLine(blocks("", "a\n\nb\nc", "a\nb\nc"), "mine", 2), 1);
});

test("repeated lines stay between their surrounding unique statements", () => {
  const mine = "a\n}\nb\n}\nc";
  const theirs = "x\n}\na\n}\nb\n}\nc";
  const result = blocks(mine, mine, theirs);
  assert.deepEqual(result.map((b) => b.kind), ["todo", "same"]);
  assert.equal(pairedLine(result, "mine", 3), 5);
  assert.equal(pairedLine(result, "theirs", 5), 3);
  assert.deepEqual(kinds("a\nb", "b\na", "a\nb"), ["different", "different"]);
});

test("large reverse ordering keeps full ranges and classifies untouched code as todo", () => {
  const base = Array.from({ length: 4000 }, (_, i) => "value " + i);
  const result = compareWith(base, base.toReversed())(base);
  assert.equal(result.at(-1)?.mine.end, base.length);
  assert.equal(result.at(-1)?.theirs.end, base.length);
  assert.ok(result.some((b) => b.kind === "todo"));
  assert.ok(result.every((b) => b.kind !== "different"));
});
