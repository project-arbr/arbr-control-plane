"use strict";
/**
 * Replica pools end to end: /v1/chat/completions → pooled custom providers → fake
 * OpenAI-compatible upstreams. Covers load spreading, failover when a member disappears,
 * cooldown, draining via the admin API, the all-draining 503, streaming retry, and that a
 * client error is not retried. Uses MONGO_URI_TEST or a local mongod; skips without one.
 */
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const mongoose = require("mongoose");

process.env.ARBR_ADMIN_KEY = "";
process.env.ARBR_REPLICA_COOLDOWN_MS = "60000";
process.env.ARBR_REPLICA_INFLIGHT_PROBE_MS = "300";

let agent, skip = false, RequestRecord, replicaPool;
const MODEL = "pool-test-model";

// A fake vLLM: answers chat completions in the mode it is set to, counting requests.
function fakeUpstream(name) {
  const u = { name, mode: "ok", hits: 0, server: null, port: 0, held: [] };
  u.server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      u.hits += 1;
      if (u.mode === "503") { res.writeHead(503, { "Content-Type": "application/json" }); return res.end('{"error":{"message":"busy"}}'); }
      if (u.mode === "400") { res.writeHead(400, { "Content-Type": "application/json" }); return res.end('{"error":{"message":"bad request"}}'); }
      const body = JSON.parse(raw || "{}");
      if (u.mode === "freeze") { u.held.push(res); return; } // accept, then never answer
      if (u.mode === "slow") return setTimeout(() => { u.mode = "ok"; respond(body); }, 400);
      respond(body);
    });
    function respond(body) {
      const usage = { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 };
      if (body.stream) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `hi from ${name}` } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [], usage })}\n\n`);
        return res.end("data: [DONE]\n\n");
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "x", object: "chat.completion", model: body.model,
        choices: [{ index: 0, message: { role: "assistant", content: `hi from ${name}` }, finish_reason: "stop" }], usage }));
    }
  });
  return u;
}
const listen = (u) => new Promise((r) => u.server.listen(0, "127.0.0.1", () => { u.port = u.server.address().port; r(); }));
const ups = { a: fakeUpstream("a"), b: fakeUpstream("b"), solo: fakeUpstream("solo") };
const SOLO_MODEL = "solo-test-model";

before(async () => {
  try {
    const uri = process.env.MONGO_URI_TEST || "mongodb://127.0.0.1:27017/arbr-replica-pool-test";
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 3000 });
    await mongoose.connection.db.dropDatabase();
  } catch (err) {
    skip = true;
    console.warn("[replicaPool] skipping — no Mongo available:", err.message);
    return;
  }
  await listen(ups.a);
  await listen(ups.b);
  await listen(ups.solo);
  const supertest = require("supertest");
  const { mountCore } = require("../../src/cloud");
  const ModelEntry = require("../../src/models/ModelEntry");
  const pricing = require("../../src/pricing/registry");
  RequestRecord = require("../../src/models/RequestRecord");
  replicaPool = require("../../src/gateway/replicaPool");
  agent = supertest(mountCore());

  for (const id of ["a", "b"]) {
    const r = await agent.post("/api/custom-providers").send({
      id: `pool-${id}`, label: `Pool ${id}`, baseURL: `http://127.0.0.1:${ups[id].port}/v1`, apiKey: "k", pool: "Qwen Pool",
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.pool, "qwen-pool");
  }
  await ModelEntry.create({ id: MODEL, provider: "pool-a", label: MODEL, tier: "mid", inputPer1M: 0, outputPer1M: 0 });
  // A custom provider with no pool: must behave exactly as before replica pools existed.
  const r = await agent.post("/api/custom-providers").send({
    id: "solo", label: "Solo", baseURL: `http://127.0.0.1:${ups.solo.port}/v1`, apiKey: "k",
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.pool, "");
  await ModelEntry.create({ id: SOLO_MODEL, provider: "solo", label: SOLO_MODEL, tier: "mid", inputPer1M: 0, outputPer1M: 0 });
  await pricing.reload();
});

after(async () => {
  for (const u of Object.values(ups)) u.server.close();
  if (mongoose.connection.readyState) {
    await mongoose.connection.db.dropDatabase().catch(() => {});
    await mongoose.disconnect().catch(() => {});
  }
});

beforeEach(async () => {
  if (skip) return;
  for (const u of Object.values(ups)) { u.mode = "ok"; u.hits = 0; }
  replicaPool._reset();
  for (const id of ["a", "b"]) await agent.patch(`/api/custom-providers/pool-${id}`).send({ draining: false });
});

const maybeSkip = (t) => { if (skip) { t.skip("no Mongo"); return true; } return false; };
const chat = (extra = {}) => agent.post("/v1/chat/completions")
  .send({ model: MODEL, messages: [{ role: "user", content: "hello" }], ...extra });

