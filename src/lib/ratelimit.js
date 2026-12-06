// Fixed-window rate limiting stored in D1. Keys contain a SHA-256 hash of the
// client IP, never the raw address.

import { HttpError, sha256Hex } from './http.js';

export const RATE_LIMITS = Object.freeze({
  orderCreate: { limit: 5, windowSeconds: 600 }, // 5 orders per 10 minutes per IP
  admin: { limit: 600, windowSeconds: 60 },
  adminLogin: { limit: 10, windowSeconds: 900 }, // 10 login attempts per 15 minutes per IP
  adminLoginEmail: { limit: 30, windowSeconds: 900 }, // per targeted email, across all IPs
});

export function clientIp(request) {
  return request.headers.get('cf-connecting-ip') || '0.0.0.0';
}

export async function ipHash(request) {
  return sha256Hex(`mhs-cards:${clientIp(request)}`);
}

/**
 * Count a hit and throw 429 when the window's limit is exceeded.
 * @param {D1Database} db
 * @param {string} scope
 * @param {string} subject e.g. an IP hash or an admin email
 * @param {{limit:number, windowSeconds:number}} rule
 */
export async function enforceRateLimit(db, scope, subject, rule, now = Date.now()) {
  const windowStart = Math.floor(now / 1000 / rule.windowSeconds);
  const key = `${scope}:${subject}`;
  const row = await db
    .prepare(
      `INSERT INTO rate_limits (key, window_start, count) VALUES (?1, ?2, 1)
       ON CONFLICT(key) DO UPDATE SET
         count = CASE WHEN rate_limits.window_start = excluded.window_start THEN rate_limits.count + 1 ELSE 1 END,
         window_start = excluded.window_start
       RETURNING count`,
    )
    .bind(key, windowStart)
    .first();
  if (row && row.count > rule.limit) {
    const retryAfter = (windowStart + 1) * rule.windowSeconds - Math.floor(now / 1000);
    throw new HttpError(429, 'rate_limited', 'Too many requests. Please wait a few minutes and try again.', {
      retryAfter: Math.max(1, retryAfter),
    });
  }
}

/**
 * Delete counters from windows that ended more than a day ago. window_start is
 * measured in each scope's own window length, so each scope is pruned separately.
 */
export async function pruneRateLimits(db, now = Date.now()) {
  let deleted = 0;
  for (const [scope, rule] of Object.entries(RATE_LIMITS)) {
    const cutoff = Math.floor((now / 1000 - 86400) / rule.windowSeconds);
    const res = await db
      .prepare('DELETE FROM rate_limits WHERE key LIKE ?1 AND window_start < ?2')
      .bind(`${scope}:%`, cutoff)
      .run();
    deleted += res.meta?.changes ?? 0;
  }
  return deleted;
}
