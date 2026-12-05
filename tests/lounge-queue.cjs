"use strict";

/** Both forms were observed from real Lounge nowPlaying responses. */
function decodeReceiverQueue(value) {
  if (Array.isArray(value)) return value.every(id => typeof id === "string") ? value : undefined;
  if (typeof value !== "string") return undefined;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every(id => typeof id === "string") ? parsed : undefined;
  } catch {
    return value.split(",").map(id => id.trim()).filter(Boolean);
  }
}
module.exports = { decodeReceiverQueue };
