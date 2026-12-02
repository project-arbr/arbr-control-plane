"use strict";
// Engine internals (vLLM) are removed from custom-provider responses; OpenAI fields and
// fields OpenAI may add later pass through untouched.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { stripEngineFields, isCustomProvider } = require("../../src/gateway/engineFields");

const vllmCompletion = () => ({
  id: "chatcmpl-1", object: "chat.completion", created: 1, model: "m",
  system_fingerprint: "vllm-0.33.0-abc123",
  prompt_logprobs: null, prompt_token_ids: null, kv_transfer_params: null, ec_transfer_params: null,
  prompt_text: null, service_tier: null,
  choices: [{
    index: 0, finish_reason: "stop", logprobs: null, stop_reason: null, token_ids: null, routed_experts: null,
    message: { role: "assistant", content: "hi", reasoning_content: null, tool_calls: [] },
  }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  some_future_openai_field: { x: 1 },
});

test("strips vLLM-internal keys at the top level and in choices[]", () => {
  const d = vllmCompletion();
  assert.equal(stripEngineFields(d), true);
  for (const k of ["system_fingerprint", "prompt_logprobs", "prompt_token_ids", "kv_transfer_params", "ec_transfer_params", "prompt_text"]) {
    assert.equal(k in d, false, `${k} removed`);
  }
  for (const k of ["stop_reason", "token_ids", "routed_experts"]) assert.equal(k in d.choices[0], false, `choices[].${k} removed`);
});

test("keeps OpenAI fields, nested message fields, and unknown future fields", () => {
  const d = vllmCompletion();
  stripEngineFields(d);
  assert.equal(d.id, "chatcmpl-1");
  assert.equal(d.service_tier, null);
  assert.deepEqual(d.usage, { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 });
  assert.deepEqual(d.some_future_openai_field, { x: 1 });
  assert.equal(d.choices[0].logprobs, null);
  assert.equal(d.choices[0].finish_reason, "stop");
  assert.deepEqual(d.choices[0].message, { role: "assistant", content: "hi", reasoning_content: null, tool_calls: [] });
});

test("vLLM extras the caller asked for (non-null) are kept; internals are always removed", () => {
  const d = { prompt_token_ids: [1, 2], kv_transfer_params: { a: 1 }, choices: [{ stop_reason: "</s>", token_ids: [3], routed_experts: [[1]] }] };
  stripEngineFields(d);
  assert.deepEqual(d.prompt_token_ids, [1, 2]);
  assert.equal("kv_transfer_params" in d, false);
  assert.equal(d.choices[0].stop_reason, "</s>");
  assert.deepEqual(d.choices[0].token_ids, [3]);
  assert.equal("routed_experts" in d.choices[0], false);
});

test("system_fingerprint is removed only when it names an engine", () => {
  for (const fp of ["vllm-0.33.0-abc", "VLLM", "sglang-0.4"]) {
    const d = { system_fingerprint: fp };
    assert.equal(stripEngineFields(d), true, fp);
    assert.equal("system_fingerprint" in d, false, fp);
  }
  const openai = { system_fingerprint: "fp_44709d6fcb", choices: [] };
  assert.equal(stripEngineFields(openai), false);
  assert.equal(openai.system_fingerprint, "fp_44709d6fcb");
});

test("an already clean object or a non-object reports no change", () => {
  assert.equal(stripEngineFields({ id: "x", choices: [{ index: 0, delta: { content: "a" } }] }), false);
  assert.equal(stripEngineFields(null), false);
  assert.equal(stripEngineFields([1]), false);
  assert.equal(stripEngineFields("x"), false);
});

test("isCustomProvider: only providers with a stored baseURL", () => {
  const eff = { providers: { mine: { baseURL: "http://h/v1" }, openai: { credential: {} } } };
  assert.equal(isCustomProvider(eff, "mine"), true);
  assert.equal(isCustomProvider(eff, "openai"), false);
  assert.equal(isCustomProvider(eff, "missing"), false);
  assert.equal(isCustomProvider(undefined, "mine"), false);
});
