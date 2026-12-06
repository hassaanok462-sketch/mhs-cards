// Admin authentication with Cloudflare Access.
//
// Cloudflare Access sits in front of /admin and /api/admin and signs every
// request it lets through with a JWT (Cf-Access-Jwt-Assertion header). The
// Worker verifies that JWT itself — signature (RS256 against the team's
// public keys), audience, issuer and expiry — and then checks the email
// against an explicit allow-list. If Access is misconfigured or bypassed
// (e.g. via a workers.dev URL without Access), admin requests are refused.

import { HttpError } from './http.js';
import { passwordLoginConfig, readCookie, SESSION_COOKIE, verifySessionToken } from './session.js';

const JWKS_TTL_MS = 10 * 60 * 1000;
const CLOCK_SKEW_S = 60;

/** @type {Map<string, { fetchedAt: number, keys: Map<string, CryptoKey> }>} */
const jwksCache = new Map();

export function _resetJwksCache() {
  jwksCache.clear();
}

function b64urlToBytes(segment) {
  const b64 = segment.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(segment.length / 4) * 4, '=');
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function decodeJson(segment) {
  return JSON.parse(new TextDecoder().decode(b64urlToBytes(segment)));
}

export function normalizeTeamDomain(value) {
  const host = String(value || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .toLowerCase();
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) ? host : '';
}

async function loadKeys(teamDomain, forceRefresh = false) {
  const cached = jwksCache.get(teamDomain);
  if (cached && !forceRefresh && Date.now() - cached.fetchedAt < JWKS_TTL_MS) return cached.keys;

  const res = await fetch(`https://${teamDomain}/cdn-cgi/access/certs`, { cf: { cacheTtl: 300 } });
  if (!res.ok) throw new Error(`Access certs fetch failed with ${res.status}`);
  const body = await res.json();
  const keys = new Map();
  for (const jwk of body.keys || []) {
    if (jwk.kty !== 'RSA' || !jwk.kid) continue;
    const key = await crypto.subtle.importKey(
      'jwk',
      { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify'],
    );
    keys.set(jwk.kid, key);
  }
  jwksCache.set(teamDomain, { fetchedAt: Date.now(), keys });
  return keys;
}

/**
 * Verify a Cloudflare Access JWT and return its claims.
 * @returns {Promise<{ email: string, claims: object }>}
 */
export async function verifyAccessJwt(token, { teamDomain, audience, now = Date.now() }) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('malformed token');
  const [h, p, s] = parts;
  const header = decodeJson(h);
  if (header.alg !== 'RS256' || !header.kid) throw new Error('unsupported token algorithm');

  let keys = await loadKeys(teamDomain);
  if (!keys.has(header.kid)) keys = await loadKeys(teamDomain, true); // key rotation
  const key = keys.get(header.kid);
  if (!key) throw new Error('unknown signing key');

  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    key,
    b64urlToBytes(s),
    new TextEncoder().encode(`${h}.${p}`),
  );
  if (!valid) throw new Error('bad signature');

  const claims = decodeJson(p);
  const nowS = Math.floor(now / 1000);
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(audience)) throw new Error('wrong audience');
  if (claims.iss !== `https://${teamDomain}`) throw new Error('wrong issuer');
  if (typeof claims.exp !== 'number' || claims.exp < nowS - CLOCK_SKEW_S) throw new Error('token expired');
  if (typeof claims.nbf === 'number' && claims.nbf > nowS + CLOCK_SKEW_S) throw new Error('token not yet valid');
  if (typeof claims.email !== 'string' || !claims.email.includes('@')) throw new Error('token has no email');
  return { email: claims.email.toLowerCase(), claims };
}

function parseAdminEmails(value) {
  return String(value || '')
    .split(/[,\s]+/)
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

function readToken(request) {
  const header = request.headers.get('cf-access-jwt-assertion');
  if (header) return header;
  const cookie = request.headers.get('cookie') || '';
  const m = cookie.match(/(?:^|;\s*)CF_Authorization=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}

function isLocalHost(request) {
  const host = new URL(request.url).hostname;
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}

/**
 * Authenticate and authorise an admin request. Accepted credentials, in order:
 *   1. local development bypass (localhost + ENVIRONMENT=development only)
 *   2. password-login session cookie (SESSION_SECRET + ADMIN_PASSWORD_HASH)
 *   3. Cloudflare Access JWT (optional: ACCESS_TEAM_DOMAIN + ACCESS_AUD)
 * Every route requires the email to be in ADMIN_EMAILS.
 * @returns {Promise<{ email: string, via: 'session' | 'access' | 'dev' }>}
 * @throws {HttpError} 503 when nothing is configured, 401/403 when not allowed
 */
export async function requireAdmin(request, env) {
  // Local development only: all three conditions must hold. ENVIRONMENT is
  // "production" in wrangler.jsonc and only overridden by a local .dev.vars.
  if (env.ENVIRONMENT === 'development' && env.DEV_ADMIN_EMAIL && isLocalHost(request)) {
    return { email: String(env.DEV_ADMIN_EMAIL).toLowerCase(), via: 'dev' };
  }

  const allowed = parseAdminEmails(env.ADMIN_EMAILS);
  const pw = passwordLoginConfig(env);
  const teamDomain = normalizeTeamDomain(env.ACCESS_TEAM_DOMAIN);
  const audience = String(env.ACCESS_AUD || '').trim();
  const accessEnabled = Boolean(teamDomain && audience);
  if (allowed.length === 0 || (!pw && !accessEnabled)) {
    throw new HttpError(503, 'admin_not_configured', 'Admin access is not configured on this deployment.');
  }

  // 2. password session
  const sessionToken = pw ? readCookie(request, SESSION_COOKIE) : null;
  if (sessionToken) {
    const email = await verifySessionToken(sessionToken, pw);
    if (email && allowed.includes(email)) return { email, via: 'session' };
  }

  // 3. Cloudflare Access
  const token = accessEnabled ? readToken(request) : null;
  if (token) {
    let identity;
    try {
      identity = await verifyAccessJwt(token, { teamDomain, audience });
    } catch (err) {
      console.warn(JSON.stringify({ level: 'warn', event: 'access_jwt_rejected', reason: String(err?.message || err) }));
      throw new HttpError(401, 'unauthenticated', 'Your admin session is invalid or has expired. Please sign in again.');
    }
    if (!allowed.includes(identity.email)) {
      throw new HttpError(403, 'forbidden', 'This account is not authorised to use the admin dashboard.');
    }
    return { email: identity.email, via: 'access' };
  }

  throw new HttpError(401, 'unauthenticated', 'Please sign in to continue.');
}

export { parseAdminEmails };
