// App bootstrap: connect Mongo, mount the gateway + admin API, start listening.
const http = require("http");
const path = require("path");
const fs = require("fs");
const express = require("express");
const cors = require("cors");
const cookieParser = require("cookie-parser");
const mongoose = require("mongoose");
const { config, describe, assertProductionReady, PROVIDERS } = require("./config");
const secretResolver = require("./security/secretResolver");
const registry = require("./pricing/registry");
const { TASK_CATALOG } = require("./classify/classifier");
const { handleChat } = require("./gateway/handler");
const { handleOpenAICompat } = require("./gateway/openaiCompat");
const readTokenAuth = require("./gateway/readTokenAuth");
const usageRoutes = require("./api/routes/usage");
const embedRoutes = require("./api/routes/embed");
const selfKeyAuth = require("./gateway/selfKeyAuth");
const selfKeyRoutes = require("./api/routes/selfKey");
const { handleEmbeddings, listEmbeddingModels } = require("./gateway/embeddings");
const { handleIngest } = require("./gateway/ingest");
const { handleUpgrade, closeAll: closeRealtimeSessions } = require("./gateway/wsAuth");
const { purgeOldRecords } = require("./maintenance/purge");
const { backfillInternalKind } = require("./maintenance/backfillInternalKind");
const { migrateCredentialAliases } = require("./maintenance/migrateCredentialAliases");
const errorAlertMonitor = require("./routing/errorAlertMonitor");
const canaryMonitor = require("./routing/canaryMonitor");
const evalWorker = require("./eval/worker");
const { supportsTools } = require("./gateway/capabilities");
const { visibleModelsFor } = require("./routing/guards");
const auth = require("./gateway/auth");
const adminAuth = require("./api/adminAuth");
const adminRateLimit = require("./api/adminRateLimit");
const csrf = require("./api/csrf");
const apiRoutes = require("./api/routes");
const authRoutes = require("./api/routes/auth");
const connections = require("./providers/connections");
const { computeReadiness } = require("./health/readiness");
const telemetry = require("./telemetry");
const { runWithConnection } = require("./db/context");
const { ALL_ON } = require("./cloud/entitlements");

// Single-tenant defaults for buildApp's tenancy hooks. The open-source server always uses these,
// so every request runs on the one global connection with all features on — unchanged behavior.
// arbr-cloud passes per-tenant hooks via mountCore() instead.
const defaultResolveTenantDb = () => mongoose.connection;
const defaultEntitlements = () => ALL_ON;

// Built dashboard (created by `npm --prefix web run build`). When present, the
// server serves it on the same port — single-port production / Docker.
const WEB_DIST = path.resolve(__dirname, "../../web/dist");
// Computed once at load; used by buildApp (to serve the SPA) and start() (boot log).
const hasWeb = fs.existsSync(path.join(WEB_DIST, "index.html"));

// Set by installShutdownHandlers on the first SIGTERM/SIGINT; read by
// GET /health/ready so readiness (unlike liveness) can correctly reflect a
// server that's draining in-flight requests before exit.
let isShuttingDown = false;

