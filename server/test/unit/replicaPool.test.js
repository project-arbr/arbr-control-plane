"use strict";
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { config } = require("../../src/config");
const pool = require("../../src/gateway/replicaPool");

// eff as connections.effective() shapes it: custom providers carry baseURL, pool and draining.
function eff(overrides = {}) {
  const custom = (pool_, extra = {}) => ({ baseURL: "http://x/v1", pool: pool_, draining: false, ...extra });
  return {
    providers: {
      openai: { credential: {} },
      a: custom("qwen"),
      b: custom("qwen"),
      c: custom("qwen"),
      solo: custom(null),
      other: custom("glm"),
      ...overrides,
    },
  };
}

beforeEach(() => pool._reset());

test("a provider without a pool is its own only member", () => {
  assert.deepEqual(pool.members("solo", eff()), ["solo"]);
  assert.deepEqual(pool.order("solo", eff()), ["solo"]);
  assert.deepEqual(pool.order("openai", eff()), ["openai"]);
});

test("members are every live custom provider with the same pool name", () => {
  assert.deepEqual(pool.members("b", eff()), ["a", "b", "c"]);
  assert.deepEqual(pool.members("other", eff()), ["other"]);
});

test("idle members rotate so load spreads evenly", () => {
  const firsts = [];
  for (let i = 0; i < 6; i++) firsts.push(pool.order("a", eff())[0]);
  assert.deepEqual(firsts.sort(), ["a", "a", "b", "b", "c", "c"]);
});

test("the member with the fewest requests in flight goes first", () => {
  pool.acquire("a"); pool.acquire("a"); pool.acquire("b");
  assert.equal(pool.order("a", eff())[0], "c");
  pool.release("a"); pool.release("a");
  assert.notEqual(pool.order("a", eff())[0], "b", "b still has one in flight; a and c have none");
});

test("a failed member cools down and goes last, then returns after the cooldown", () => {
  const now = 1_000_000;
  pool.reportFailure("a", now);
  const during = pool.order("a", eff(), now + 1);
  assert.equal(during[during.length - 1], "a");
  assert.equal(during.length, 3, "a cooling member is still tried as a last resort");
  const snap = pool.snapshot(eff(), now + config.replicaCooldownMs + 1).find((r) => r.provider === "a");
  assert.equal(snap.healthy, false, "after the cooldown it is recovering, not yet healthy");
  assert.equal(snap.recovering, true);
});

test("a recovering member gets exactly one trial request at a time", () => {
  const now = 1_000_000;
  const after = now + config.replicaCooldownMs + 1;
  pool.reportFailure("a", now);
  const first = pool.order("a", eff(), after);
  assert.equal(first[0], "a", "the first request after the cooldown tries the recovering member first");
  for (let i = 0; i < 5; i++) {
    const next = pool.order("a", eff(), after + 10 + i);
    assert.equal(next[next.length - 1], "a", "while the trial is out, others try it only as a last resort");
    assert.notEqual(next[0], "a");
  }
});

test("a successful trial makes the member healthy again; a failed one cools it down again", () => {
  const now = 1_000_000;
  const after = now + config.replicaCooldownMs + 1;
  pool.reportFailure("a", now);
  pool.order("a", eff(), after);              // claims the trial
  pool.reportSuccess("a");
  assert.equal(pool.snapshot(eff(), after + 1).find((r) => r.provider === "a").healthy, true);
  pool.reportFailure("b", now);
  pool.order("a", eff(), after);              // claims b's trial (a is healthy now)
  pool.reportFailure("b", after + 5);
  const b = pool.snapshot(eff(), after + 6).find((r) => r.provider === "b");
  assert.equal(b.recovering, false);
  assert.ok(b.cooldownRemainingMs > 0, "a failed trial starts a fresh cooldown");
});

test("a trial whose request never reports back is released after its expiry", () => {
  const now = 1_000_000;
  const after = now + config.replicaCooldownMs + 1;
  pool.reportFailure("a", now);
  pool.order("a", eff(), after);              // trial claimed, never reported
  const later = pool.order("a", eff(), after + 60_001);
  assert.equal(later[0], "a", "the trial is offered again once the claim expires");
});

test("success clears a member's failure streak", () => {
  pool.reportFailure("b", 5);
  pool.reportSuccess("b");
  const snap = pool.snapshot(eff(), 6).find((r) => r.provider === "b");
  assert.equal(snap.consecutiveFailures, 0);
  assert.equal(snap.healthy, true);
  assert.equal(snap.served, 1);
  assert.equal(snap.failed, 1);
});

test("a draining member is never tried; all draining leaves nothing to try", () => {
  const e = eff({ b: { baseURL: "http://x/v1", pool: "qwen", draining: true } });
  for (let i = 0; i < 5; i++) assert.equal(pool.order("a", e).includes("b"), false);
  const all = eff({
    a: { baseURL: "http://x/v1", pool: "qwen", draining: true },
    b: { baseURL: "http://x/v1", pool: "qwen", draining: true },
    c: { baseURL: "http://x/v1", pool: "qwen", draining: true },
  });
  assert.deepEqual(pool.order("a", all), []);
});

test("in-flight never goes negative", () => {
  pool.release("a");
  assert.equal(pool.snapshot(eff()).find((r) => r.provider === "a").inFlight, 0);
});

test("only server-side statuses are retried on another member", () => {
  for (const s of [429, 500, 502, 503, 504]) assert.equal(pool.retryableStatus(s), true, String(s));
  for (const s of [200, 400, 401, 404, 422]) assert.equal(pool.retryableStatus(s), false, String(s));
});

test("snapshot lists pooled providers only", () => {
  assert.deepEqual(pool.snapshot(eff()).map((r) => r.provider), ["a", "b", "c", "other"]);
});

test("reachable: an open port is reachable, a black-holed one times out, a recent success skips the check", async () => {
  const net = require("net");
  const srv = net.createServer((s) => s.destroy());
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  assert.equal(await pool.reachable("p-open", `http://127.0.0.1:${port}/v1`), true);
  await new Promise((r) => srv.close(r));
  assert.equal(await pool.reachable("p-closed", `http://127.0.0.1:${port}/v1`), false, "refused");
  // 10.255.255.1 is unroutable: packets are dropped, so only the timeout can answer.
  const t0 = Date.now();
  assert.equal(await pool.reachable("p-silent", "http://10.255.255.1:8000/v1"), false);
  assert.ok(Date.now() - t0 < config.replicaConnectTimeoutMs + 1500);
  pool.reportSuccess("p-silent");
  assert.equal(await pool.reachable("p-silent", "http://10.255.255.1:8000/v1"), true, "answered just now");
});

test("full() is true only at a member's maxInFlight, and 0 means no cap", () => {
  const e = eff({ a: { baseURL: "http://x/v1", pool: "qwen", draining: false, maxInFlight: 2 } });
  assert.equal(pool.full("a", e), false);
  pool.acquire("a"); pool.acquire("a");
  assert.equal(pool.full("a", e), true);
  pool.release("a");
  assert.equal(pool.full("a", e), false);
  for (let i = 0; i < 50; i++) pool.acquire("b");
  assert.equal(pool.full("b", e), false);        // no maxInFlight: never full
  assert.equal(pool.full("openai", e), false);   // built-in providers have no cap
});

test("snapshot reports each member's maxInFlight", () => {
  const e = eff({ a: { baseURL: "http://x/v1", pool: "qwen", draining: false, maxInFlight: 32 } });
  const row = pool.snapshot(e).find((r) => r.provider === "a");
  assert.equal(row.maxInFlight, 32);
});
