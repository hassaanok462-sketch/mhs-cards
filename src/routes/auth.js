// Admin password login / logout.

import { parseAdminEmails } from '../lib/access.js';
import { HttpError, json, sha256Hex } from '../lib/http.js';
import { enforceRateLimit, ipHash, RATE_LIMITS } from '../lib/ratelimit.js';
import { clearSessionCookie, createSessionToken, passwordLoginConfig, sessionCookie, verifyPassword } from '../lib/session.js';
import { readJsonBody } from './admin.js';

export async function handleLogin(request, env) {
  const body = await readJsonBody(request); // same-origin JSON only (CSRF protection)
  await enforceRateLimit(env.DB, 'adminLogin', await ipHash(request), RATE_LIMITS.adminLogin);

  const pw = passwordLoginConfig(env);
  const allowed = parseAdminEmails(env.ADMIN_EMAILS);
  if (!pw || allowed.length === 0) {
    throw new HttpError(503, 'admin_not_configured', 'Password login is not configured on this deployment.');
  }

  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase().slice(0, 254) : '';
  const password = typeof body.password === 'string' ? body.password.slice(0, 256) : '';
  if (!email || !password) throw new HttpError(400, 'bad_request', 'Enter your email and password.');

  await enforceRateLimit(env.DB, 'adminLoginEmail', await sha256Hex(`login:${email}`), RATE_LIMITS.adminLoginEmail);

  // Always run the (slow) password check so wrong emails and wrong passwords take the same time.
  const passwordOk = await verifyPassword(password, pw.passwordHash);
  if (!passwordOk || !allowed.includes(email)) {
    console.warn(JSON.stringify({ level: 'warn', event: 'admin_login_failed' }));
    throw new HttpError(401, 'invalid_credentials', 'Incorrect email or password.');
  }

  const token = await createSessionToken(email, pw);
  console.log(JSON.stringify({ level: 'info', event: 'admin_login', email }));
  return json({ ok: true, email }, 200, { 'Set-Cookie': sessionCookie(token) });
}

export async function handleLogout(request) {
  await readJsonBody(request);
  return json({ ok: true }, 200, { 'Set-Cookie': clearSessionCookie() });
}
