// Gateway API-key auth for /v1/* (the data plane). The dashboard/admin API stays
// local-trust this phase.
//
// Behaviour:
//   - A presented key is ALWAYS validated: invalid/revoked → 401.
//   - A valid key binds the request's `application` (trusted attribution — it
//     overrides whatever the body claims) and enforces the key's rpm limit.
//   - No key: allowed while Settings.requireApiKey is false (default, so existing
//     integrations keep working); 401 once an operator flips it on.
const crypto = require("crypto");
const ApiKey = require("../models/ApiKey");
const Settings = require("../models/Settings");
const { perConnCache, currentConnection, runWithConnection } = require("../db/context");

const KEY_TTL_MS = 5000;
// Per-connection (per-tenant) key cache. A process-global map would let one tenant's request read
// another tenant's cached keys within the 5s TTL window (accepting a foreign key or missing its own);
// perConnCache keys each { byHash, at } slot by the connection's db name. OSS has one connection.
const _cache = perConnCache();

function invalidate() {
  _cache.invalidate(); // drop the current tenant's slot so the next lookup reloads
}

function hashKey(rawKey) {
  return crypto.createHash("sha256").update(rawKey).digest("hex");
}

async function _keysByHash() {
  const slot = _cache.get();
  if (slot && Date.now() - slot.at < KEY_TTL_MS) return slot.byHash;
  const docs = await ApiKey.find({ enabled: true, revokedAt: null }).lean();
  const byHash = new Map(docs.map((d) => [d.keyHash, d]));
  _cache.set({ byHash, at: Date.now() });
  return byHash;
}

// Multi-replica RPM (Mongo fixed-window counters; see routing/rateLimit.js).
const { overRpmLimit, windowStart } = require("../routing/rateLimit");

// Seconds until the current one-minute rate window ends, for the Retry-After header of an RPM 429.
function retryAfterSeconds(now = Date.now()) {
  return String(Math.max(1, Math.ceil((windowStart(now) + 60_000 - now) / 1000)));
}

// Throttled lastUsedAt stamping (at most once per minute per key, async).
const _lastStamped = new Map();
function stampLastUsed(keyDoc) {
  const prev = _lastStamped.get(keyDoc.keyHash) || 0;
  if (Date.now() - prev < 60_000) return;
  _lastStamped.set(keyDoc.keyHash, Date.now());
  // The setImmediate callback runs OUTSIDE the request's AsyncLocalStorage store, so capture the tenant
  // connection now and re-enter it — otherwise the write resolves ApiKey against the (unconnected in
  // hosted) default connection and silently no-ops.
  const conn = currentConnection();
  setImmediate(() =>
    runWithConnection(conn, () =>
      ApiKey.updateOne({ _id: keyDoc._id }, { $set: { lastUsedAt: new Date() } }).catch(() => {})
    )
  );
}

async function requireApiKeyOn() {
  const s = await Settings.get();
  return !!s.requireApiKey;
}

async function setRequireApiKey(on) {
  const s = await Settings.get();
  s.requireApiKey = !!on;
  await s.save();
  Settings.invalidateCache();
  return s.requireApiKey;
}

// Shared key validator — used by both HTTP middleware and the WS upgrade handler.
// Returns the keyDoc if valid, null if no key was presented (anonymous request).
// Throws an Error with .statusCode on invalid/revoked/rate-limited keys.
async function resolveKey(authHeader) {
  const raw = authHeader && authHeader.startsWith("Bearer ")
    ? authHeader.slice(7).trim()
    : null;
  if (!raw) return null;
  const keys = await _keysByHash();
  const doc = keys.get(hashKey(raw));
  if (!doc) {
    const err = new Error("Unknown, disabled, or revoked API key.");
    err.statusCode = 401;
    throw err;
  }
  if (doc.kind === "read") {
    const err = new Error("This is a read-only usage token; it cannot run inference. Use a gateway key.");
    err.statusCode = 401;
    throw err;
  }
  if (doc.expiresAt && doc.expiresAt < new Date()) {
    const err = new Error(`API key "${doc.name}" expired on ${doc.expiresAt.toISOString().slice(0, 10)}.`);
    err.statusCode = 401;
    throw err;
  }
  if (await overRpmLimit(`key:${doc.keyHash}`, doc.rpm)) {
    const err = new Error(`API key "${doc.name}" is over its ${doc.rpm} requests/minute limit.`);
    err.statusCode = 429;
    throw err;
  }
  stampLastUsed(doc);
  return doc;
}

