"use strict";
/**
 * Metering integrity on /v1/chat/completions through a custom (vLLM-like) provider:
 * - a key bound to a user keeps it: body.user and x-arbr-user-id can't re-attribute the request;
 *   an unbound key still takes them;
 * - a stream is metered even when the client doesn't ask for usage, and the client doesn't get
 *   the usage-only event it didn't ask for; a client that asks still gets it;
 * - the max-tokens guardrail also clamps max_completion_tokens, and fills in a limit when both are
 *   omitted (custom providers only).
 * The fake upstream behaves like vLLM: it sends usage on a stream only when include_usage is true.
 * Uses MONGO_URI_TEST or a local mongod; skips without one.
 */
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const mongoose = require("mongoose");

process.env.ARBR_ADMIN_KEY = "";

let agent, skip = false, RequestRecord, auth;
const MODEL = "metering-test-model";
const GUARDRAIL = 100;

const up = { server: null, port: 0, last: null };
up.server = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    const body = JSON.parse(raw || "{}");
    up.last = body;
    const usage = { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 };
    if (body.stream) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "hello" } }] })}\n\n`);
      if (body.stream_options?.include_usage === true) res.write(`data: ${JSON.stringify({ choices: [], usage })}\n\n`);
      return res.end("data: [DONE]\n\n");
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ id: "x", object: "chat.completion", model: body.model,
      choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }], usage }));
  });
});

before(async () => {
  try {
    const uri = process.env.MONGO_URI_TEST || "mongodb://127.0.0.1:27017/arbr-metering-test";
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 3000 });
    await mongoose.connection.db.dropDatabase();
  } catch (err) {
    skip = true;
    console.warn("[metering] skipping, no Mongo available:", err.message);
    return;
  }
  await new Promise((r) => up.server.listen(0, "127.0.0.1", () => { up.port = up.server.address().port; r(); }));
  const supertest = require("supertest");
  const { mountCore } = require("../../src/cloud");
  const ModelEntry = require("../../src/models/ModelEntry");
  const pricing = require("../../src/pricing/registry");
  RequestRecord = require("../../src/models/RequestRecord");
  auth = require("../../src/gateway/auth");
  agent = supertest(mountCore());
  const r = await agent.post("/api/custom-providers").send({
    id: "meter", label: "Meter", baseURL: `http://127.0.0.1:${up.port}/v1`, apiKey: "k",
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  await ModelEntry.create({ id: MODEL, provider: "meter", label: MODEL, tier: "mid", inputPer1M: 1, outputPer1M: 2 });
  await pricing.reload();
  const g = await agent.patch("/api/governance").send({ maxTokensGuardrail: GUARDRAIL });
  assert.equal(g.status, 200, JSON.stringify(g.body));
});

after(async () => {
  up.server.close();
  if (mongoose.connection.readyState) {
    await mongoose.connection.db.dropDatabase().catch(() => {});
    await mongoose.disconnect().catch(() => {});
  }
});

beforeEach(async () => {
  if (skip) return;
  up.last = null;
  await RequestRecord.deleteMany({});
});

const maybeSkip = (t) => { if (skip) { t.skip("no Mongo"); return true; } return false; };

async function makeKey(extra = {}) {
  const r = await agent.post("/api/keys").send({ name: "meter-key", application: "meter-app", ...extra });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  auth.invalidate();
  return r.body.key;
}

const chat = (key, extra = {}, headers = {}) => {
  let req = agent.post("/v1/chat/completions").set("Authorization", `Bearer ${key}`);
  for (const [k, v] of Object.entries(headers)) req = req.set(k, v);
  return req.send({ model: MODEL, messages: [{ role: "user", content: "hi" }], max_tokens: 10, ...extra });
};

// The request log is written on setImmediate; wait for the one record.
async function lastRecord() {
  for (let i = 0; i < 50; i++) {
    const rec = await RequestRecord.findOne({}).sort({ timestamp: -1 }).lean();
    if (rec) return rec;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("no request record written");
}

const events = (text) => text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim());