async function start() {
  // Fail closed before any network bind when running as production.
  assertProductionReady();

  // Resolve any credential-shaped env var that holds a secret-manager
  // reference (gcp-sm://...) instead of a literal — before Mongo connects
  // or anything else reads a credential, same fail-closed timing as
  // assertProductionReady() above. A no-op when every value is a literal
  // (every existing deployment, forever, unless it opts into a reference).
  const secretEnvVarNames = ["ARBR_ADMIN_KEY", "ARBR_ENCRYPTION_KEY",
    ...Object.values(PROVIDERS).flatMap((p) => Object.values(p.env))];
  const { failures } = await secretResolver.refreshAll(secretEnvVarNames);
  secretResolver.assertResolvedOrThrow(failures, config.isProduction);
  secretResolver.startPeriodicRefresh(secretEnvVarNames);

  await mongoose.connect(config.mongoUri);
  await registry.init(); // seed ModelEntry if empty + warm in-memory cache
  await backfillInternalKind(); // idempotent; no-op after the first run
  await migrateCredentialAliases(); // idempotent; drops the pre-multi-key unique provider index
  telemetry.init(); // OTLP trace export — a no-op unless ARBR_OTEL_ENABLED is set
  require("./currency/fx").startAutoRefresh(); // live USD→display-currency rate (no-op for USD)

  // Production: force data-plane API keys on so anonymous /v1 calls are rejected.
  if (config.isProduction) {
    const Settings = require("./models/Settings");
    const s = await Settings.get();
    if (!s.requireApiKey) {
      s.requireApiKey = true;
      await s.save();
      Settings.invalidateCache();
      console.warn("[boot] production: requireApiKey forced ON (data-plane keys required).");
    }
  }

  const app = buildApp();
  startBackgroundJobs();
  const server = http.createServer(app);
  server.on("upgrade", handleUpgrade);
  server.listen(config.port, config.host, () => {
    // describe() masks the one credential-bearing value it prints
    // (MONGO_URI, via maskMongoUri in config.js); everything else in the
    // boot summary is non-secret operational config (ports, auth mode,
    // issuer URL) meant to be visible in server logs.
    // codeql[js/clear-text-logging]
    console.log("\n" + describe() + "\n");
    console.log(`  ready:       http://localhost:${config.port}`);
    console.log(`  gateway:     POST http://localhost:${config.port}/v1/chat`);
    console.log(`  api:         http://localhost:${config.port}/api/status`);
    if (hasWeb) console.log(`  dashboard:   http://localhost:${config.port}/`);
    else console.log(`  dashboard:   run "npm run dev" (Vite on :${process.env.WEB_PORT || 5173})`);
    console.log("");
  });
  installShutdownHandlers({ server });
}