// Express middleware for the data plane.
async function middleware(req, res, next) {
  try {
    const header = req.headers.authorization || "";
    const raw = header.startsWith("Bearer ")
      ? header.slice(7).trim()
      : (req.headers["x-api-key"] || "").trim() || null;

    // Global RPM check — enforced before per-key limits (shared across replicas).
    const s = await Settings.get();
    if (s.globalRpmGuardrail) {
      if (await overRpmLimit("__global__", s.globalRpmGuardrail)) {
        res.set("Retry-After", retryAfterSeconds());
        return res.status(429).json({
          error: "rate_limit_exceeded",
          message: `Global gateway rate limit of ${s.globalRpmGuardrail} req/min reached.`,
        });
      }
    }

    if (raw) {
      const keys = await _keysByHash();
      const doc = keys.get(hashKey(raw));
      if (!doc) {
        return res.status(401).json({ error: "invalid_api_key", message: "Unknown, disabled, or revoked API key." });
      }
      if (doc.kind === "read") {
        return res.status(401).json({ error: "read_token_on_data_plane", message: "This is a read-only usage token; it cannot run inference. Use a gateway key for /v1/chat." });
      }
      if (doc.expiresAt && doc.expiresAt < new Date()) {
        return res.status(401).json({ error: "expired_api_key", message: `API key "${doc.name}" expired on ${doc.expiresAt.toISOString().slice(0, 10)}.` });
      }
      if (await overRpmLimit(`key:${doc.keyHash}`, doc.rpm)) {
        res.set("Retry-After", retryAfterSeconds());
        return res.status(429).json({
          error: "rate_limited",
          message: `API key "${doc.name}" is over its ${doc.rpm} requests/minute limit.`,
        });
      }
      stampLastUsed(doc);
      req.apiKey = doc; // handler uses doc.application as trusted attribution
      return next();
    }

    if (await requireApiKeyOn()) {
      return res.status(401).json({
        error: "invalid_api_key",
        message: "An API key is required (Authorization: Bearer ab_… or x-api-key: ab_…). Create one in Settings → API keys.",
      });
    }
    return next();
  } catch (err) {
    return next(err);
  }
}

// Validate a READ token (the scoped usage credential). Mirrors resolveKey but
// requires kind === "read" and applies no rpm limit (reads are cheap). Returns the
// key doc (whose application + userId are the forced analytics scope), or throws
// with .statusCode. Used by gateway/readTokenAuth.js.
async function resolveReadToken(authHeader) {
  const raw = authHeader && authHeader.startsWith("Bearer ")
    ? authHeader.slice(7).trim()
    : null;
  if (!raw) {
    const err = new Error("A read token is required (Authorization: Bearer ab_read_…).");
    err.statusCode = 401;
    throw err;
  }
  const keys = await _keysByHash();
  const doc = keys.get(hashKey(raw));
  if (!doc || doc.kind !== "read") {
    const err = new Error("Unknown, revoked, or non-read token.");
    err.statusCode = 401;
    throw err;
  }
  if (doc.expiresAt && doc.expiresAt < new Date()) {
    const err = new Error(`Read token "${doc.name}" expired on ${doc.expiresAt.toISOString().slice(0, 10)}.`);
    err.statusCode = 401;
    throw err;
  }
  stampLastUsed(doc);
  return doc;
}

// Validate ANY valid key (gateway or read) for self-management (rotate/revoke a key
// using the key itself as proof of possession). No kind restriction and no rpm limit
// — the caller is only touching its own credential, not the data plane. Returns the
// key doc, or throws with .statusCode. Used by gateway/selfKeyAuth.js.
async function resolveAnyKey(authHeader) {
  const raw = authHeader && authHeader.startsWith("Bearer ")
    ? authHeader.slice(7).trim()
    : null;
  if (!raw) {
    const err = new Error("A key is required (Authorization: Bearer ab_… or ab_read_…).");
    err.statusCode = 401;
    throw err;
  }
  const keys = await _keysByHash();
  const doc = keys.get(hashKey(raw));
  if (!doc) {
    const err = new Error("Unknown, disabled, or revoked key.");
    err.statusCode = 401;
    throw err;
  }
  if (doc.expiresAt && doc.expiresAt < new Date()) {
    const err = new Error(`Key "${doc.name}" expired on ${doc.expiresAt.toISOString().slice(0, 10)}.`);
    err.statusCode = 401;
    throw err;
  }
  stampLastUsed(doc);
  return doc;
}

module.exports = {
  retryAfterSeconds, middleware, resolveKey, resolveReadToken, resolveAnyKey, hashKey, invalidate, requireApiKeyOn, setRequireApiKey };
