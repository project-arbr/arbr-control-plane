// POST /v1/chat/completions — OpenAI-compatible endpoint.
// Accepts the standard OpenAI chat body (model, messages, stream, max_tokens, temperature).
// Routing uses the same precedence logic as /v1/chat; response format is OpenAI-shaped.
// Streaming (stream: true) uses SSE: "data: {...}\n\n" chunks, ending with "data: [DONE]\n\n".
const { v4: uuidv4 } = require("uuid");
const { getRouter, credentialOverrideFor } = require("../providers/router");
const { extractFinishReason } = require("../providers/llm-router");
const { normalizeMessages } = require("./normalizeMessages");
const {
  resolveRoute, invokeWithFallback, getAppConfig, setGatewayHeaders, applyCredentialAlias,
} = require("./core");
const capEngine = require("../routing/capEngine");
const pricing = require("../pricing/registry");
const logger = require("../logging/logger");
const { maybeShadowEval } = require("../eval/shadow");
const { resolveBaseURL, credentialFor } = require("../providers/connections");
const Settings = require("../models/Settings");
const outputGuardrail = require("./outputGuardrail");
const promptInjection = require("./promptInjection");
const { pushOverride } = require("./explain");
const { governanceFor, checkModel } = require("../routing/guards");
const replicaPool = require("./replicaPool");
const { stripEngineFields, isCustomProvider } = require("./engineFields");

// Providers whose wire protocol IS the OpenAI chat API. For these we transparently proxy the
// raw request/response (preserving tools, tool_calls, vision content, response_format, and
// streaming) instead of round-tripping through LangChain, which drops everything but text.
const OPENAI_COMPAT_PROVIDERS = new Set(["openai", "deepseek", "moonshot", "xai", "groq", "litellm", "mistral"]);

// Amazon Nova models on Bedrock support tools via ChatBedrockConverse.bindTools().
// Other Bedrock models (Mistral 7B, Mixtral 8x7B, DeepSeek R1) do not — they share the
// bedrock-nova provider but must be gated out to avoid silent failures.
// Keep in sync with BEDROCK_TOOL_PATTERNS in capabilities.js.
const NATIVE_TOOL_PROVIDERS = new Set(["bedrock-nova"]);
const BEDROCK_CONVERSE_TOOL_PATTERNS = [
  /amazon\.nova/i,
  /anthropic\.claude-3/i,
  /moonshotai\.kimi/i,
  /meta\.llama3/i,
  /cohere\.command-r/i,
  /mistral\.mistral-large/i,
  /mistral\.mistral-small/i,
  /ai21\.jamba/i,
  /writer\.palmyra-x5/i,
];
function isNativeToolModel(providerId, modelId) {
  if (!NATIVE_TOOL_PROVIDERS.has(providerId)) return false;
  if (providerId === "bedrock-nova") {
    const id = modelId || "";
    return BEDROCK_CONVERSE_TOOL_PATTERNS.some((re) => re.test(id));
  }
  return true;
}

// Resolved chat-completions base URL for an OpenAI-compatible provider, or null if the provider
// is native (anthropic/gemini/bedrock) and must use the LangChain path.
// `eff` is passed so custom providers (whose baseURL lives in MongoDB) are recognized — including
// one that shadows a built-in id, where connections.resolveBaseURL gives the custom row priority
// so the endpoint matches the credential resolved alongside it.
function openAICompatBaseURL(providerId, eff) {
  if (OPENAI_COMPAT_PROVIDERS.has(providerId)) {
    return resolveBaseURL(providerId, eff?.providers?.[providerId])
        || (providerId === "openai" ? "https://api.openai.com/v1" : null);
  }
  // Custom (user-added) providers: eff carries their baseURL; they're never native.
  if (!NATIVE_TOOL_PROVIDERS.has(providerId)) {
    const base = eff?.providers?.[providerId]?.baseURL;
    return base ? base.replace(/\/+$/, "") : null;
  }
  return null;
}

// The key actually exercised by an invocation. invokeWithFallback can end up on a DIFFERENT
// provider than the one routing chose, and the pinned key belongs to the original provider
// only — a fallback ran on the new provider's default key. Attributing the pinned alias to
// it would put spend against a key that never served the request.
function servedAlias(served, resultProviderId) {
  return resultProviderId === served.provider ? (served.credentialAlias || null) : null;
}

const DEMO_503 = {
  error: {
    message:
      "No provider keys configured — add a key in the dashboard (Settings → Connections).",
    type: "server_error",
    code: "demo_mode",
  },
};

// LangChain chunk content → string (handles string, array, or empty).
function chunkText(chunk) {
  if (!chunk || chunk.content == null) return "";
  if (typeof chunk.content === "string") return chunk.content;
  if (Array.isArray(chunk.content)) {
    return chunk.content
      .map((c) => (typeof c === "string" ? c : (c && c.text) ? c.text : ""))
      .join("");
  }
  return "";
}

// Convert OpenAI-format messages to LangChain BaseMessages.
// Handles all roles including "tool" (multi-turn tool results) and "assistant"
// with tool_calls (prior assistant turns in a multi-turn tool flow).
// Null/undefined elements are filtered out so a malformed LibreChat history
// never causes "Cannot read properties of undefined (reading 'role')".
function toLcMessages(messages) {
  const { SystemMessage, HumanMessage, AIMessage, ToolMessage } = require("@langchain/core/messages");
  return messages.filter((m) => m != null).map((m) => {
    const role = (m.role || "user").toLowerCase();
    if (role === "system") return new SystemMessage(m.content || "");
    if (role === "tool") {
      return new ToolMessage({
        content: typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""),
        tool_call_id: m.tool_call_id || "",
      });
    }
    if (role === "assistant" || role === "ai") {
      if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
        return new AIMessage({
          content: m.content || "",
          tool_calls: m.tool_calls.map((tc) => ({
            name: tc.function?.name || "",
            args: (() => { try { return JSON.parse(tc.function?.arguments || "{}"); } catch { return {}; } })(),
            id: tc.id || "",
            type: "tool_call",
          })),
        });
      }
      return new AIMessage(m.content || "");
    }
    return new HumanMessage(m.content || "");
  });
}