// buildApp: the full Express app (gateway + admin + dashboard) plus boot-time background jobs.
// The tenancy hooks default to single-tenant (global connection, all features on), so the
// open-source server is byte-for-byte unchanged. arbr-cloud calls this via mountCore() with
// per-tenant hooks to serve many accounts from one process (database-per-tenant).
function buildApp({ resolveTenantDb = defaultResolveTenantDb, entitlements = defaultEntitlements } = {}) {
  const app = express();
  // Behind a reverse proxy (nginx/ALB) this yields correct client IPs + proto.
  app.set("trust proxy", true);
  app.use(cors({
    origin: config.corsOrigin,
    // Sessions (F-04) ride in an httpOnly cookie — the browser only attaches it
    // cross-origin (Vite :5173 → server :4100 in dev) when both this and the
    // fetch call (see web/src/api.js) opt into credentialed requests.
    credentials: true,
    exposedHeaders: ["X-Arbr-Request-ID", "X-Arbr-Model", "X-Arbr-Provider", "X-Arbr-Routing", "X-Arbr-Task-Type"],
  }));
  app.use(express.json({ limit: "2mb" }));
  // CSRF protection IS applied — see csrf.protection two lines below (double-submit
  // cookie via csrf-csrf, tested in server/test/integration/csrf.test.js). CodeQL
  // does not model csrf-csrf the way it models csurf, so js/missing-token-validation
  // flags this cookie middleware. It is a false positive and is dismissed as such in
  // code scanning (inline // codeql[...] comments are not honored by this setup).
  app.use(cookieParser());
  // Mounted globally so every route is structurally CSRF-protected; only
  // requests carrying a session cookie are actually validated (see csrf.js).
  app.use(csrf.protection);

  // Liveness. `demoMode` reflects the EFFECTIVE provider state (env creds +
  // dashboard-connected creds), matching the console and gateway routing — not
  // just the boot-time env snapshot. Falls back to the boot flag if the
  // connection store is momentarily unavailable: liveness must never depend on
  // the DB being reachable.
  app.get("/health", async (_req, res) => {
    let demoMode = config.demoMode;
    try { demoMode = (await connections.effective()).demoMode; } catch { /* keep boot-time fallback */ }
    res.json({ ok: true, demoMode });
  });

  // Readiness (distinct from liveness above): can legitimately fail — a
  // load balancer/orchestrator should stop routing new traffic here without
  // treating the instance as dead. Draining during shutdown or a
  // disconnected Mongo both fail this; neither means the process is unhealthy.
  app.get("/health/ready", (_req, res) => {
    const { ready, reason } = computeReadiness({
      isShuttingDown, mongoReadyState: mongoose.connection.readyState,
    });
    res.status(ready ? 200 : 503).json({ ok: ready, ready, reason });
  });

  // Tenancy seam: scope every request below to its tenant's database + entitlements. In OSS both
  // hooks are single-tenant defaults (the one global connection, all features on), so this is a
  // transparent pass-through. Health checks above are intentionally NOT scoped (global liveness).
  app.use((req, res, next) => {
    let conn, ent;
    try { ent = entitlements(req); conn = resolveTenantDb(req); }
    catch (e) { return res.status(e.statusCode || 500).json({ error: e.code || "tenant_unavailable", message: String(e.message || e) }); }
    req.entitlements = ent;
    // Warm THIS tenant's model registry before dispatching (the registry cache is per-connection, and
    // the hosted mount never runs registry.init(), so without this it would be empty after a restart).
    // AsyncLocalStorage carries through the await, so next() and every downstream registry read run in
    // the tenant connection with its models loaded. Null-safe: a load failure degrades to empty, not an error.
    runWithConnection(conn, async () => {
      try { await registry.ensureLoaded(); } catch (e) { console.warn("[registry] ensureLoaded failed:", e.message); }
      next();
    });
  });

  // The unified AI gateway — one endpoint for all AI requests.
  // API-key auth (data plane only): validates presented keys, binds attribution,
  // enforces per-key rate limits; anonymous calls allowed until requireApiKey is on.
  app.post("/v1/chat", auth.middleware, handleChat);

  // OpenAI-compatible endpoint — any client that speaks the OpenAI spec can use Arbr.
  app.post("/v1/chat/completions", auth.middleware, handleOpenAICompat);

  // Scoped, read-only usage API — a "read" token sees ONLY its own application
  // (+ optional user) analytics. Guarded by readTokenAuth (not the admin key), so a
  // partner app can expose per-end-user usage without proxying through ARBR_ADMIN_KEY.
  app.use("/v1/usage", adminRateLimit.middleware, readTokenAuth.middleware, usageRoutes);

  // Embeddable widgets — a partner iframes /embed/usage#token=ab_read_… to show an end
  // user their own usage chart. Public page; the read token (in the URL fragment, never
  // sent to the server) gates the data, and the page fetches /v1/usage same-origin.
  app.use("/embed", embedRoutes);

  // Self-service key management — the caller authenticates with the key itself and can
  // view / rotate / revoke ONLY that key, no admin role. Lets a key's own holder rotate
  // a compromised key without an operator.
  app.use("/v1/key", adminRateLimit.middleware, selfKeyAuth.middleware, selfKeyRoutes);

  // OpenAI-compatible embeddings endpoint — routes to the appropriate provider
  // (Gemini or OpenAI-compat) based on the model ID, with full observability.
  app.post("/v1/embeddings", auth.middleware, handleEmbeddings);

  // Observe-only ingestion (F-01) — report request metadata for calls that
  // already happened elsewhere (a partner's own gateway, LiteLLM, ...) with no
  // live provider call. requireApiKey's "anonymous OK" default doesn't apply
  // here (see handleIngest) — ingestion always needs a real key.
  app.post("/v1/ingest", auth.middleware, handleIngest);

  // OpenAI-compatible model discovery — returns only models whose provider is
  // currently connected (live), with a toolCallSupported flag so clients know
  // whether to enable the Search / function-calling UI for each model.
  //
  // Tool call support rules (mirrors openaiCompat.js):
  //   • OpenAI-compat providers (openai/deepseek/moonshot/xai/groq/mistral/litellm): yes — raw proxy
  //   • bedrock-nova + Amazon Nova model IDs: yes — via ChatBedrockConverse.bindTools()
  //   • Everything else (gemini/anthropic/non-Nova bedrock): no — returns 501 today
  //
  // A key with an allow-list sees only the models it may call (see visibleModelsFor).
  app.get("/v1/models", auth.middleware, async (req, res) => {
    try {
      const eff = await connections.effective();
      const liveSet = new Set(eff.liveIds);
      const visible = visibleModelsFor(req.apiKey);
      const canSee = (id) => !visible || visible.has(id);
      // Chat models only. Embedding / media rows (chatCapable === false) are not usable on
      // /v1/chat/completions, and listing them here made clients pick models the endpoint
      // rejects — e.g. nvidia/* embeddings that /v1/embeddings can't resolve either.
      const chatModels = registry.listModels()
        .filter((m) => liveSet.has(m.provider) && m.chatCapable !== false && canSee(m.id));
      const chatData = chatModels.map((m) => ({
        id: m.id,
        object: "model",
        type: "chat",
        created: m.createdAt ? Math.floor(new Date(m.createdAt).getTime() / 1000) : 0,
        owned_by: m.provider,
        provider: m.provider,
        label: m.label || m.id,
        tier: m.tier,
        inputPer1M: m.inputPer1M,
        outputPer1M: m.outputPer1M,
        toolCallSupported: supportsTools(m.provider, m.id),
      }));
      // Embedding models the /v1/embeddings resolver actually accepts, so embeddings are
      // discoverable (they are not in the ModelEntry registry). Tagged type:"embedding".
      const embeddingData = listEmbeddingModels(eff.liveIds).filter((m) => canSee(m.id)).map((m) => ({
        id: m.id,
        object: "model",
        type: "embedding",
        created: 0,
        owned_by: m.provider,
        provider: m.provider,
        label: m.id,
        dimensions: m.dimensions,
        toolCallSupported: false,
      }));
      res.json({ object: "list", data: [...chatData, ...embeddingData] });
    } catch (err) {
      res.status(500).json({ error: "internal_error", message: String(err.message || err) });
    }
  });

  // Task type discovery — lists all supported task types with tier and description.
  app.get("/v1/task-types", auth.middleware, (_req, res) => {
    res.json({ object: "list", data: TASK_CATALOG });
  });

  // Provider discovery — lists which providers are live (no credentials exposed).
  // A key with an allow-list sees only the providers serving its models, and only those models.
  app.get("/v1/providers", auth.middleware, async (req, res) => {
    try {
      const eff = await connections.effective();
      const visible = visibleModelsFor(req.apiKey);
      const allModels = registry.listModels().filter((m) => !visible || visible.has(m.id));
      const data = eff.liveIds.map((id) => {
        const providerModels = allModels.filter((m) => m.provider === id).map((m) => m.id);
        return { id, models: providerModels };
      }).filter((p) => !visible || p.models.length > 0);
      res.json({ object: "list", data });
    } catch (err) {
      res.status(500).json({ error: "internal_error", message: String(err.message || err) });
    }
  });

  // Identity endpoints (login/callback/logout/mode/me) — must be reachable
  // before a session exists, so mounted ahead of adminAuth.middleware.
  app.use("/api/auth", adminRateLimit.middleware, authRoutes);

  // Dashboard / admin API — master-key or per-user identity gated (see
  // adminAuth.js), rate-limited per source IP (see adminRateLimit.js).
  app.use("/api", adminRateLimit.middleware, adminAuth.middleware, apiRoutes);

  // Serve the built dashboard if it exists (single-port mode). hasWeb is module-level.
  if (hasWeb) {
    app.use(express.static(WEB_DIST));
    app.get(/^\/(?!api|v1|health).*/, (_req, res) => {
      res.sendFile(path.join(WEB_DIST, "index.html"));
    });
  }

  // Error handler. Respects a thrown error's own status (e.g. csrf-csrf's
  // ForbiddenError is a real 403, not a server fault) instead of flattening
  // everything to 500.
  app.use((err, _req, res, _next) => {
    const status = err.status || err.statusCode || 500;
    if (status >= 500) console.error("[api] error:", err);
    res.status(status).json({ error: err.code || "internal_error", message: String(err.message || err) });
  });

  return app;
}