test("a provider without a pool behaves as before: one attempt, status relayed, no replica fields", async (t) => {
  if (maybeSkip(t)) return;
  const solo = (extra = {}) => agent.post("/v1/chat/completions")
    .send({ model: SOLO_MODEL, messages: [{ role: "user", content: "hello" }], ...extra });
  await RequestRecord.deleteMany({ model: SOLO_MODEL });
  ups.solo.mode = "ok";
  const ok = await solo();
  assert.equal(ok.status, 200);
  assert.equal(ok.headers["x-arbr-provider"], "solo");
  assert.equal(ok.headers["x-arbr-replica-of"], undefined);
  ups.solo.mode = "503";
  const before = ups.solo.hits;
  const busy = await solo();
  assert.equal(busy.status, 503, "an upstream 503 is relayed, not retried or rewritten");
  assert.equal(ups.solo.hits - before, 1, "exactly one attempt");
  const port = ups.solo.port;
  await new Promise((r) => ups.solo.server.close(r));
  try {
    const gone = await solo();
    assert.equal(gone.status, 502);
    assert.equal(gone.body.error.code, "provider_error");
  } finally {
    await new Promise((r) => ups.solo.server.listen(port, "127.0.0.1", r));
    ups.solo.mode = "ok";
  }
  await new Promise((r) => setTimeout(r, 300));
  const recs = await RequestRecord.find({ model: SOLO_MODEL }).lean();
  assert.equal(recs.length, 3);
  for (const rec of recs) {
    assert.equal(rec.provider, "solo");
    assert.equal(rec.replicaOf, null);
    assert.equal(rec.replicaAttempts, null);
  }
  const pools = (await agent.get("/api/replica-pools")).body;
  assert.ok(!pools.some((p) => p.provider === "solo"), "a provider without a pool is not listed as a pool member");
});

test("requests spread across both members of the pool", async (t) => {
  if (maybeSkip(t)) return;
  const served = [];
  for (let i = 0; i < 6; i++) {
    const r = await chat();
    assert.equal(r.status, 200);
    served.push(r.headers["x-arbr-provider"]);
  }
  assert.equal(ups.a.hits, 3);
  assert.equal(ups.b.hits, 3);
  assert.deepEqual([...new Set(served)].sort(), ["pool-a", "pool-b"]);
});

test("a member that errors is retried on the other, then skipped while it cools down", async (t) => {
  if (maybeSkip(t)) return;
  ups.a.mode = "503";
  for (let i = 0; i < 4; i++) {
    const r = await chat();
    assert.equal(r.status, 200, "the client never sees the failed member");
    assert.match(r.body.choices[0].message.content, /from b/);
  }
  assert.equal(ups.a.hits, 1, "after one failure pool-a is in cooldown and not tried again");
  const health = (await agent.get("/api/replica-pools")).body;
  const a = health.find((h) => h.provider === "pool-a");
  assert.equal(a.healthy, false);
  assert.ok(a.cooldownRemainingMs > 0);
});

test("a member that has gone away entirely is failed over", async (t) => {
  if (maybeSkip(t)) return;
  const port = ups.a.port;
  await new Promise((r) => ups.a.server.close(r)); // connection refused, like a reclaimed host
  try {
    for (let i = 0; i < 3; i++) {
      const r = await chat();
      assert.equal(r.status, 200);
      assert.equal(r.headers["x-arbr-provider"], "pool-b");
    }
  } finally {
    await new Promise((r) => ups.a.server.listen(port, "127.0.0.1", r));
  }
});

test("draining the routed member moves traffic to the pool; the request log records who served", async (t) => {
  if (maybeSkip(t)) return;
  // The registry routes the model to pool-a; draining it must send everything to pool-b.
  const p = await agent.patch("/api/custom-providers/pool-a").send({ draining: true });
  assert.equal(p.body.draining, true);
  await RequestRecord.deleteMany({ model: MODEL });
  for (let i = 0; i < 4; i++) {
    const r = await chat();
    assert.equal(r.status, 200);
    assert.equal(r.headers["x-arbr-replica-of"], "pool-a");
  }
  assert.equal(ups.a.hits, 0);
  assert.equal(ups.b.hits, 4);
  await new Promise((r) => setTimeout(r, 300)); // the request record is written off the hot path
  const recs = await RequestRecord.find({ model: MODEL }).lean();
  assert.equal(recs.length, 4);
  for (const rec of recs) {
    assert.equal(rec.provider, "pool-b");
    assert.equal(rec.replicaOf, "pool-a");
    assert.equal(rec.replicaAttempts, 1);
    assert.equal(rec.completionTokens, 3, "tokens are metered against the member that served");
  }
});

