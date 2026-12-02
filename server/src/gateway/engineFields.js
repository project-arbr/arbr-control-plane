// Removes inference-engine internals from OpenAI-compatible responses of custom
// (self-hosted) providers, e.g. vLLM. vLLM adds fields the OpenAI schema does not have
// (`kv_transfer_params`, `prompt_text`, null `routed_experts`, ...) and puts its version in
// `system_fingerprint` ("vllm-0.33.0-..."). Strict clients reject unknown fields, and the
// engine version need not be public.
//
// A small denylist rather than a schema allow-list, so fields OpenAI adds later still pass.
// Only the top level and each choices[] entry are checked: that is where vLLM puts them.

// Engine-internal keys: always removed.
const ALWAYS = new Set(["routed_experts", "kv_transfer_params", "ec_transfer_params", "prompt_text"]);
// vLLM extras a caller can ask for explicitly: removed only when null (not requested).
const WHEN_NULL = new Set(["prompt_logprobs", "prompt_token_ids", "token_ids", "stop_reason"]);
// A fingerprint that names a self-hosted engine (and so its version).
const ENGINE_FINGERPRINT = /\b(vllm|sglang)\b/i;

function stripKeys(obj) {
  let changed = false;
  for (const k of Object.keys(obj)) {
    if (ALWAYS.has(k) || (WHEN_NULL.has(k) && obj[k] == null)) { delete obj[k]; changed = true; }
  }
  return changed;
}

// Custom providers are the only ones with a stored baseURL in the effective config; the
// built-in vendors (OpenAI, Groq, ...) send only their own documented fields.
function isCustomProvider(eff, providerId) {
  return !!eff?.providers?.[providerId]?.baseURL;
}

// Cleans a chat.completion or chat.completion.chunk object IN PLACE. Returns true when
// anything was removed, so a streaming relay can pass unchanged events through as-is.
function stripEngineFields(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  let changed = stripKeys(data);
  if (typeof data.system_fingerprint === "string" && ENGINE_FINGERPRINT.test(data.system_fingerprint)) {
    delete data.system_fingerprint;
    changed = true;
  }
  if (Array.isArray(data.choices)) {
    for (const c of data.choices) {
      if (c && typeof c === "object" && stripKeys(c)) changed = true;
    }
  }
  return changed;
}

module.exports = { stripEngineFields, isCustomProvider };
