// Email + password admin login with signed session cookies.
//
// - The password is never stored: only a salted PBKDF2-SHA256 hash, kept as the
//   Worker secret ADMIN_PASSWORD_HASH ("pbkdf2$<iterations>$<salt>$<hash>").
// - Sessions are HMAC-SHA256-signed tokens (secret SESSION_SECRET) in an
//   HttpOnly, Secure, SameSite=Strict cookie. Tokens embed a fingerprint of the
//   password hash, so changing the password signs out every session.

export const SESSION_COOKIE = 'mhs_admin';
export const SESSION_TTL_SECONDS = 12 * 60 * 60;
// Default work factor for new hashes. Sized to keep a login inside the Workers
// Free plan's 10 ms CPU budget; brute force is also capped by login rate limits.
export const PBKDF2_ITERATIONS = 20_000;
const MIN_ITERATIONS = 10_000;
const MAX_ITERATIONS = 100_000; // Workers' maximum for PBKDF2

const enc = new TextEncoder();

function b64url(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fromB64url(str) {
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(str.length / 4) * 4, '=');
  const bin = atob(b64);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

/** Constant-time comparison of two byte arrays. */
export function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function pbkdf2(password, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256));
}

export async function hashPassword(password, { iterations = PBKDF2_ITERATIONS, salt = crypto.getRandomValues(new Uint8Array(16)) } = {}) {
  const hash = await pbkdf2(password, salt, iterations);
  return `pbkdf2$${iterations}$${b64url(salt)}$${b64url(hash)}`;
}

function parseHash(stored) {
  const m = /^pbkdf2\$(\d{4,7})\$([A-Za-z0-9_-]{16,})\$([A-Za-z0-9_-]{43})$/.exec(String(stored || '').trim());
  if (!m) return null;
  const iterations = Number(m[1]);
  if (iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS) return null;
  return { iterations, salt: fromB64url(m[2]), hash: fromB64url(m[3]) };
}

export function isValidPasswordHash(stored) {
  return parseHash(stored) !== null;
}

/** Verify a password. Always does the full PBKDF2 work, even for a bad stored hash. */
export async function verifyPassword(password, stored) {
  const parsed = parseHash(stored);
  const salt = parsed?.salt ?? new Uint8Array(16);
  const iterations = parsed?.iterations ?? PBKDF2_ITERATIONS;
  const candidate = await pbkdf2(String(password ?? ''), salt, iterations);
  return parsed ? timingSafeEqual(candidate, parsed.hash) : false;
}

async function hmacKey(secret) {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

async function passwordFingerprint(secret, passwordHash) {
  const key = await hmacKey(secret);
  const mac = await crypto.subtle.sign('HMAC', key, enc.encode(`pw:${passwordHash}`));
  return b64url(mac).slice(0, 16);
}

export async function createSessionToken(email, { secret, passwordHash, now = Date.now(), ttl = SESSION_TTL_SECONDS }) {
  const payload = { e: email, exp: Math.floor(now / 1000) + ttl, pw: await passwordFingerprint(secret, passwordHash), v: 1 };
  const body = b64url(enc.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(body));
  return `${body}.${b64url(sig)}`;
}

/** @returns {Promise<string|null>} the session email, or null if invalid/expired */
export async function verifySessionToken(token, { secret, passwordHash, now = Date.now() }) {
  const parts = String(token || '').split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  let sigOk = false;
  try {
    sigOk = await crypto.subtle.verify('HMAC', await hmacKey(secret), fromB64url(parts[1]), enc.encode(parts[0]));
  } catch {
    return null;
  }
  if (!sigOk) return null;
  let payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(fromB64url(parts[0])));
  } catch {
    return null;
  }
  if (payload.v !== 1 || typeof payload.e !== 'string' || typeof payload.exp !== 'number') return null;
  if (payload.exp <= Math.floor(now / 1000)) return null;
  if (payload.pw !== (await passwordFingerprint(secret, passwordHash))) return null; // password changed
  return payload.e;
}

export function readCookie(request, name) {
  const cookie = request.headers.get('cookie') || '';
  for (const part of cookie.split(/;\s*/)) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i) === name) return part.slice(i + 1);
  }
  return null;
}

export function sessionCookie(token, maxAge = SESSION_TTL_SECONDS) {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
}

export function clearSessionCookie() {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}

/** Password login is enabled only when every piece is configured correctly. */
export function passwordLoginConfig(env) {
  const secret = String(env.SESSION_SECRET || '');
  const passwordHash = String(env.ADMIN_PASSWORD_HASH || '').trim();
  if (secret.length < 32 || !isValidPasswordHash(passwordHash)) return null;
  return { secret, passwordHash };
}
