// HTTP helpers: JSON responses, typed errors and security headers.

export class HttpError extends Error {
  /**
   * @param {number} status
   * @param {string} code machine-readable error code
   * @param {string} message safe, user-facing message
   * @param {Record<string, unknown>} [extra]
   */
  constructor(status, code, message, extra) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const API_SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'DENY',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
};

export function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...API_SECURITY_HEADERS,
      ...headers,
    },
  });
}

export function errorResponse(err, requestId) {
  if (err instanceof HttpError) {
    return json(
      { ok: false, error: err.code, message: err.message, ...(err.extra || {}) },
      err.status,
      err.status === 429 && err.extra?.retryAfter ? { 'Retry-After': String(err.extra.retryAfter) } : {},
    );
  }
  console.error(JSON.stringify({ level: 'error', requestId, message: String(err?.message || err), stack: err?.stack }));
  return json(
    { ok: false, error: 'internal_error', message: 'Something went wrong on our side. Please try again or contact us on WhatsApp.', requestId },
    500,
  );
}

/** Security headers for HTML pages served by the Worker (admin dashboard). */
export function withPageSecurityHeaders(response, { csp }) {
  const res = new Response(response.body, response);
  res.headers.set('Content-Security-Policy', csp);
  res.headers.set('X-Content-Type-Options', 'nosniff');
  res.headers.set('Referrer-Policy', 'same-origin');
  res.headers.set('X-Frame-Options', 'DENY');
  res.headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  res.headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.headers.set('Cache-Control', 'private, no-store');
  return res;
}

export function requestIdOf(request) {
  return request.headers.get('cf-ray') || crypto.randomUUID();
}

/** SHA-256 hex digest of a string. */
export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
