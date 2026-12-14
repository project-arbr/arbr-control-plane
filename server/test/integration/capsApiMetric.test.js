"use strict";
// POST /api/caps accepts metric: "requests" (a request quota), so a request quota can be created through the admin
// API, not only in code. Without it the field was dropped and every cap became a USD budget.
process.env.ARBR_ADMIN_KEY = "test-master-key";

const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { MongoMemoryServer } = require("mongodb-memory-server");
const mongoose = require("mongoose");
const express = require("express");
const supertest = require("supertest");

const adminAuth = require("../../src/api/adminAuth");
const apiRoutes = require("../../src/api/routes");
const Cap = require("../../src/models/Cap");
const CapSpend = require("../../src/models/CapSpend");
const capEngine = require("../../src/routing/capEngine");

let mongod, agent;
const auth = { Authorization: "Bearer test-master-key" };

before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  const app = express();
  app.use(express.json());
  app.use("/api", adminAuth.middleware, apiRoutes);
  agent = supertest(app);
});
after(async () => { await mongoose.disconnect(); await mongod.stop(); });
beforeEach(async () => { await Cap.deleteMany({}); await CapSpend.deleteMany({}); capEngine.invalidate(); });

test("a cap created with metric requests is a request quota and blocks at the limit", async () => {
  const res = await agent.post("/api/caps").set(auth)
    .send({ dimension: "user", value: "free:u1", period: "day", metric: "requests", limit: 2, action: "block" });
  assert.equal(res.status, 200);
  assert.equal(res.body.metric, "requests");

  const ctx = { userId: "free:u1" };
  await capEngine.recordRequest(ctx);
  assert.equal(await capEngine.enforcement(ctx), null);
  await capEngine.recordRequest(ctx);
  assert.equal((await capEngine.enforcement(ctx))?.action, "block");
  assert.equal(await capEngine.enforcement({ userId: "free:u2" }), null, "another user is not affected");
});

test("without metric a cap stays a USD budget", async () => {
  const res = await agent.post("/api/caps").set(auth).send({ limit: 5 });
  assert.equal(res.status, 200);
  assert.equal(res.body.metric, "spend");
});

test("an unknown metric is rejected", async () => {
  const res = await agent.post("/api/caps").set(auth).send({ limit: 5, metric: "tokens" });
  assert.equal(res.status, 400);
});