// Bind OpenAI-format tool definitions to a LangChain model. Passes through tool_choice
// when explicitly set (omits "auto"/"none" since some providers reject those values).
function buildBoundModel(model, body) {
  const tools = body.tools;
  if (!tools?.length) return model;
  const opts = {};
  if (body.tool_choice && body.tool_choice !== "auto" && body.tool_choice !== "none") {
    opts.tool_choice = body.tool_choice;
  }
  return model.bindTools(tools, opts);
}

// Convert LangChain AIMessage.tool_calls to OpenAI tool_calls array format.
function translateToolCalls(toolCalls) {
  if (!toolCalls?.length) return undefined;
  return toolCalls.map((tc, i) => ({
    id: tc.id || `call_${i}`,
    type: "function",
    function: {
      name: tc.name,
      arguments: typeof tc.args === "string" ? tc.args : JSON.stringify(tc.args ?? {}),
    },
  }));
}

// Transparent reverse-proxy to an OpenAI-compatible upstream (e.g. LiteLLM). Forwards the raw
// request body (only the model is swapped to the routed one) and relays the response verbatim,
// so tool calls, vision, response_format, and streaming are preserved. Usage/model are parsed
// out for the RequestRecord log without altering the bytes sent to the client.
async function proxyOpenAICompat(ctx) {
  const {
    res, body, served, modelRequested, meta, requestId, timestamp,
    taskType, classifiedBy, difficulty, difficultyScore, confidence, routingDecision, routingExplain, qualityGate, eff, router, baseURL,
    settings, _reqStart,
  } = ctx;

  const upstreamBody = { ...body, model: served.model };
  // A stream only reports token usage when asked (stream_options.include_usage). Without it the request was logged
  // at 0 tokens and $0, so streaming was unmetered. Always ask; if the client didn't, the usage-only event is
  // dropped from what it receives (below), so clients that read choices[0] of every event don't break.
  const hideUsage = !!body.stream && body.stream_options?.include_usage !== true;
  if (body.stream) upstreamBody.stream_options = { ...(body.stream_options || {}), include_usage: true };
  // An omitted output limit runs to the model's context length, past the guardrail. Fill it in for custom
  // (self-hosted) providers only: OpenAI's reasoning models reject max_tokens, so hosted APIs are left as sent.
  if (settings?.maxTokensGuardrail && body.max_tokens == null && body.max_completion_tokens == null
      && isCustomProvider(eff, served.provider)) {
    upstreamBody.max_tokens = settings.maxTokensGuardrail;
  }
  const start = Date.now();
  const gatewayOverheadMs = _reqStart != null ? start - _reqStart : null;

  // Replica pools: the members of the routed provider's pool, in the order to try them. A
  // provider without a pool yields only itself, so the loop below is one plain attempt.
  const pooled = replicaPool.members(served.provider, eff).length > 1;
  const candidates = replicaPool.order(served.provider, eff);
  let member = served.provider; // the provider actually serving this request
  let attempts = 0;

  const logRecord = (extra) =>
    setImmediate(() =>
      logger.write({
        requestId, timestamp, ...meta,
        // A pinned key belongs to the routed provider only; another member served on its own key.
        provider: member, credentialAlias: member === served.provider ? served.credentialAlias : null,
        model: served.model, modelRequested,
        replicaOf: member !== served.provider ? served.provider : null,
        replicaAttempts: pooled ? attempts : null,
        taskType, classifiedBy, difficulty, difficultyScore, confidence, routingDecision, routingExplain, qualityGate: qualityGate || null, cacheHit: false,
        knownPricing: served.knownPricing,
        messages: body.messages,
        ...extra,
      })
    );

  if (!candidates.length) {
    const msg = `No member of the "${served.provider}" replica pool is accepting requests (all draining).`;
    logRecord({ latencyMs: 0, status: "failure", errorMessage: msg });
    return res.status(503).json({ error: { message: msg, type: "server_error", code: "no_replica_available" } });
  }

  // Try members in order. Move on when a member cannot be reached, or answers with a status
  // meaning it is overloaded or going away; the last member's answer is relayed whatever it is.
  // Nothing has reached the client yet, so a retry is invisible to it.
  let upstream = null, lastErr = null, skippedFull = 0;
  for (let i = 0; i < candidates.length; i++) {
    member = candidates[i];
    // At its maxInFlight: try the next member without sending anything.
    if (replicaPool.full(member, eff)) { skippedFull += 1; continue; }
    attempts += 1;
    const base = member === served.provider ? baseURL : openAICompatBaseURL(member, eff);
    // Honors a rule- or application-pinned key; falls back to the provider default when the
    // pinned alias no longer exists (resolveRoute has already recorded that it fell back).
    const apiKey = credentialFor(eff, member, member === served.provider ? served.credentialAlias : null)
      ?.credential?.apiKey || "none";
    if (pooled && !(await replicaPool.reachable(member, base))) {
      replicaPool.reportFailure(member);
      lastErr = new Error(`replica ${member} unreachable (no TCP connection)`);
      continue;
    }
    replicaPool.acquire(member);
    // A pooled member is watched until its response headers arrive; if it vanishes mid-request
    // the request is aborted here, before any byte reached the client, and retried below.
    const controller = pooled ? new AbortController() : null;
    const stopWatch = pooled ? replicaPool.watchInFlight(member, base, controller) : () => {};
    try {
      upstream = await fetch(`${base}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(upstreamBody),
        ...(controller ? { signal: controller.signal } : {}),
      });
    } catch (err) {
      replicaPool.release(member);
      replicaPool.reportFailure(member);
      lastErr = controller?.signal.aborted ? controller.signal.reason : err;
      continue;
    } finally {
      stopWatch();
    }
    if (i < candidates.length - 1 && replicaPool.retryableStatus(upstream.status)) {
      await upstream.body?.cancel().catch(() => {});
      replicaPool.release(member);
      replicaPool.reportFailure(member);
      lastErr = new Error(`upstream ${upstream.status}`);
      upstream = null;
      continue;
    }
    break;
  }
  if (!upstream && skippedFull === candidates.length) {
    // Every member is at its cap. Refuse now, so the caller can retry elsewhere, rather than queue.
    const msg = `"${served.provider}" is at capacity. Retry in a moment.`;
    logRecord({ latencyMs: 0, status: "failure", errorMessage: msg });
    res.set("Retry-After", "1");
    return res.status(429).json({ error: { message: msg, type: "rate_limit_error", code: "capacity" } });
  }
  if (!upstream) {
    logRecord({ latencyMs: Date.now() - start, status: "failure", errorMessage: String(lastErr?.message || lastErr) });
    return res.status(502).json({
      error: { message: String(lastErr?.message || lastErr), type: "server_error", code: "provider_error" },
    });
  }
  // The serving member holds an in-flight slot until the client's response is over, whether it
  // completed or the client went away.
  const servingMember = member;
  let released = false;
  const releaseSlot = () => { if (!released) { released = true; replicaPool.release(servingMember); } };
  res.once("finish", releaseSlot);
  res.once("close", releaseSlot);
  if (member !== served.provider) {
    res.setHeader("X-Arbr-Provider", member);
    res.setHeader("X-Arbr-Replica-Of", served.provider);
  }
  // Self-hosted engines (vLLM) add non-OpenAI fields and their version; remove them.
  const clean = isCustomProvider(eff, member);
  // Relay line by line (not raw bytes) when engine fields are stripped or the injected usage event is hidden.
  const lineMode = clean || hideUsage;

  // — Non-streaming: relay the JSON body and status verbatim ————————————————————
  if (!body.stream) {
    const data = await upstream.json().catch(() => null);
    const latencyMs = Date.now() - start;
    if (!upstream.ok || !data) {
      const errMsg = data?.error?.message || `upstream ${upstream.status}`;
      // A server error counts against the member's health; a client error (4xx other than
      // 429) is the request's own fault and does not.
      if (upstream.ok || upstream.status >= 500 || upstream.status === 429) replicaPool.reportFailure(member);
      logRecord({ latencyMs, status: "failure", errorMessage: errMsg });
      return res
        .status(upstream.status || 502)
        .json(data || { error: { message: "Upstream error", type: "server_error" } });
    }
    replicaPool.reportSuccess(member);
    if (clean) stripEngineFields(data);
    const responseContent = data.choices?.[0]?.message?.content || "";
    if (settings?.outputGuardrailsEnabled && settings.outputGuardrailRules?.length) {
      const { blocked, ruleName } = outputGuardrail.check(responseContent, settings.outputGuardrailRules, meta.application);
      if (blocked) {
        logRecord({ latencyMs, status: "blocked", errorMessage: `guardrail_violation: ${ruleName}` });
        return res.status(422).json({ error: "guardrail_violation", message: "Response blocked by content policy.", rule: ruleName });
      }
    }
    const deliveryContent = (settings?.maskPiiInResponses && responseContent)
      ? outputGuardrail.maskPii(responseContent, settings.customPiiPatterns) : responseContent;
    const deliveryData = deliveryContent !== responseContent
      ? { ...data, choices: data.choices.map((c, i) => i === 0 ? { ...c, message: { ...c.message, content: deliveryContent } } : c) }
      : data;
    res.status(upstream.status).json(deliveryData);
    const u = data.usage || {};
    logRecord({
      promptTokens: u.prompt_tokens || 0,
      completionTokens: u.completion_tokens || 0,
      totalTokens: u.total_tokens || (u.prompt_tokens || 0) + (u.completion_tokens || 0),
      cachedReadTokens: (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || 0,
      responseText: data.choices?.[0]?.message?.content || null,
      latencyMs, gatewayOverheadMs, status: "success",
    });
    maybeShadowEval({
      application: meta.application, workflow: meta.workflow, taskType, messages: body.messages, hasTools: !!(body.tools && body.tools.length),
      requestId, router, eff,
      prod: { model: served.model, provider: member, latencyMs, text: data.choices?.[0]?.message?.content || "",
              usage: { inputTokens: u.prompt_tokens || 0, outputTokens: u.completion_tokens || 0 } },
    });
    return;
  }

  // — Streaming: pipe the upstream SSE through unchanged, parsing usage as it passes ——
  // Output guardrails are not applied here — bytes are piped in real-time and buffering
  // the full response would defeat streaming. Non-streaming calls above are fully guarded.
  // For a custom provider, events are relayed line by line instead of as raw bytes, so engine
  // fields can be removed from each one; an event is still sent as soon as its line is complete.
  res.set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders(); // send headers immediately so the client/proxy knows it's SSE
  let promptTokens = 0, completionTokens = 0, cachedReadTokens = 0, respText = "";
  let ttftMs = null;
  let _firstChunk = true;
  try {
    if (!upstream.ok || !upstream.body) {
      const errText = await upstream.text().catch(() => "");
      throw new Error(`upstream ${upstream.status}${errText ? `: ${errText.slice(0, 200)}` : ""}`);
    }
    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (_firstChunk && value?.length > 0) { ttftMs = Date.now() - start; _firstChunk = false; }
      if (!lineMode) res.write(Buffer.from(value)); // relay exact bytes
      buf += decoder.decode(value, { stream: true });
      let nl, out = "";
      while ((nl = buf.indexOf("\n")) >= 0) {
        const rawLine = buf.slice(0, nl);
        const line = rawLine.trim();
        buf = buf.slice(nl + 1);
        let j = null;
        if (line.startsWith("data:")) {
          const payload = line.slice(5).trim();
          if (payload !== "[DONE]") { try { j = JSON.parse(payload); } catch { /* partial/non-JSON keepalive line */ } }
        }
        const usageOnly = !!(j && j.usage && Array.isArray(j.choices) && j.choices.length === 0);
        if (lineMode && !(hideUsage && usageOnly)) {
          out += (clean && j && stripEngineFields(j) ? `data: ${JSON.stringify(j)}` : rawLine) + "\n";
        }
        if (!j || typeof j !== "object") continue;
        if (j.usage) {
          promptTokens = j.usage.prompt_tokens || promptTokens;
          completionTokens = j.usage.completion_tokens || completionTokens;
          cachedReadTokens = (j.usage.prompt_tokens_details && j.usage.prompt_tokens_details.cached_tokens) || cachedReadTokens;
        }
        const piece = j.choices?.[0]?.delta?.content;
        if (typeof piece === "string") respText += piece;
      }
      if (out) res.write(out);
    }
    if (lineMode) {
      buf += decoder.decode();
      if (buf) res.write(buf); // a last line with no newline
    }
    res.end();
    replicaPool.reportSuccess(member);
    logRecord({
      promptTokens, completionTokens, totalTokens: promptTokens + completionTokens,
      cachedReadTokens,
      responseText: respText || null,
      latencyMs: Date.now() - start, ttftMs, gatewayOverheadMs, status: "success",
    });
  } catch (err) {
    // A stream cut mid-way or a server error counts against the member; a 4xx does not.
    if (upstream.ok || upstream.status >= 500 || upstream.status === 429) replicaPool.reportFailure(member);
    try { res.write(`data: ${JSON.stringify({ error: String(err.message || err) })}\n\n`); } catch { /* client gone */ }
    res.end();
    logRecord({ latencyMs: Date.now() - start, ttftMs, status: "failure", errorMessage: String(err.message || err) });
  }
}

async function handleOpenAICompat(req, res) {
  const _reqStart = Date.now();
  const body = req.body || {};

  // Accept the documented bare-string shorthand (SDKs normalize it client-side).
  body.messages = normalizeMessages(body.messages);
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return res.status(400).json({
      error: { message: "messages array is required", type: "invalid_request_error" },
    });
  }

  // `stream` must be a real boolean. A string like "false" is truthy here (so the request took the streaming path)
  // but the engine reads it as false and answers with plain JSON, which the stream parser can't meter: the answer
  // was logged at 0 tokens and $0. OpenAI rejects non-boolean values too.
  if (body.stream != null && typeof body.stream !== "boolean") {
    return res.status(400).json({
      error: { message: "stream must be true or false", type: "invalid_request_error", param: "stream" },
    });
  }

  // Parallel: settings + router + appConfig are independent reads.
  const appName = req.apiKey?.application || "openai-compat";
  const [settings, routerResult, appCfg] = await Promise.all([
    Settings.get(),
    getRouter(),
    getAppConfig(appName),
  ]);

  if (settings.maintenanceMode?.enabled) {
    const msg = settings.maintenanceMode.message || "Service temporarily unavailable.";
    const errBody = { error: { message: msg, type: "server_error", code: "maintenance_mode" } };
    if (body.stream) {
      res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
      res.flushHeaders();
      res.write(`data: ${JSON.stringify(errBody)}\n\n`);
      res.write("data: [DONE]\n\n");
      return res.end();
    }
    return res.status(503).json(errBody);
  }
  const { router, eff } = routerResult;
  if (!router) return res.status(503).json(DEMO_503);

  // Max-tokens guardrail: clamp body.max_tokens to the configured ceiling, and max_completion_tokens too (vLLM and
  // OpenAI let it take precedence, so clamping only max_tokens could be bypassed). An omitted limit is filled in
  // for custom providers in proxyOpenAICompat.
  if (settings.maxTokensGuardrail && body.max_tokens > settings.maxTokensGuardrail) {
    body.max_tokens = settings.maxTokensGuardrail;
  }
  if (settings.maxTokensGuardrail && body.max_completion_tokens > settings.maxTokensGuardrail) {
    body.max_completion_tokens = settings.maxTokensGuardrail;
  }

  // Prompt injection detection — checked before routing/invoke, always returns JSON.
  if (settings.promptInjectionDetectionEnabled) {
    const injApp = req.apiKey?.application || "openai-compat";
    const { blocked, ruleName } = promptInjection.check(body.messages, settings.promptInjectionRules, injApp);
    if (blocked) {
      return res.status(400).json({ error: { message: "Request blocked: potential prompt injection detected.", type: "invalid_request_error", code: "prompt_injection_detected", rule: ruleName } });
    }
  }

  const requestId = uuidv4();
  const timestamp = new Date();
  const meta = {
    application: appName,
    workflow: body["x-arbr-workflow"] || req.headers["x-arbr-workflow"] || "completion",
    // A key bound to a user or department keeps it: a body field or header can't re-attribute the request (and so
    // dodge that user's caps or bill someone else). Unbound keys still take them, as before. Same rule as handler.js.
    userId: req.apiKey?.userId || body.user || req.headers["x-arbr-user-id"] || null,
    department: req.apiKey?.department || body["x-arbr-department"] || req.headers["x-arbr-department"] || null,
    // W3C trace context for the OTel span (stripped before storage; see logger.js).
    _traceparent: req.headers.traceparent,
    _tracestate: req.headers.tracestate,
  };

  // Normalize max_tokens → maxTokens for the routing layer.
  const normalized = { ...body, maxTokens: body.max_tokens };
  const modelRequested = (body.model || "auto").trim();

  if (appCfg?.killSwitchEnabled) {
    return res.status(503).json({
      error: {
        message: appCfg.killSwitchMessage || `Application "${meta.application}" is temporarily disabled.`,
        type: "server_error", code: "app_kill_switch",
      },
    });
  }

  const appConfig = {
    allowedModels: req.apiKey?.allowedModels || [],
    defaultModel: req.apiKey?.defaultModel || null,
  };
  let served, routingDecision, taskType, classifiedBy, difficulty, difficultyScore, confidence, explain, qualityGate;
  try {
    ({ served, routingDecision, taskType, classifiedBy, difficulty, difficultyScore, confidence, explain, qualityGate } =
      await resolveRoute(normalized, { router, eff, application: meta.application, workflow: meta.workflow, userId: meta.userId, appConfig, appDbConfig: appCfg }));
  } catch (err) {
    if (err.code === "model_not_allowed") {
      return res.status(403).json({ error: { message: err.message, type: "invalid_request_error", code: "model_not_allowed" } });
    }
    if (err.code === "vision_not_supported") {
      return res.status(400).json({ error: { message: err.message, type: "invalid_request_error", code: err.code, vision_models: err.visionModels || [] } });
    }
    if (err.status === 400 && (err.code === "model_not_found" || err.code === "provider_not_connected")) {
      // OpenAI-compatible shape: unknown model is invalid_request_error / model_not_found,
      // which OpenAI SDK clients already surface. did_you_mean is an Arbr extension.
      return res.status(400).json({
        error: {
          message: err.message,
          type: "invalid_request_error",
          code: err.code,
          ...(err.suggestions ? { did_you_mean: err.suggestions } : {}),
        },
      });
    }
    throw err;
  }

  // Budget enforcement — mirrors handleChat. SSE clients (LibreChat) need the error in stream
  // format, otherwise the client spins forever waiting for the first data chunk.
  const enf = await capEngine.enforcement({
    application: meta.application, provider: served.provider, userId: meta.userId,
    department: meta.department, workflow: meta.workflow, model: served.model,
  });
  if (enf) {
    if (enf.action === "block") {
      const msg = `Budget exceeded: ${capEngine.describeScope(enf.cap)} is over its `
        + `${enf.cap.period === "day" ? "daily" : "monthly"} limit ($${enf.cap.limit}).`;
      const errBody = { error: { message: msg, type: "rate_limit_error", code: "budget_exceeded" } };
      if (body.stream) {
        res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
        res.flushHeaders();
        res.write(`data: ${JSON.stringify(errBody)}\n\n`);
        res.write("data: [DONE]\n\n");
        return res.end();
      }
      return res.status(429).json(errBody);
    }
    // Downgrade only to a target the app may actually receive (see handler.js).
    const target = pricing.suggestLightTarget(served.model);
    if (target && checkModel(target.model, governanceFor({ appConfig, appDbConfig: appCfg, messages: body.messages })).ok) {
      pushOverride(explain, { type: "budget", action: "downgrade", from: served.model, to: target.model,
        cap: { scope: capEngine.describeScope(enf.cap), period: enf.cap.period, limit: enf.cap.limit } });
      const prevProvider = served.provider, prevAlias = served.credentialAlias;
      served = { provider: target.provider, model: target.model }; routingDecision = "budget";
      // Same provider: the pinned key still applies. Crossed providers: it does not.
      if (target.provider === prevProvider) served.credentialAlias = prevAlias;
      else applyCredentialAlias(served, { eff, explain, rulePin: null, appDbConfig: appCfg });
      qualityGate = null;
    }
  }

  // Per-model output clamp: cap max_tokens to the SERVED model's known ceiling. Tool agents
  // (e.g. OpenCode) request very large output budgets; without this, an over-large value is
  // forwarded verbatim and the upstream 400s ("max_tokens is too large"). Only clamps when the
  // model's cap is known (populated by the LiteLLM sync); unknown → left untouched.
  body.max_tokens = pricing.clampMaxTokens(body.max_tokens, pricing.maxOutputFor(served.model));

  // Transparent passthrough for OpenAI-compatible providers (e.g. LiteLLM): forward the raw
  // body so tools/tool_calls/vision/response_format/streaming survive intact. Native providers
  // (anthropic/gemini/bedrock) fall through to the LangChain path below.
  const compatBaseURL = openAICompatBaseURL(served.provider, eff);

  // Detect tools / vision before falling through to the LangChain path, which strips both.
  // NATIVE_TOOL_PROVIDERS handle tools via .bindTools() — only block vision for them.
  // All other native providers get a 501 for both tools and vision.
  if (!compatBaseURL) {
    const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
    const hasVision = body.messages.some(
      (m) => Array.isArray(m.content) && m.content.some((c) => c.type === "image_url")
    );
    const toolsUnsupported = hasTools && !isNativeToolModel(served.provider, served.model);
    if (toolsUnsupported || hasVision) {
      const features = [toolsUnsupported && "tools", hasVision && "vision"].filter(Boolean).join(" and ");
      const errBody = {
        error: {
          message:
            `Model "${served.model}" does not support ${features} on /v1/chat/completions. ` +
            `Route to an OpenAI-compatible provider (openai, deepseek, moonshot, xai, groq, mistral), or ` +
            `front this provider with a LiteLLM proxy.`,
          type: "not_implemented_error",
          code: "capability_not_supported",
        },
      };
      // Return as SSE when the client expects a stream — otherwise it spins forever.
      if (body.stream) {
        res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
        res.flushHeaders();
        res.write(`data: ${JSON.stringify(errBody)}\n\n`);
        res.write("data: [DONE]\n\n");
        return res.end();
      }
      return res.status(501).json(errBody);
    }
  }

  if (compatBaseURL) {
    setGatewayHeaders(res, { requestId, model: served.model, provider: served.provider,
      routing: routingDecision, taskType });
    return proxyOpenAICompat({
      res, body, served, modelRequested, meta, requestId, timestamp,
      taskType, classifiedBy, difficulty, difficultyScore, confidence, routingDecision, routingExplain: explain, qualityGate: qualityGate || null, eff, router, baseURL: compatBaseURL,
      settings, _reqStart,
    });
  }

  // Native tool invocation: owns both turns of a tool flow for NATIVE_TOOL_PROVIDERS.
  //
  // Turn 1 (body.tools present): bind tools, invoke → SSE tool_call deltas or text.
  // Turn 2 (no body.tools but messages include a "tool" role entry): plain invoke with
  //   proper ToolMessage / AIMessage(tool_calls) via toLcMessages → SSE text response.
  //
  // Both turns use toLcMessages (the one in this file, with ToolMessage support) instead
  // of the generic invokeWithFallback path, which uses the older llm-router converter
  // that strips tool_calls and maps "tool" → HumanMessage — breaking Bedrock Converse.
  const hasTurnTools = Array.isArray(body.tools) && body.tools.length > 0;
  const hasToolHistory = body.messages.some((m) => m?.role === "tool");
  if (isNativeToolModel(served.provider, served.model) && (hasTurnTools || hasToolHistory)) {
    const start = Date.now();
    try {
      const model = router.getModel({
        providerOverride: served.provider,
        modelOverride: served.model,
        temperature: body.temperature,
        maxTokens: body.max_tokens,
        // Native tool calling bypasses invokeWithFallback entirely, so without this the
        // pinned key would be silently ignored for every tool-using request.
        credentialOverride: credentialOverrideFor(eff, served.provider, served.credentialAlias),
      });
      // Turn 1: bind tools. Turn 2 (tool result history, no new tools): plain invoke.
      const boundModel = hasTurnTools ? buildBoundModel(model, body) : model;
      const lcMessages = toLcMessages(body.messages);
      const aiMsg = await boundModel.invoke(lcMessages);
      // Only parse tool_calls on turn 1; turn 2 always produces a text answer.
      const toolCalls = hasTurnTools ? translateToolCalls(aiMsg.tool_calls) : undefined;
      const finishReason = toolCalls?.length ? "tool_calls" : (extractFinishReason(aiMsg) || "stop");
      const um = aiMsg.usage_metadata || {};
      const promptTokens = um.input_tokens || 0;
      const completionTokens = um.output_tokens || 0;
      const totalTokens = um.total_tokens || (promptTokens + completionTokens);
      const _utd = um.input_token_details || {};
      const cachedReadTokens = _utd.cache_read || 0;
      const cacheWriteTokens = _utd.cache_creation || 0;

      if (body.stream) {
        // Emit result as SSE so streaming clients receive the turn in OpenAI chunk format.
        // We branch on whether the model returned tool_calls or plain text — the model can
        // always elect not to use a tool and answer directly, so we must handle both.
        setGatewayHeaders(res, { requestId, model: served.model, provider: served.provider,
          routing: routingDecision, taskType });
        res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache",
                  Connection: "keep-alive", "X-Accel-Buffering": "no" });
        res.flushHeaders();
        const id = `chatcmpl-${requestId}`;
        const base = { id, object: "chat.completion.chunk", model: served.model };

        if (toolCalls?.length) {
          // Tool-call path: null content + one delta chunk per tool call.
          res.write(`data: ${JSON.stringify({
            ...base, choices: [{ index: 0, delta: { role: "assistant", content: null }, finish_reason: null }],
          })}\n\n`);
          for (let i = 0; i < toolCalls.length; i++) {
            const tc = toolCalls[i];
            res.write(`data: ${JSON.stringify({
              ...base, choices: [{ index: 0, delta: {
                tool_calls: [{ index: i, id: tc.id, type: "function",
                  function: { name: tc.function.name, arguments: tc.function.arguments } }],
              }, finish_reason: null }],
            })}\n\n`);
          }
        } else {
          // Text path: model chose to answer without using a tool. Emit content so the
          // client doesn't assemble null + "" → empty bubble.
          const text = chunkText(aiMsg);
          if (text && settings.outputGuardrailsEnabled && settings.outputGuardrailRules?.length) {
            const { blocked, ruleName } = outputGuardrail.check(text, settings.outputGuardrailRules, meta.application);
            if (blocked) {
              setImmediate(() => logger.write({
                requestId, timestamp, ...meta,
                provider: served.provider, credentialAlias: served.credentialAlias, model: served.model, modelRequested,
                taskType, classifiedBy, latencyMs: Date.now() - start,
                status: "blocked", routingDecision, routingExplain: explain, qualityGate: qualityGate || null, cacheHit: false,
                errorMessage: `guardrail_violation: ${ruleName}`,
              }));
              res.write(`data: ${JSON.stringify({ error: { message: "Response blocked by content policy.", code: "guardrail_violation", rule: ruleName } })}\n\n`);
              res.write("data: [DONE]\n\n");
              return res.end();
            }
          }
          const deliveryText = (text && settings.maskPiiInResponses)
            ? outputGuardrail.maskPii(text, settings.customPiiPatterns) : text;
          res.write(`data: ${JSON.stringify({
            ...base, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
          })}\n\n`);
          if (deliveryText) {
            res.write(`data: ${JSON.stringify({
              ...base, choices: [{ index: 0, delta: { content: deliveryText }, finish_reason: null }],
            })}\n\n`);
          }
        }

        // Finish chunk — same shape for both paths.
        res.write(`data: ${JSON.stringify({
          ...base,
          choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
          usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: totalTokens },
        })}\n\n`);

        res.write("data: [DONE]\n\n");
        res.end();
      } else {
        setGatewayHeaders(res, { requestId, model: served.model, provider: served.provider,
          routing: routingDecision, taskType });
        const rawContent = toolCalls?.length ? null : chunkText(aiMsg);
        if (rawContent && settings.outputGuardrailsEnabled && settings.outputGuardrailRules?.length) {
          const { blocked, ruleName } = outputGuardrail.check(rawContent, settings.outputGuardrailRules, meta.application);
          if (blocked) {
            setImmediate(() => logger.write({
              requestId, timestamp, ...meta,
              provider: served.provider, credentialAlias: served.credentialAlias, model: served.model, modelRequested,
              taskType, classifiedBy, latencyMs: Date.now() - start,
              status: "blocked", routingDecision, routingExplain: explain, qualityGate: qualityGate || null, cacheHit: false,
              errorMessage: `guardrail_violation: ${ruleName}`,
            }));
            return res.status(422).json({ error: "guardrail_violation", message: "Response blocked by content policy.", rule: ruleName });
          }
        }
        const deliveryContent = (rawContent && settings.maskPiiInResponses)
          ? outputGuardrail.maskPii(rawContent, settings.customPiiPatterns) : rawContent;
        res.json({
          id: `chatcmpl-${requestId}`,
          object: "chat.completion",
          model: served.model,
          choices: [{
            index: 0,
            message: {
              role: "assistant",
              content: deliveryContent,
              tool_calls: toolCalls,
            },
            finish_reason: finishReason,
          }],
          usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: totalTokens },
        });
      }

      setImmediate(() =>
        logger.write({
          requestId, timestamp, ...meta,
          provider: served.provider, credentialAlias: served.credentialAlias, model: served.model, modelRequested,
          taskType, classifiedBy, difficulty, difficultyScore, confidence,
          promptTokens, completionTokens, totalTokens, cachedReadTokens, cacheWriteTokens,
          latencyMs: Date.now() - start, gatewayOverheadMs: start - _reqStart, status: "success", routingDecision, routingExplain: explain, qualityGate: qualityGate || null, cacheHit: false,
          knownPricing: served.knownPricing,
          messages: body.messages, responseText: chunkText(aiMsg) || null,
        })
      );
    } catch (err) {
      const errorMessage = String(err.message || err);
      setImmediate(() =>
        logger.write({
          requestId, timestamp, ...meta,
          provider: served.provider, credentialAlias: served.credentialAlias, model: served.model, modelRequested,
          taskType, classifiedBy, latencyMs: Date.now() - start,
          status: "failure", routingDecision, routingExplain: explain, qualityGate: qualityGate || null, cacheHit: false, errorMessage,
        })
      );
      if (body.stream) {
        // Send error in SSE format so streaming clients don't hang
        if (!res.headersSent) {
          res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
          res.flushHeaders();
        }
        res.write(`data: ${JSON.stringify({ error: { message: errorMessage, type: "server_error", code: "provider_error" } })}\n\n`);
        res.write("data: [DONE]\n\n");
        return res.end();
      }
      return res.status(502).json({
        error: { message: errorMessage, type: "server_error", code: "provider_error" },
      });
    }
    return;
  }

  if (body.stream) {
    // — SSE streaming for native providers (gemini, anthropic, bedrock-nova) ——————————
    // LangChain's model.stream() for thinking models (Gemini 2.5 Pro/Flash, Claude 3.x)
    // filters out thinking tokens per-chunk, producing only the short final-answer text
    // (~71 chars) while model.invoke() assembles the full response correctly (~1988 chars).
    // We use invoke() here for correctness and emit the full response as a single SSE chunk.
    // OpenAI-compat providers (openai, deepseek, groq, …) use proxyOpenAICompat above,
    // which pipes raw upstream SSE bytes and is unaffected by this path.
    setGatewayHeaders(res, { requestId, model: served.model, provider: served.provider,
      routing: routingDecision, taskType });
    res.set({
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();

    const start = Date.now();
    let invocation;
    try {
      invocation = await invokeWithFallback(router, eff, {
        provider: served.provider,
        model: served.model,
        credentialAlias: served.credentialAlias,
        messages: body.messages,
        temperature: body.temperature,
        maxTokens: body.max_tokens,
      }, governanceFor({ appConfig, appDbConfig: appCfg, messages: body.messages }));
    } catch (err) {
      const errorMessage = String(err.message || err);
      res.write(`data: ${JSON.stringify({ error: errorMessage })}\n\n`);
      res.end();
      setImmediate(() =>
        logger.write({
          requestId, timestamp, ...meta,
          provider: served.provider, credentialAlias: served.credentialAlias, model: served.model, modelRequested,
          taskType, classifiedBy, latencyMs: Date.now() - start,
          status: "failure", routingDecision, routingExplain: explain, qualityGate: qualityGate || null, cacheHit: false, errorMessage,
        })
      );
      return;
    }

    const { result, usedFallback } = invocation;
    if (usedFallback) { routingDecision = "fallback"; qualityGate = null; pushOverride(explain, { type: "fallback", from: served.model, to: result.modelId }); }

    const promptTokens = result.usage?.inputTokens || 0;
    const completionTokens = result.usage?.outputTokens || 0;
    const totalTokens = result.usage?.totalTokens || (promptTokens + completionTokens);
    const cachedReadTokens = result.usage?.cachedReadTokens || 0;
    const cacheWriteTokens = result.usage?.cacheWriteTokens || 0;

    // Output guardrail — full text is available before any SSE chunk is written.
    if (settings.outputGuardrailsEnabled && settings.outputGuardrailRules?.length) {
      const { blocked, ruleName } = outputGuardrail.check(result.text, settings.outputGuardrailRules, meta.application);
      if (blocked) {
        setImmediate(() => logger.write({
          requestId, timestamp, ...meta,
          provider: result.providerId, credentialAlias: servedAlias(served, result.providerId), model: result.modelId, modelRequested,
          taskType, classifiedBy, latencyMs: Date.now() - start,
          status: "blocked", routingDecision, routingExplain: explain, qualityGate: qualityGate || null, cacheHit: false,
          errorMessage: `guardrail_violation: ${ruleName}`,
        }));
        res.write(`data: ${JSON.stringify({ error: { message: "Response blocked by content policy.", code: "guardrail_violation", rule: ruleName } })}\n\n`);
        res.write("data: [DONE]\n\n");
        return res.end();
      }
    }
    const sseDeliveryText = settings.maskPiiInResponses
      ? outputGuardrail.maskPii(result.text, settings.customPiiPatterns) : result.text;

    // Role delta on the first chunk (OpenAI protocol).
    res.write(`data: ${JSON.stringify({
      id: `chatcmpl-${requestId}`,
      object: "chat.completion.chunk",
      model: result.modelId,
      choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
    })}\n\n`);

    // Full content as a single chunk — clients render it immediately on receipt.
    res.write(`data: ${JSON.stringify({
      id: `chatcmpl-${requestId}`,
      object: "chat.completion.chunk",
      model: result.modelId,
      choices: [{ index: 0, delta: { content: sseDeliveryText }, finish_reason: null }],
    })}\n\n`);

    // Terminal chunk with usage.
    res.write(`data: ${JSON.stringify({
      id: `chatcmpl-${requestId}`,
      object: "chat.completion.chunk",
      model: result.modelId,
      choices: [{ index: 0, delta: {}, finish_reason: result.finishReason || "stop" }],
      usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: totalTokens },
    })}\n\n`);

    res.write("data: [DONE]\n\n");
    res.end();

    setImmediate(() =>
      logger.write({
        requestId, timestamp, ...meta,
        provider: result.providerId, credentialAlias: servedAlias(served, result.providerId), model: result.modelId, modelRequested,
        taskType, classifiedBy, difficulty, difficultyScore, confidence,
        promptTokens, completionTokens, totalTokens, cachedReadTokens, cacheWriteTokens,
        latencyMs: Date.now() - start, gatewayOverheadMs: start - _reqStart, status: "success", routingDecision, routingExplain: explain, qualityGate: qualityGate || null, cacheHit: false,
        knownPricing: served.knownPricing,
        messages: body.messages, responseText: result.text,
      })
    );
    return;
  }

  // — Non-streaming ——————————————————————————————————————————————————————————————
  setGatewayHeaders(res, { requestId, model: served.model, provider: served.provider,
    routing: routingDecision, taskType });
  const _llmStart = Date.now();
  let invocation;
  try {
    invocation = await invokeWithFallback(router, eff, {
      provider: served.provider,
      model: served.model,
      credentialAlias: served.credentialAlias,
      messages: body.messages,
      temperature: body.temperature,
      maxTokens: body.max_tokens,
    }, governanceFor({ appConfig, appDbConfig: appCfg, messages: body.messages }));
  } catch (err) {
    const errorMessage = String(err.message || err);
    setImmediate(() =>
      logger.write({
        requestId, timestamp, ...meta,
        provider: served.provider, credentialAlias: served.credentialAlias, model: served.model, modelRequested,
        taskType, classifiedBy, latencyMs: 0, status: "failure", routingDecision, qualityGate: qualityGate || null,
        errorMessage, routingExplain: explain, qualityGate: qualityGate || null,
      })
    );
    return res.status(502).json({
      error: { message: errorMessage, type: "server_error", code: "provider_error" },
    });
  }

  const { result, usedFallback } = invocation;
  if (usedFallback) { routingDecision = "fallback"; qualityGate = null; pushOverride(explain, { type: "fallback", from: served.model, to: result.modelId }); }

  if (settings.outputGuardrailsEnabled && settings.outputGuardrailRules?.length) {
    const { blocked, ruleName } = outputGuardrail.check(result.text, settings.outputGuardrailRules, meta.application);
    if (blocked) {
      setImmediate(() => logger.write({
        requestId, timestamp, ...meta,
        provider: result.providerId, credentialAlias: servedAlias(served, result.providerId), model: result.modelId, modelRequested,
        taskType, classifiedBy, latencyMs: result.latencyMs,
        status: "blocked", routingDecision, routingExplain: explain, qualityGate: qualityGate || null, cacheHit: false,
        errorMessage: `guardrail_violation: ${ruleName}`,
      }));
      return res.status(422).json({ error: "guardrail_violation", message: "Response blocked by content policy.", rule: ruleName });
    }
  }
  const nsDeliveryText = settings.maskPiiInResponses
    ? outputGuardrail.maskPii(result.text, settings.customPiiPatterns) : result.text;

  res.json({
    id: `chatcmpl-${requestId}`,
    object: "chat.completion",
    model: result.modelId,
    choices: [{
      index: 0,
      message: { role: "assistant", content: nsDeliveryText },
      finish_reason: result.finishReason || "stop",
    }],
    usage: {
      prompt_tokens:     result.usage?.inputTokens  || 0,
      completion_tokens: result.usage?.outputTokens || 0,
      total_tokens:      result.usage?.totalTokens  || 0,
    },
  });

  setImmediate(() => {
    logger.write({
      requestId, timestamp, ...meta,
      provider: result.providerId, credentialAlias: servedAlias(served, result.providerId), model: result.modelId, modelRequested,
      taskType, classifiedBy, difficulty, difficultyScore, confidence,
      promptTokens:     result.usage?.inputTokens  || 0,
      completionTokens: result.usage?.outputTokens || 0,
      totalTokens:      result.usage?.totalTokens  || 0,
      cachedReadTokens: result.usage?.cachedReadTokens || 0,
      cacheWriteTokens: result.usage?.cacheWriteTokens || 0,
      latencyMs: result.latencyMs, gatewayOverheadMs: _llmStart - _reqStart, status: "success", routingDecision, routingExplain: explain, qualityGate: qualityGate || null, cacheHit: false,
      knownPricing: served.knownPricing,
      messages: body.messages, responseText: result.text,
    });
    maybeShadowEval({
      application: meta.application, workflow: meta.workflow, taskType, messages: body.messages, hasTools: !!(body.tools && body.tools.length),
      requestId, router, eff,
      prod: { model: result.modelId, provider: result.providerId, latencyMs: result.latencyMs, text: result.text, usage: result.usage },
    });
  });
}

module.exports = {
  handleOpenAICompat,
  openAICompatBaseURL, // pure, exported for tests
};