test("a key bound to a user keeps it: body.user can't re-attribute the request", async (t) => {
  if (maybeSkip(t)) return;
  const key = await makeKey({ userId: "owner-1", department: "dept-1" });
  const r = await chat(key, { user: "someone-else", "x-arbr-department": "other-dept" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const rec = await lastRecord();
  assert.equal(rec.userId, "owner-1");
  assert.equal(rec.department, "dept-1");
});

test("a key bound to a user keeps it: the x-arbr-user-id header can't re-attribute either", async (t) => {
  if (maybeSkip(t)) return;
  const key = await makeKey({ userId: "owner-2" });
  const r = await chat(key, {}, { "x-arbr-user-id": "someone-else" });
  assert.equal(r.status, 200);
  assert.equal((await lastRecord()).userId, "owner-2");
});

test("an unbound key still takes the end user from body.user, as before", async (t) => {
  if (maybeSkip(t)) return;
  const key = await makeKey();
  const r = await chat(key, { user: "end-user-7" });
  assert.equal(r.status, 200);
  assert.equal((await lastRecord()).userId, "end-user-7");
});

test("a stream without include_usage is still metered, and the client gets no usage event", async (t) => {
  if (maybeSkip(t)) return;
  const key = await makeKey({ userId: "owner-3" });
  const r = await chat(key, { stream: true }).buffer(true).parse((res, cb) => {
    let d = ""; res.on("data", (c) => { d += c; }); res.on("end", () => cb(null, d));
  });
  assert.equal(r.status, 200);
  assert.equal(up.last.stream_options?.include_usage, true, "upstream must be asked for usage");
  const ev = events(r.body);
  assert.ok(ev.includes("[DONE]"));
  assert.ok(ev.some((e) => e !== "[DONE]" && JSON.parse(e).choices?.[0]?.delta?.content === "hello"));
  assert.ok(!ev.some((e) => e !== "[DONE]" && JSON.parse(e).usage), "client didn't ask for usage, so must not get it");
  const rec = await lastRecord();
  assert.equal(rec.promptTokens, 11);
  assert.equal(rec.completionTokens, 5);
  assert.ok(rec.totalCost > 0, "streamed request must be costed");
});

test("a stream that asks for usage still receives it", async (t) => {
  if (maybeSkip(t)) return;
  const key = await makeKey();
  const r = await chat(key, { stream: true, stream_options: { include_usage: true } }).buffer(true).parse((res, cb) => {
    let d = ""; res.on("data", (c) => { d += c; }); res.on("end", () => cb(null, d));
  });
  assert.equal(r.status, 200);
  const usageEvents = events(r.body).filter((e) => e !== "[DONE]" && JSON.parse(e).usage);
  assert.equal(usageEvents.length, 1);
  assert.equal((await lastRecord()).completionTokens, 5);
});

test("an omitted output limit is filled in with the guardrail for a custom provider", async (t) => {
  if (maybeSkip(t)) return;
  const key = await makeKey();
  const r = await agent.post("/v1/chat/completions").set("Authorization", `Bearer ${key}`)
    .send({ model: MODEL, messages: [{ role: "user", content: "hi" }] });
  assert.equal(r.status, 200);
  assert.equal(up.last.max_tokens, GUARDRAIL);
});

test("max_completion_tokens above the guardrail is clamped, so it can't bypass the max_tokens clamp", async (t) => {
  if (maybeSkip(t)) return;
  const key = await makeKey();
  const r = await agent.post("/v1/chat/completions").set("Authorization", `Bearer ${key}`)
    .send({ model: MODEL, messages: [{ role: "user", content: "hi" }], max_completion_tokens: 5000 });
  assert.equal(r.status, 200);
  assert.equal(up.last.max_completion_tokens, GUARDRAIL);
  assert.equal(up.last.max_tokens, undefined, "a limit the client set is not duplicated");
});

test("a limit under the guardrail is left as sent", async (t) => {
  if (maybeSkip(t)) return;
  const key = await makeKey();
  const r = await chat(key, { max_tokens: 10 });
  assert.equal(r.status, 200);
  assert.equal(up.last.max_tokens, 10);
});

test("a non-boolean stream value is rejected, so it can't get an unmetered answer", async (t) => {
  if (maybeSkip(t)) return;
  const key = await makeKey();
  for (const v of ["false", "true", 0, 1, {}]) {
    const r = await chat(key, { stream: v });
    assert.equal(r.status, 400, `stream=${JSON.stringify(v)}`);
    assert.equal(r.body.error.param, "stream");
  }
  assert.equal(up.last, null, "nothing reached the upstream");
  const ok = await chat(key, { stream: false });
  assert.equal(ok.status, 200);
});
