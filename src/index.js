// MHS Cards Worker: routes /api/* and guards /admin. All other paths are
// static assets served directly by Cloudflare (see "assets" in wrangler.jsonc).

import { requireAdmin } from './lib/access.js';
import { errorResponse, HttpError, json, requestIdOf, withPageSecurityHeaders } from './lib/http.js';
import { enforceRateLimit, pruneRateLimits, RATE_LIMITS } from './lib/ratelimit.js';
import * as admin from './routes/admin.js';
import * as auth from './routes/auth.js';
import * as pub from './routes/public.js';

const ADMIN_PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' https://fonts.googleapis.com",
  "font-src https://fonts.gstatic.com",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');

function methodNotAllowed(allowed) {
  return json({ ok: false, error: 'method_not_allowed', message: 'Method not allowed.' }, 405, { Allow: allowed });
}

async function routeAdminApi(request, env, path) {
  // Login/logout are the only admin routes reachable without a session.
  if (path === '/api/admin/login') return request.method === 'POST' ? auth.handleLogin(request, env) : methodNotAllowed('POST');
  if (path === '/api/admin/logout') return request.method === 'POST' ? auth.handleLogout(request) : methodNotAllowed('POST');

  const who = await requireAdmin(request, env);
  await enforceRateLimit(env.DB, 'admin', who.email, RATE_LIMITS.admin);
  const m = request.method;
  let match;

  if (path === '/api/admin/me') return m === 'GET' ? admin.handleMe(who) : methodNotAllowed('GET');
  if (path === '/api/admin/stats') return m === 'GET' ? admin.handleStats(env) : methodNotAllowed('GET');
  if (path === '/api/admin/orders') return m === 'GET' ? admin.handleList(request, env) : methodNotAllowed('GET');

  if ((match = path.match(/^\/api\/admin\/orders\/([^/]+)$/))) {
    if (m === 'GET') return admin.handleDetail(env, match[1]);
    if (m === 'PATCH') return admin.handleUpdate(request, env, who, match[1]);
    if (m === 'DELETE') return admin.handleDelete(request, env, match[1]);
    return methodNotAllowed('GET, PATCH, DELETE');
  }
  if ((match = path.match(/^\/api\/admin\/orders\/([^/]+)\/notes$/))) {
    return m === 'POST' ? admin.handleAddNote(request, env, who, match[1]) : methodNotAllowed('POST');
  }
  if ((match = path.match(/^\/api\/admin\/orders\/([^/]+)\/files\/([^/]+)$/))) {
    return m === 'GET' ? admin.handleFile(request, env, match[1], match[2]) : methodNotAllowed('GET');
  }
  throw new HttpError(404, 'not_found', 'Not found.');
}

async function routeApi(request, env, path) {
  if (path.startsWith('/api/admin/') || path === '/api/admin') return routeAdminApi(request, env, path);

  const m = request.method;
  if (path === '/api/health') return m === 'GET' ? pub.handleHealth(request, env) : methodNotAllowed('GET');
  if (path === '/api/pricing') return m === 'GET' ? pub.handlePricing() : methodNotAllowed('GET');
  if (path === '/api/orders') return m === 'POST' ? pub.handleCreateOrder(request, env) : methodNotAllowed('POST');
  throw new HttpError(404, 'not_found', 'Not found.');
}

function adminDeniedPage(err) {
  const status = err instanceof HttpError ? err.status : 500;
  const message = err instanceof HttpError ? err.message : 'Something went wrong.';
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>MHS Cards Admin</title><link rel="stylesheet" href="/assets/admin.css"></head>
<body class="denied"><main class="denied-box"><p class="brand">MHS <span>CARDS</span></p><h1>Admin access required</h1>
<p>${message.replace(/[&<>"']/g, '')}</p><p><a class="btn" href="/admin/login">Sign in</a> <a class="btn ghost" href="/">Back to website</a></p></main></body></html>`;
  return new Response(html, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

const LOGIN_PATHS = new Set(['/admin/login', '/admin/login/', '/admin/login.html']);

async function routeAdminPage(request, env) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return methodNotAllowed('GET, HEAD');
  const url = new URL(request.url);

  if (LOGIN_PATHS.has(url.pathname)) {
    const res = await env.ASSETS.fetch(new Request(new URL('/admin/login', url), request));
    const out = withPageSecurityHeaders(res, { csp: ADMIN_PAGE_CSP });
    out.headers.set('X-Robots-Tag', 'noindex, nofollow');
    return out;
  }

  try {
    await requireAdmin(request, env);
  } catch (err) {
    if (err instanceof HttpError && err.status === 401) {
      return withPageSecurityHeaders(new Response(null, { status: 302, headers: { Location: '/admin/login' } }), { csp: ADMIN_PAGE_CSP });
    }
    return withPageSecurityHeaders(adminDeniedPage(err), { csp: ADMIN_PAGE_CSP });
  }
  const res = await env.ASSETS.fetch(request);
  const out = withPageSecurityHeaders(res, { csp: ADMIN_PAGE_CSP });
  out.headers.set('X-Robots-Tag', 'noindex, nofollow');
  return out;
}

export default {
  /** @param {Request} request */
  async fetch(request, env) {
    const requestId = requestIdOf(request);
    const path = new URL(request.url).pathname;
    try {
      if (path === '/api' || path.startsWith('/api/')) return await routeApi(request, env, path);
      if (path === '/admin' || path.startsWith('/admin/')) return await routeAdminPage(request, env);
      return await env.ASSETS.fetch(request);
    } catch (err) {
      return errorResponse(err, requestId);
    }
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(pruneRateLimits(env.DB));
  },
};
