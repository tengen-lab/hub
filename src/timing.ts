export const CONTACT_TTL_SEC = 10 * 60;
export const RESUME_INTERVAL_MS = 20 * 60_000;
export const HEARTBEAT_INTERVAL_SEC = 120;
export const SEEN_INTERVAL_SEC = 180;
export const onlineSince = (now = Date.now()) => new Date(now - CONTACT_TTL_SEC * 1000).toISOString();
