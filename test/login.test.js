import { describe, expect, it } from 'vitest';
import { call, env, ORIGIN } from './helpers.js';
import { createSessionToken, hashPassword, verifyPassword, verifySessionToken } from '../src/lib/session.js';

const PASSWORD = env.TEST_ADMIN_PASSWORD;

function login(email, password, { headers = {}, ip } = {}) {
  return call('/api/admin/login', {
    method: 'POST',
    body: JSON.stringify({ email, password }),
    headers: { 'Content-Type': 'application/json', Origin: ORIGIN, ...(ip ? { 'cf-connecting-ip': ip } : {}), ...headers },
  });
}

function cookieFrom(res) {
  return (res.headers.get('set-cookie') || '').split(';')[0];
}

describe('password hashing', () => {
  it('hashes with a random salt and verifies correctly', async () => {
    const a = await hashPassword('Pakistan-Example-1', { iterations: 10_000 });
    const b = await hashPassword('Pakistan-Example-1', { iterations: 10_000 });
    expect(a).toMatch(/^pbkdf2\$10000\$/);
    expect(a).not.toBe(b);
    expect(await verifyPassword('Pakistan-Example-1', a)).toBe(true);
    expect(await verifyPassword('pakistan-example-1', a)).toBe(false);
    expect(await verifyPassword('anything', 'not-a-hash')).toBe(false);
  });
});

describe('admin login', () => {
  it('signs in with the right email and password and sets a hardened cookie', async () => {
    const res = await login('Owner@MHSCards.test ', PASSWORD);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, email: 'owner@mhscards.test' });
    const cookie = res.headers.get('set-cookie');
    expect(cookie).toMatch(/^mhs_admin=[\w-]+\.[\w-]+;/);
    for (const flag of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/', 'Max-Age=43200']) expect(cookie).toContain(flag);
    expect(cookie).not.toContain(PASSWORD);
  });

  it('gives the same generic error for a wrong password and an unknown email', async () => {
    const wrongPw = await login('owner@mhscards.test', 'wrong-password');
    const wrongEmail = await login('attacker@gmail.com', PASSWORD);
    expect(wrongPw.status).toBe(401);
    expect(wrongEmail.status).toBe(401);
    const [a, b] = [await wrongPw.json(), await wrongEmail.json()];
    expect(a.message).toBe('Incorrect email or password.');
    expect(b).toEqual(a);
    expect(wrongPw.headers.get('set-cookie')).toBeNull();
  });

  it('requires same-origin JSON (no CSRF login)', async () => {
    expect((await login('owner@mhscards.test', PASSWORD, { headers: { Origin: 'https://evil.example' } })).status).toBe(403);
    const form = await call('/api/admin/login', { method: 'POST', body: 'email=x&password=y', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: ORIGIN } });
    expect(form.status).toBe(415);
  });

  it('rate-limits repeated attempts from one IP (10 per 15 minutes)', async () => {
    const ip = '192.0.2.200';
    const statuses = [];
    for (let i = 0; i < 11; i++) statuses.push((await login('owner@mhscards.test', `guess-${i}`, { ip })).status);
    expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(statuses[10]).toBe(429);
    // even the correct password is refused while limited
    expect((await login('owner@mhscards.test', PASSWORD, { ip })).status).toBe(429);
  });

  it('a session cookie grants access to the dashboard and the admin API', async () => {
    const cookie = cookieFrom(await login('second@mhscards.test', PASSWORD));
    const me = await call('/api/admin/me', { headers: { Cookie: cookie } });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ email: 'second@mhscards.test', via: 'session' });
    const page = await call('/admin/', { headers: { Cookie: cookie } });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('ordersBody');
  });

  it('rejects tampered, forged, expired and stale-password sessions', async () => {
    const cookie = cookieFrom(await login('owner@mhscards.test', PASSWORD));
    const [name, token] = cookie.split('=');
    const [body, sig] = token.split('.');
    const forgedBody = btoa(JSON.stringify({ e: 'owner@mhscards.test', exp: 9999999999, pw: 'x', v: 1 })).replace(/=+$/, '');
    const bad = [
      `${name}=${body}.${sig.slice(0, -2)}AA`,
      `${name}=${forgedBody}.${sig}`,
      `${name}=garbage`,
      `${name}=${await createSessionToken('owner@mhscards.test', { secret: 'some-other-secret-0123456789abcdefgh', passwordHash: env.ADMIN_PASSWORD_HASH })}`,
      `${name}=${await createSessionToken('owner@mhscards.test', { secret: env.SESSION_SECRET, passwordHash: env.ADMIN_PASSWORD_HASH, now: Date.now() - 13 * 3600 * 1000 })}`,
      `${name}=${await createSessionToken('owner@mhscards.test', { secret: env.SESSION_SECRET, passwordHash: 'pbkdf2$100000$oldoldoldoldoldold$' + 'A'.repeat(43) })}`,
      `${name}=${await createSessionToken('removed@mhscards.test', { secret: env.SESSION_SECRET, passwordHash: env.ADMIN_PASSWORD_HASH })}`,
    ];
    for (const c of bad) expect((await call('/api/admin/me', { headers: { Cookie: c } })).status, c.slice(0, 40)).toBe(401);
  });

  it('changing the password invalidates existing sessions', async () => {
    const cookie = cookieFrom(await login('owner@mhscards.test', PASSWORD));
    const newHash = await hashPassword('A-New-Password-456', { iterations: 10_000 });
    const res = await call('/api/admin/me', { headers: { Cookie: cookie } }, { ...env, ADMIN_PASSWORD_HASH: newHash });
    expect(res.status).toBe(401);
    expect(await verifySessionToken(cookie.split('=')[1], { secret: env.SESSION_SECRET, passwordHash: env.ADMIN_PASSWORD_HASH })).toBe('owner@mhscards.test');
  });

  it('logout clears the cookie', async () => {
    const res = await call('/api/admin/logout', { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json', Origin: ORIGIN } });
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toMatch(/^mhs_admin=; .*Max-Age=0/);
  });

  it('serves the sign-in page without auth and redirects the dashboard to it', async () => {
    const page = await call('/admin/login');
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('id="loginForm"');
    expect(html).not.toContain('ordersBody');
    expect(page.headers.get('content-security-policy')).toContain("script-src 'self'");
    expect((await call('/admin/login.html')).status).toBe(200);
    const dash = await call('/admin/');
    expect(dash.status).toBe(302);
    expect(dash.headers.get('location')).toBe('/admin/login');
  });

  it('returns 503 when password login is not configured', async () => {
    const res = await call('/api/admin/login', {
      method: 'POST', body: JSON.stringify({ email: 'owner@mhscards.test', password: PASSWORD }),
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
    }, { ...env, SESSION_SECRET: 'short' });
    expect(res.status).toBe(503);
  });
});
