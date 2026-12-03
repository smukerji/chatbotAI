"use strict";

/**
 * Bounded set-based dedup for WhatsApp inbound message ids.
 * Pulled out of whatsapp-server.js so the logic can be unit tested without
 * pulling in Mongo/Baileys — see whatsapp-server.js's use of
 * createInboundDedup() in the messages.upsert handler.
 */
function createInboundDedup(limit = 1000) {
  const seen = new Set();

  /** Returns true if `id` was already seen (duplicate — caller should skip
   * it); marks it seen either way (so a never-before-seen id is recorded
   * even though it returns false). */
  function markProcessed(id) {
    if (!id) return false; // nothing to key on — let it through rather than silently drop
    if (seen.has(id)) return true;
    if (seen.size >= limit) {
      seen.delete(seen.values().next().value);
    }
    seen.add(id);
    return false;
  }

  return { markProcessed, _seen: seen };
}

module.exports = { createInboundDedup };
