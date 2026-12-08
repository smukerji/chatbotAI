"use strict";

/**
 * Pure decision logic for the silence watchdog — pulled out of
 * whatsapp-server.js so it can be unit tested without a real Mongo
 * connection or Baileys socket. All I/O (reading history docs, sending the
 * nudge, persisting it) stays in whatsapp-server.js; this module only
 * decides WHICH leads should be nudged, given already-fetched data.
 */

/**
 * @param {Array<{chats: Record<string, {messages: Array<{role:string,timestamp:string}>}>}>} docs
 *   whatsapp-qr-chat-history documents (today's + yesterday's), each with a `chats` map keyed by phoneKey.
 * @param {Record<string,string>} remindersSent  phoneKey -> ISO timestamp of the last nudge sent for that number.
 * @param {Date} now
 * @param {number} thresholdMs  how long the lead's last message must have gone unanswered.
 * @returns {Array<{phoneKey: string, lastMsg: {role:string, content:string, timestamp:string}}>}
 */
function selectLeadsToNudge({ docs, remindersSent = {}, now, thresholdMs }) {
  const latestByPhone = new Map();

  for (const doc of docs) {
    for (const [phoneKey, chat] of Object.entries(doc.chats || {})) {
      const msgs = chat.messages || [];
      if (!msgs.length) continue;
      const last = msgs[msgs.length - 1];
      const prevBest = latestByPhone.get(phoneKey);
      if (!prevBest || new Date(last.timestamp) > new Date(prevBest.timestamp)) {
        latestByPhone.set(phoneKey, last);
      }
    }
  }

  const toNudge = [];
  for (const [phoneKey, lastMsg] of latestByPhone.entries()) {
    // Only nudge when the lead has the last word.
    if (lastMsg.role !== "user") continue;

    const silenceMs = now - new Date(lastMsg.timestamp);
    if (silenceMs < thresholdMs) continue;

    // One nudge per silence gap.
    const lastReminderAt = remindersSent[phoneKey];
    if (lastReminderAt && new Date(lastReminderAt) > new Date(lastMsg.timestamp)) continue;

    toNudge.push({ phoneKey, lastMsg });
  }

  return toNudge;
}

module.exports = { selectLeadsToNudge };
