export const CONTACT_TTL_SEC = 10 * 60;
export const LEARN_LEASE_TTL_SEC = 3 * 60;
export const SESSION_TTL_SEC = 210;
export const RESUME_INTERVAL_MS = 20 * 60_000;
export const HEARTBEAT_INTERVAL_SEC = 120;
export const LEARN_HEARTBEAT_INTERVAL_SEC = 45;
export const SEEN_INTERVAL_SEC = 180;
export const SESSION_SEEN_INTERVAL_SEC = 60;

export const onlineSince = (now = Date.now()) =>
  new Date(now - CONTACT_TTL_SEC * 1000).toISOString();

export const sessionOnlineSince = (now = Date.now()) =>
  new Date(now - SESSION_TTL_SEC * 1000).toISOString();
