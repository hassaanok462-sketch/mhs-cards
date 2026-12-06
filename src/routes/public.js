// Public API: health, pricing and order creation.

import { HttpError, json } from '../lib/http.js';
import { MAX_REQUEST_BYTES, readUpload } from '../lib/files.js';
import { createOrder, publicOrderSummary } from '../lib/orders.js';
import { pricingTable } from '../lib/pricing.js';
import { enforceRateLimit, ipHash, RATE_LIMITS } from '../lib/ratelimit.js';
import { cleanText, isUuid, validateOrderFields } from '../lib/validation.js';

export async function handleHealth(request, env) {
  let database = 'ok';
  try {
    await env.DB.prepare('SELECT 1').first();
  } catch {
    database = 'error';
  }
  return json(
    { ok: database === 'ok', service: 'mhs-cards', version: env.CF_VERSION_METADATA?.id || 'dev', database },
    database === 'ok' ? 200 : 503,
  );
}

export function handlePricing() {
  return json({ ok: true, pricing: pricingTable() }, 200, { 'Cache-Control': 'public, max-age=300' });
}

export async function handleCreateOrder(request, env) {
  const contentType = request.headers.get('content-type') || '';
  if (!contentType.toLowerCase().startsWith('multipart/form-data')) {
    throw new HttpError(415, 'unsupported_media_type', 'Orders must be submitted as multipart/form-data.');
  }
  const declaredLength = Number(request.headers.get('content-length') || 0);
  if (declaredLength > MAX_REQUEST_BYTES) {
    throw new HttpError(413, 'payload_too_large', 'The submission is too large. Design files must be 8 MB or smaller.');
  }

  const hashedIp = await ipHash(request);
  await enforceRateLimit(env.DB, 'orderCreate', hashedIp, RATE_LIMITS.orderCreate);

  let form;
  try {
    form = await request.formData();
  } catch {
    throw new HttpError(400, 'bad_request', 'The order form could not be read. Please try again.');
  }

  // Honeypot: real visitors never see or fill this field.
  if (cleanText(String(form.get('bot-field') ?? '')) !== '') {
    throw new HttpError(400, 'rejected', 'The submission was rejected.');
  }

  const idempotencyKey = request.headers.get('idempotency-key') || String(form.get('idempotency_key') ?? '');
  if (!isUuid(idempotencyKey)) {
    throw new HttpError(400, 'bad_request', 'Missing or invalid submission token. Please refresh the page and try again.');
  }

  const result = validateOrderFields((name) => form.get(name));
  const errors = result.ok ? {} : { ...result.errors };

  let upload = null;
  try {
    upload = await readUpload(form.get('design_file'));
  } catch (e) {
    if (e && e.field) errors[e.field] = e.message;
    else throw e;
  }

  if (Object.keys(errors).length > 0) {
    throw new HttpError(422, 'validation_failed', 'Please correct the highlighted fields.', { fields: errors });
  }

  const { order, created, duplicateOf } = await createOrder(env, {
    value: result.value,
    upload,
    idempotencyKey: idempotencyKey.toLowerCase(),
    ipHash: hashedIp,
    userAgent: (request.headers.get('user-agent') || '').slice(0, 300),
  });

  return json(
    {
      ok: true,
      created,
      duplicate: !created,
      duplicateOf: duplicateOf ?? null,
      order: publicOrderSummary(order, env.OWNER_WHATSAPP),
    },
    created ? 201 : 200,
  );
}
