"use strict";
/**
 * Model discovery and custom-provider response cleanup, end to end through mountCore():
 *  - GET /v1/models (and /v1/providers) with a key that has allowedModels lists only the
 *    models that key may call, so one tenant never sees another's model ids or prices.
 *  - An admin PATCH of a model's label and prices is what /v1/models reports.
 *  - Responses from a self-hosted (vLLM-like) custom provider lose engine-internal fields,
 *    both as JSON and as SSE chunks, and streaming stays streaming.
 */
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const mongoose = require("mongoose");

process.env.ARBR_ADMIN_KEY = "";

let mongod, app, agent, upstream, port, skip = false;
const BASE = "base-8b", MINE = "base-8b-aaaa1111", OTHER = "base-8b-bbbb2222";

// A fake vLLM that adds the fields vLLM 0.33 adds. In stream mode it sends the first event,
// then waits for `release` before sending the rest, so the test can see the first event
// arrive at the client before the upstream has finished.
let release = null;
function fakeVllm() {
  return http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      const usage = { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 };
      const top = { system_fingerprint: "vllm-0.33.0-deadbeef", kv_transfer_params: null, ec_transfer_params: null, prompt_text: null, prompt_logprobs: null };
      if (body.stream) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const chunk = (delta, extra = {}) => `data: ${JSON.stringify({
          id: "c1", object: "chat.completion.chunk", model: body.model, ...top,
          choices: [{ index: 0, delta, finish_reason: null, routed_experts: null, token_ids: null }], ...extra })}\n\n`;
        res.write(chunk({ role: "assistant", content: "Hel" }));
        new Promise((r) => { release = r; }).then(() => {
          res.write(chunk({ content: "lo" }));
          res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [], usage, ...top })}\n\n`);
          res.end("data: [DONE]\n\n");
        });
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        id: "c1", object: "chat.completion", created: 1, model: body.model, ...top,
        choices: [{ index: 0, message: { role: "assistant", content: "Hello", reasoning_content: null },
          logprobs: null, finish_reason: "stop", stop_reason: null, token_ids: null, routed_experts: null }],
        usage,
      }));
    });
  });
}

before(async () => {
  try {
    const { MongoMemoryServer } = require("mongodb-memory-server");
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
  } catch { skip = true; return; }
  upstream = fakeVllm();
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  port = upstream.address().port;
  const supertest = require("supertest");
  const { mountCore } = require("../../src/cloud");
  const ModelEntry = require("../../src/models/ModelEntry");
  const pricing = require("../../src/pricing/registry");
  app = mountCore();
  agent = supertest(app);
  const r = await agent.post("/api/custom-providers").send({
    id: "pw-test", label: "Self-hosted", baseURL: `http://127.0.0.1:${port}/v1`, apiKey: "k",
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  for (const [id, tier, inP, outP] of [[BASE, "light", 0.04, 0.14], [MINE, "mid", 0.1, 0.4], [OTHER, "mid", 0.1, 0.4]]) {
    await ModelEntry.create({ id, provider: "pw-test", label: id, tier, inputPer1M: inP, outputPer1M: outP });
  }
  await pricing.reload();
});

