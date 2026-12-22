import assert from "node:assert/strict";
import { test } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import { ComparisonError, failureMessage, judge } from "../src/judge.ts";

const config = { apiKey: "test", baseUrl: "https://example.invalid", name: "test" };
const same = { id: 2, equivalent: true, difference: "" };
const different = { id: 5, equivalent: false, difference: "返回值不同." };

function response(verdicts: unknown[]) {
  return Response.json({
    role: "assistant",
    type: "message",
    stop_reason: "end_turn",
    content: [{ type: "text", text: JSON.stringify({ verdicts }) }],
  });
}

test("the SDK parses one consistent verdict per requested id, in any order", async (t) => {
  t.mock.method(globalThis, "fetch", async () => response([different, same]));
  const result = await judge(config, "file", [2, 5], new AbortController().signal);
  assert.deepEqual(result.get(2), { equivalent: true, difference: "" });
  assert.deepEqual(result.get(5), { equivalent: false, difference: "返回值不同." });
});

for (const [problem, verdicts] of Object.entries({
  duplicate: [same, different, { ...different, id: 2 }],
  unknown: [same, different, { ...same, id: 8 }],
  missing: [same],
  "empty explanation": [same, { ...different, difference: "  " }],
  "contradictory explanation": [{ ...same, difference: "different" }, different],
  "invalid schema": [same, { ...different, id: "5" }],
})) {
  test(`rejects ${problem} in a model response`, async (t) => {
    t.mock.method(globalThis, "fetch", async () => response(verdicts));
    await assert.rejects(judge(config, "file", [2, 5], new AbortController().signal), Anthropic.AnthropicError);
  });
}

test("invalid Messages envelopes report a comparison error without exposing the response", async (t) => {
  for (const data of [{}, null, { content: "wrong" }, { content: [null], stop_reason: "end_turn" }]) {
    const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(data));
    await assert.rejects(judge(config, "file", [2], new AbortController().signal), ComparisonError);
    fetch.mock.restore();
  }
  t.mock.method(globalThis, "fetch", async () => new Response("<html>sensitive data</html>"));
  await assert.rejects(judge(config, "file", [2], new AbortController().signal), (error) => {
    assert.match(failureMessage(error), /HTTP 200.*content/);
    assert.doesNotMatch(failureMessage(error), /sensitive/);
    return true;
  });
});

test("a 429 with a long Retry-After fails immediately and does not repeat the request", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ error: { message: "sensitive data" } }, { status: 429, headers: { "retry-after": "120" } }),
  );
  await assert.rejects(judge(config, "file", [2], new AbortController().signal), (error) => {
    assert.equal(failureMessage(error), "模型服务返回 HTTP 429");
    return true;
  });
  assert.equal(fetch.mock.callCount(), 1);
});

test("unexpected programming errors propagate", () => {
  const bug = new TypeError("unexpected");
  assert.throws(() => failureMessage(bug), (error) => error === bug);
});
