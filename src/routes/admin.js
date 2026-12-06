// Admin API. Every handler here runs only after requireAdmin() succeeded.

import { HttpError, json } from '../lib/http.js';
import {
  addNote,
  deleteOrder,
  getOrderDetail,
  getStats,
  listOrders,
  ORDER_NUMBER_RE,
  ORDER_STATUSES,
  PAYMENT_STATUSES,
  updateOrder,
} from '../lib/orders.js';
import { MAX_QUANTITY, CUSTOM_UNIT_PRICE } from '../lib/pricing.js';
import { cleanText } from '../lib/validation.js';
import { getDesign } from '../lib/storage.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const INLINE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const MAX_COD_AMOUNT = MAX_QUANTITY * CUSTOM_UNIT_PRICE * 2;

/**
 * Admin writes are only accepted as same-origin JSON. Together with the
 * SameSite Access cookie this blocks cross-site request forgery.
 */
export async function readJsonBody(request) {
  const origin = request.headers.get('origin');
  if (!origin || origin !== new URL(request.url).origin) {
    throw new HttpError(403, 'bad_origin', 'Cross-origin admin requests are not allowed.');
  }
  if (!(request.headers.get('content-type') || '').toLowerCase().startsWith('application/json')) {
    throw new HttpError(415, 'unsupported_media_type', 'Expected application/json.');
  }
  const text = await request.text();
  if (text.length > 20_000) throw new HttpError(413, 'payload_too_large', 'Request body too large.');
  try {
    const body = JSON.parse(text);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('not an object');
    return body;
  } catch {
    throw new HttpError(400, 'bad_request', 'Invalid JSON body.');
  }
}

function orderNumberFrom(raw) {
  const n = decodeURIComponent(raw).toUpperCase();
  if (!ORDER_NUMBER_RE.test(n)) throw new HttpError(404, 'not_found', 'Order not found.');
  return n;
}

export function handleMe(admin) {
  return json({ ok: true, email: admin.email, via: admin.via });
}

export async function handleStats(env) {
  return json({ ok: true, stats: await getStats(env.DB) });
}

export async function handleList(request, env) {
  const url = new URL(request.url);
  const p = url.searchParams;
  const q = cleanText(p.get('q') || '').slice(0, 100);
  const status = p.get('status') || '';
  const payment = p.get('payment') || '';
  const from = p.get('from') || '';
  const to = p.get('to') || '';
  const page = Math.max(1, Math.min(10_000, parseInt(p.get('page') || '1', 10) || 1));
  const pageSize = Math.max(1, Math.min(100, parseInt(p.get('pageSize') || '25', 10) || 25));

  if (status && !ORDER_STATUSES.includes(status)) throw new HttpError(400, 'bad_request', 'Unknown status filter.');
  if (payment && !PAYMENT_STATUSES.includes(payment)) throw new HttpError(400, 'bad_request', 'Unknown payment filter.');
  if ((from && !DATE_RE.test(from)) || (to && !DATE_RE.test(to))) {
    throw new HttpError(400, 'bad_request', 'Dates must be YYYY-MM-DD.');
  }

  return json({ ok: true, ...(await listOrders(env.DB, { q, status, payment, from, to, page, pageSize })) });
}

export async function handleDetail(env, rawNumber) {
  const detail = await getOrderDetail(env.DB, orderNumberFrom(rawNumber));
  if (!detail) throw new HttpError(404, 'not_found', 'Order not found.');
  return json({ ok: true, ...detail });
}

export async function handleUpdate(request, env, admin, rawNumber) {
  const orderNumber = orderNumberFrom(rawNumber);
  const body = await readJsonBody(request);
  const changes = {};
  const fields = {};

  if (body.status !== undefined) {
    if (!ORDER_STATUSES.includes(body.status)) fields.status = 'Unknown order status.';
    else changes.status = body.status;
  }
  if (body.paymentStatus !== undefined) {
    if (!PAYMENT_STATUSES.includes(body.paymentStatus)) fields.paymentStatus = 'Unknown payment status.';
    else changes.paymentStatus = body.paymentStatus;
  }
  if (body.codAmountCollected !== undefined && body.codAmountCollected !== null && body.codAmountCollected !== '') {
    const amount = Number(body.codAmountCollected);
    if (!Number.isInteger(amount) || amount < 0 || amount > MAX_COD_AMOUNT) {
      fields.codAmountCollected = 'Collected amount must be a whole number of rupees.';
    } else changes.codAmountCollected = amount;
  }
  if (Object.keys(fields).length) throw new HttpError(422, 'validation_failed', 'Invalid update.', { fields });
  if (Object.keys(changes).length === 0) throw new HttpError(400, 'bad_request', 'Nothing to update.');

  const result = await updateOrder(env.DB, orderNumber, changes, admin.email);
  const detail = await getOrderDetail(env.DB, orderNumber);
  return json({ ok: true, changed: result.changed, ...detail });
}

export async function handleAddNote(request, env, admin, rawNumber) {
  const orderNumber = orderNumberFrom(rawNumber);
  const body = await readJsonBody(request);
  const text = cleanText(typeof body.body === 'string' ? body.body : '', { multiline: true });
  if (text.length < 1 || text.length > 2000) {
    throw new HttpError(422, 'validation_failed', 'Notes must be 1–2000 characters.', { fields: { body: 'Notes must be 1–2000 characters.' } });
  }
  const note = await addNote(env.DB, orderNumber, text, admin.email);
  return json({ ok: true, note }, 201);
}

/** Permanent delete. The body must repeat the order number, so a stray request cannot delete the wrong order. */
export async function handleDelete(request, env, rawNumber) {
  const orderNumber = orderNumberFrom(rawNumber);
  const body = await readJsonBody(request);
  if (String(body.confirm || '').toUpperCase() !== orderNumber) {
    throw new HttpError(422, 'validation_failed', 'Confirm the order number to delete it.', { fields: { confirm: 'Must match the order number.' } });
  }
  await deleteOrder(env, orderNumber);
  return json({ ok: true, deleted: orderNumber });
}

/** Stream a private design file from R2. Never cached, never executable. */
export async function handleFile(request, env, rawNumber, rawFileId) {
  const orderNumber = orderNumberFrom(rawNumber);
  const fileId = Number(rawFileId);
  if (!Number.isInteger(fileId) || fileId < 1) throw new HttpError(404, 'not_found', 'File not found.');

  const file = await env.DB.prepare(
    `SELECT f.storage_key, f.original_name, f.content_type, f.size_bytes FROM order_files f
       JOIN orders o ON o.id = f.order_id
      WHERE f.id = ?1 AND o.order_number = ?2`,
  )
    .bind(fileId, orderNumber)
    .first();
  if (!file) throw new HttpError(404, 'not_found', 'File not found.');

  const object = await getDesign(env, file.storage_key);
  if (!object) throw new HttpError(404, 'not_found', 'The file is missing from storage.');

  const inline = new URL(request.url).searchParams.get('inline') === '1' && INLINE_TYPES.has(file.content_type);
  const filename = `${orderNumber}-${file.original_name}`.replace(/[^A-Za-z0-9._-]/g, '_');

  return new Response(object.body, {
    headers: {
      'Content-Type': file.content_type,
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${filename}"`,
      'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}