test("a request already in flight when its member starts draining still completes", async (t) => {
  if (maybeSkip(t)) return;
  ups.a.mode = "slow";
  replicaPool.acquire("pool-b"); // make sure the slow member, a, takes the request
  const inFlight = chat();
  const settled = inFlight.then((r) => r); // supertest sends on then()
  await new Promise((r) => setTimeout(r, 100));
  const p = await agent.patch("/api/custom-providers/pool-a").send({ draining: true });
  assert.equal(p.body.draining, true);
  const r = await settled;
  assert.equal(r.status, 200);
  assert.match(r.body.choices[0].message.content, /from a/);
  replicaPool.release("pool-b");
  const next = await chat();
  assert.equal(next.headers["x-arbr-provider"], "pool-b", "new requests avoid the draining member");
});

test("when every member is draining the gateway answers 503 no_replica_available", async (t) => {
  if (maybeSkip(t)) return;
  await agent.patch("/api/custom-providers/pool-a").send({ draining: true });
  await agent.patch("/api/custom-providers/pool-b").send({ draining: true });
  const r = await chat();
  assert.equal(r.status, 503);
  assert.equal(r.body.error.code, "no_replica_available");
  assert.equal(ups.a.hits + ups.b.hits, 0);
});

test("a streaming request is retried on another member before any byte reaches the client", async (t) => {
  if (maybeSkip(t)) return;
  ups.a.mode = "503";
  replicaPool.acquire("pool-b"); // b looks busier, so a (failing) is tried first
  const r = await chat({ stream: true }).buffer(true).parse((res, cb) => {
    let d = ""; res.on("data", (c) => { d += c; }); res.on("end", () => cb(null, d));
  });
  assert.equal(r.status, 200);
  assert.match(r.body, /hi from b/);
  assert.doesNotMatch(r.body, /busy/);
  assert.equal(ups.a.hits, 1);
});

test("a member that freezes mid-request is detected and the request retried elsewhere", async (t) => {
  if (maybeSkip(t)) return;
  ups.a.mode = "freeze";
  replicaPool.acquire("pool-b"); // make sure the request lands on a first
  const port = ups.a.port;
  const t0 = Date.now();
  const pending = chat().then((r) => r);
  await new Promise((r) => setTimeout(r, 200));
  replicaPool.release("pool-b");
  ups.a.server.close(); // the host stops accepting connections; the held request never answers
  try {
    const r = await pending;
    assert.equal(r.status, 200);
    assert.match(r.body.choices[0].message.content, /from b/);
    assert.ok(Date.now() - t0 < 3000, `failed over in ${Date.now() - t0} ms`);
  } finally {
    for (const res of ups.a.held.splice(0)) res.destroy();
    await new Promise((r) => ups.a.server.listen(port, "127.0.0.1", r));
  }
});

test("a slow but healthy member is not interrupted by the in-flight watch", async (t) => {
  if (maybeSkip(t)) return;
  ups.a.mode = "slow"; // answers after 400 ms, longer than the 300 ms watch interval
  replicaPool.acquire("pool-b");
  const r = await chat();
  replicaPool.release("pool-b");
  assert.equal(r.status, 200);
  assert.match(r.body.choices[0].message.content, /from a/);
  assert.equal(ups.b.hits, 0);
});

test("a client error is relayed, not retried, and does not mark the member unhealthy", async (t) => {
  if (maybeSkip(t)) return;
  ups.a.mode = "400";
  ups.b.mode = "400";
  const r = await chat();
  assert.equal(r.status, 400);
  assert.equal(ups.a.hits + ups.b.hits, 1);
  const health = (await agent.get("/api/replica-pools")).body;
  assert.ok(health.every((h) => h.healthy));
});

test("maxInFlight: a full member is skipped, and when every member is full the caller gets 429 with Retry-After", async (t) => {
  if (maybeSkip(t)) return;
  for (const id of ["a", "b"]) {
    const r = await agent.patch(`/api/custom-providers/pool-${id}`).send({ maxInFlight: 1 });
    assert.equal(r.body.maxInFlight, 1);
  }
  assert.equal((await agent.patch("/api/custom-providers/pool-a").send({ maxInFlight: -1 })).status, 400);
  try {
    ups.a.mode = "freeze"; ups.b.mode = "freeze";
    // Two requests hold the two slots (one per member); they never complete.
    const held = [chat().catch(() => {}), chat().catch(() => {})];
    for (let i = 0; i < 40 && ups.a.hits + ups.b.hits < 2; i++) await new Promise((r) => setTimeout(r, 25));
    assert.equal(ups.a.hits + ups.b.hits, 2, "one request on each member");
    const third = await chat();
    assert.equal(third.status, 429);
    assert.equal(third.headers["retry-after"], "1");
    assert.equal(third.body.error.code, "capacity");
    assert.equal(third.body.error.type, "rate_limit_error");
    assert.equal(ups.a.hits + ups.b.hits, 2, "the refused request reached no member");
    void held;
  } finally {
    for (const u of [ups.a, ups.b]) { for (const res of u.held.splice(0)) res.destroy(); }
    for (const id of ["a", "b"]) await agent.patch(`/api/custom-providers/pool-${id}`).send({ maxInFlight: 0 });
  }
});
