import assert from "node:assert/strict";
import { test } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import { ComparisonError, failureMessage, judge } from "../src/judge.ts";

const config = { apiKey: "test", baseUrl: "https://example.invalid", name: "test" };
const same = { id: 0, equivalent: true, difference: "" };
const different = { id: 1, equivalent: false, difference: "返回值不同." };

function response(verdicts: unknown[]) {
  return Response.json({
    role: "assistant",
    type: "message",
    stop_reason: "end_turn",
    content: [{ type: "text", text: JSON.stringify({ verdicts }) }],
  });
}

test("the SDK parses verdicts in any order and keys them by block", async (t) => {
  t.mock.method(globalThis, "fetch", async () => response([different, same]));
  const result = await judge(config, "file", [2, 5], new AbortController().signal);
  assert.deepEqual(result.get(2), { equivalent: true, difference: "" });
  assert.deepEqual(result.get(5), { equivalent: false, difference: "返回值不同." });
});

for (const [problem, verdicts] of Object.entries({
  duplicate: [same, different, { ...different, id: 0 }],
  unknown: [same, different, { ...same, id: 8 }],
  "empty explanation": [same, { ...different, difference: "  " }],
  "contradictory explanation": [{ ...same, difference: "different" }, different],
  "invalid schema": [same, { ...different, id: "1" }],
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
    assert.match(failureMessage(error, config.apiKey), /HTTP 200.*content/);
    assert.doesNotMatch(failureMessage(error, config.apiKey), /sensitive/);
    return true;
  });
});

test("verdicts the model did return survive a skipped hunk", async (t) => {
  t.mock.method(globalThis, "fetch", async () => response([same]));
  const result = await judge(config, "file", [2, 5], new AbortController().signal);
  assert.deepEqual([...result.keys()], [2]);
});

test("a short outage is retried", async (t) => {
  const replies = [Response.json({ error: { message: "Overloaded" } }, { status: 529 }), response([same])];
  const fetch = t.mock.method(globalThis, "fetch", async () => replies[fetch.mock.callCount()]!);
  assert.equal((await judge(config, "file", [2], new AbortController().signal)).size, 1);
  assert.equal(fetch.mock.callCount(), 2);
});

test("a long Retry-After is reported at once instead of being waited for", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ error: { message: "slow down" } }, { status: 429, headers: { "retry-after": "120" } }),
  );
  await assert.rejects(judge(config, "file", [2], new AbortController().signal), (error) => {
    assert.match(failureMessage(error, config.apiKey), /HTTP 429.*120 秒/);
    return true;
  });
  assert.equal(fetch.mock.callCount(), 1);
});

test("a provider's reason is shown without the key or the rest of the response", async (t) => {
  const secret = { ...config, apiKey: "sk-secret" };
  const shown = async (reply: Response) => {
    const fetch = t.mock.method(globalThis, "fetch", async () => reply);
    const error = await judge(secret, "file", [2], new AbortController().signal).catch((e: unknown) => e);
    fetch.mock.restore();
    return failureMessage(error, secret.apiKey);
  };
  assert.equal(
    await shown(Response.json({ error: { message: "bad key sk-secret" }, debug: "internal" }, { status: 401 })),
    "模型服务返回 HTTP 401: bad key ***",
  );
  assert.equal(await shown(new Response("<html>internal</html>", { status: 403 })), "模型服务返回 HTTP 403");
});

test("a key that cannot be sent as a header is named as the problem", async () => {
  for (const apiKey of ["密钥", "abc\n", "a b"]) {
    const attempt = judge({ ...config, apiKey }, "file", [2], new AbortController().signal);
    await assert.rejects(attempt, (error) => error instanceof ComparisonError && /API key/.test(error.message));
  }
});

test("unexpected programming errors propagate", () => {
  const bug = new TypeError("unexpected");
  assert.throws(() => failureMessage(bug, config.apiKey), (error) => error === bug);
});