// Boot-time background jobs — start once per process, in start() (not buildApp), so merely
// building the app (arbr-cloud, tests) never starts timers or fires queries.
function startBackgroundJobs() {
  // Daily purge of request records older than the configured retention window.
  // Runs immediately on startup (catches any overdue records), then every 24h.
  purgeOldRecords();
  setInterval(purgeOldRecords, 24 * 60 * 60 * 1000);
  // Error-rate alerting: checks rolling 1-hour error rate every 5 min and fires
  // the governance webhook when the threshold is exceeded.
  errorAlertMonitor.start();
  // Canary auto-rollback: every 5 min, roll back any active routing experiment that
  // breaches its guardrails (error rate, latency, cost saving, shadow worse-rate).
  canaryMonitor.start();
  // Eval replay worker: picks up queued eval runs (survives restarts; setImmediate did not).
  evalWorker.start();
}

// Graceful shutdown.
//
// Ordering matters. Every RequestRecord is written from a detached setImmediate
// scheduled AFTER the response is sent (see logging/logger.js), so stopping the
// process the moment the socket closes loses the log line for the last requests
// served. Draining briefly after server.close() is what makes those writes land.
const SHUTDOWN_DRAIN_MS = 250;
const SHUTDOWN_FORCE_MS = 15_000; // under Kubernetes' 30s default grace period
// server.close() stops accepting new connections immediately — a readiness
// probe reporting "not ready" is only useful to an orchestrator if there's a
// window where the server still accepts traffic while reporting that,
// giving a load balancer time to notice and stop routing here first.
const READINESS_GRACE_MS = 3_000;

