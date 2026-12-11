const mongoose = require("mongoose");
const { defineModel } = require("../db/context");

const customProviderSchema = new mongoose.Schema(
  {
    id:         { type: String, required: true, unique: true, index: true },
    label:      { type: String, required: true },
    baseURL:    { type: String, required: true },
    ciphertext: { type: String, required: true },
    iv:         { type: String, required: true },
    tag:        { type: String, required: true },
    last4:      { type: String, default: "" },
    enabled:    { type: Boolean, default: true },
    // Replica pool (gateway/replicaPool.js): custom providers with the same pool name serve the
    // same models and share traffic. Empty = not pooled.
    pool:       { type: String, default: "", trim: true },
    // A draining pool member takes no new requests; requests already in flight finish.
    draining:   { type: Boolean, default: false },
    // Most requests this gateway sends to the provider at once (0 = no cap). Past it the member is
    // skipped, and when every member of the pool is full the request gets a 429 with Retry-After at
    // once instead of waiting in the engine's queue (gateway/replicaPool.js full()).
    maxInFlight: { type: Number, default: 0, min: 0 },
  },
  { collection: "custom_providers", timestamps: true }
);

module.exports = defineModel("CustomProvider", customProviderSchema);