after(async () => {
  if (release) release();
  if (upstream) upstream.close();
  if (mongoose.connection.readyState) await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

const maybeSkip = (t) => { if (skip) { t.skip("MongoMemoryServer unavailable"); return true; } return false; };
const newKey = async (body) => {
  const r = await agent.post("/api/keys").send({ name: "k", application: "pw", ...body });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.key;
};
const ids = (res) => res.body.data.map((m) => m.id).sort();

test("a key with allowedModels lists only its own models on /v1/models and /v1/providers", async (t) => {
  if (maybeSkip(t)) return;
  const key = await newKey({ allowedModels: [MINE] });
  const models = await agent.get("/v1/models").set("Authorization", `Bearer ${key}`);
  assert.equal(models.status, 200);
  assert.deepEqual(ids(models), [MINE], "no base model, no other tenant's deployment, no embeddings");
  const providers = await agent.get("/v1/providers").set("Authorization", `Bearer ${key}`);
  assert.deepEqual(providers.body.data, [{ id: "pw-test", models: [MINE] }]);
});

test("a key's defaultModel is listed alongside its allow-list", async (t) => {
  if (maybeSkip(t)) return;
  const key = await newKey({ allowedModels: [MINE], defaultModel: BASE });
  const models = await agent.get("/v1/models").set("Authorization", `Bearer ${key}`);
  assert.deepEqual(ids(models), [BASE, MINE].sort());
});

test("unrestricted keys and anonymous calls keep the full list", async (t) => {
  if (maybeSkip(t)) return;
  const key = await newKey({});
  for (const req of [agent.get("/v1/models").set("Authorization", `Bearer ${key}`), agent.get("/v1/models")]) {
    const res = await req;
    assert.equal(res.status, 200);
    for (const id of [BASE, MINE, OTHER]) assert.ok(ids(res).includes(id), `${id} listed`);
  }
});

test("admin PATCH of label and prices is what /v1/models reports; label falls back to the id", async (t) => {
  if (maybeSkip(t)) return;
  const key = await newKey({ allowedModels: [BASE, MINE] });
  const before = await agent.get("/v1/models").set("Authorization", `Bearer ${key}`);
  const mine0 = before.body.data.find((m) => m.id === MINE);
  assert.equal(mine0.label, MINE, "label defaults to the id");

  const p1 = await agent.patch(`/api/models/${MINE}`).send({ label: "SQL tuned v1" });
  assert.equal(p1.status, 200);
  assert.equal(p1.body.inputPer1M, 0.1, "a label-only PATCH leaves prices alone");
  const p2 = await agent.patch(`/api/models/${BASE}`).send({ inputPer1M: 0.1, outputPer1M: 0.4, tier: "mid" });
  assert.equal(p2.status, 200);

  const after = await agent.get("/v1/models").set("Authorization", `Bearer ${key}`);
  const mine = after.body.data.find((m) => m.id === MINE);
  const base = after.body.data.find((m) => m.id === BASE);
  assert.equal(mine.label, "SQL tuned v1");
  assert.deepEqual([base.inputPer1M, base.outputPer1M, base.tier], [0.1, 0.4, "mid"]);
});

test("non-streaming response from a custom provider has no engine fields", async (t) => {
  if (maybeSkip(t)) return;
  const key = await newKey({ allowedModels: [MINE] });
  const res = await agent.post("/v1/chat/completions").set("Authorization", `Bearer ${key}`)
    .send({ model: MINE, messages: [{ role: "user", content: "hi" }] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  for (const k of ["system_fingerprint", "kv_transfer_params", "ec_transfer_params", "prompt_text", "prompt_logprobs"]) {
    assert.equal(k in res.body, false, `${k} removed`);
  }
  const c = res.body.choices[0];
  for (const k of ["routed_experts", "stop_reason", "token_ids"]) assert.equal(k in c, false, `choices[].${k} removed`);
  assert.equal(c.message.content, "Hello");
  assert.equal(c.logprobs, null, "OpenAI fields kept");
  assert.deepEqual(res.body.usage, { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 });
});

test("streaming from a custom provider: chunks are cleaned and the first one arrives before upstream finishes", async (t) => {
  if (maybeSkip(t)) return;
  const key = await newKey({ allowedModels: [MINE] });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const resp = await fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      // Asks for usage: a client that doesn't ask no longer receives the usage-only event (meteringIntegrity.test.js).
      body: JSON.stringify({ model: MINE, stream: true, stream_options: { include_usage: true }, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(resp.status, 200);
    const reader = resp.body.getReader();
    const dec = new TextDecoder();
    let text = "";
    // The upstream is holding the rest of the stream; the first event must already be here.
    while (!text.includes("\n\n")) {
      const { value, done } = await reader.read();
      if (done) break;
      text += dec.decode(value, { stream: true });
    }
    assert.match(text, /"content":"Hel"/, "first chunk relayed before the upstream finished");
    release();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += dec.decode(value, { stream: true });
    }
    const events = text.split("\n\n").filter(Boolean);
    assert.equal(events.at(-1).trim(), "data: [DONE]");
    const chunks = events.slice(0, -1).map((e) => JSON.parse(e.replace(/^data: /, "")));
    assert.equal(chunks.length, 3);
    for (const ch of chunks) {
      for (const k of ["system_fingerprint", "kv_transfer_params", "ec_transfer_params", "prompt_text", "prompt_logprobs"]) {
        assert.equal(k in ch, false, `${k} removed from chunk`);
      }
      for (const c of ch.choices) for (const k of ["routed_experts", "token_ids"]) assert.equal(k in c, false);
    }
    assert.equal(chunks.map((c) => c.choices[0]?.delta?.content || "").join(""), "Hello");
    assert.deepEqual(chunks[2].usage, { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 });
  } finally {
    server.close();
  }
});