// The daily purge interval is deliberately not cleared: this always ends in
// process.exit(0), and a 24h timer cannot fire inside the drain window.
function installShutdownHandlers({ server }) {
  let shuttingDown = false;

  async function shutdown(signal) {
    if (shuttingDown) return; // a second Ctrl-C shouldn't re-enter
    shuttingDown = true;
    isShuttingDown = true; // module-level: read by GET /health/ready
    console.log(`\n[shutdown] ${signal} received — draining…`);

    const force = setTimeout(() => {
      console.error(`[shutdown] still busy after ${SHUTDOWN_FORCE_MS}ms — forcing exit`);
      process.exit(1);
    }, SHUTDOWN_FORCE_MS);
    if (force.unref) force.unref();

    try {
      // 1 · Report not-ready while STILL accepting traffic, so a
      //     readiness-polling load balancer can drain us before we actually
      //     stop listening (see READINESS_GRACE_MS above).
      await new Promise((resolve) => setTimeout(resolve, READINESS_GRACE_MS));

      // 2 · Stop accepting connections; let in-flight responses finish.
      await new Promise((resolve) => server.close(resolve));

      // 3 · server.close() leaves established WebSockets open — end them explicitly.
      const closed = closeRealtimeSessions();
      if (closed > 0) console.log(`[shutdown] closed ${closed} realtime session(s)`);

      // 4 · Let the detached logger.write callbacks for those responses run.
      await new Promise((resolve) => setTimeout(resolve, SHUTDOWN_DRAIN_MS));

      // 5 · Stop background work before tearing down its dependencies.
      errorAlertMonitor.stop();
      canaryMonitor.stop();
      evalWorker.stop();

      // 6 · Flush and shut down the OTel exporter, so spans buffered for the drained
      // writes above are exported before the process exits (a no-op when disabled).
      await telemetry.shutdown();

      // 7 · Mongo last — the drained writes above need it alive.
      await mongoose.disconnect();
      console.log("[shutdown] clean");
    } catch (err) {
      console.error("[shutdown] error while draining:", err.message);
    }

    clearTimeout(force);
    process.exit(0);
  }

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

// Only auto-start when run directly (node src/index.js). When required — e.g. arbr-cloud
// importing mountCore()/buildApp() — do nothing; the caller controls boot and listening.
if (require.main === module) {
  start().catch((err) => {
    console.error("Failed to start Arbr Control Plane:", err);
    process.exit(1);
  });
}

module.exports = { start, buildApp };
