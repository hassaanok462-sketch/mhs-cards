// Order persistence: creation (with duplicate protection), queries and updates.

import { HttpError, sha256Hex } from './http.js';
import { formatPkr, PAYMENT_METHOD_LABEL } from './pricing.js';
import { deleteDesign, putDesign } from './storage.js';

export const ORDER_STATUSES = Object.freeze(['new', 'confirmed', 'in_production', 'shipped', 'delivered', 'cancelled']);
export const PAYMENT_STATUSES = Object.freeze(['pending', 'collected', 'refused']);

/** Identical submissions within this window are treated as duplicates. */
export const DUPLICATE_WINDOW_MINUTES = 10;

// Crockford base32 without easily confused characters (no I, L, O, U).
const ORDER_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** e.g. MHS-261206-7KQ2M9 — date (UTC, YYMMDD) + 6 random characters. */
export function generateOrderNumber(now = new Date()) {
  const y = String(now.getUTCFullYear()).slice(-2);
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  const rand = crypto.getRandomValues(new Uint8Array(6));
  const suffix = [...rand].map((b) => ORDER_ALPHABET[b & 31]).join('');
  return `MHS-${y}${m}${d}-${suffix}`;
}

export const ORDER_NUMBER_RE = /^MHS-\d{6}-[0-9A-HJKMNP-TV-Z]{6}$/;

/** Stable hash of what the customer asked for, used to catch accidental double submissions. */
export function orderFingerprint(v) {
  return sha256Hex(
    [v.whatsapp, v.email, v.customerName.toLowerCase(), v.city.toLowerCase(), v.deliveryAddress.toLowerCase(), v.quantity, v.nfcUrl || '', v.designDetails || ''].join('␟'),
  );
}

/** Public confirmation payload — contains only what the customer submitted. */
export function publicOrderSummary(row, ownerWhatsapp) {
  const message = [
    `Hello MHS Cards, I just placed order ${row.order_number}.`,
    `Package: ${row.package_label}`,
    `Total: ${formatPkr(row.total_pkr)} (Cash on Delivery)`,
  ].join('\n');
  return {
    orderNumber: row.order_number,
    packageLabel: row.package_label,
    quantity: row.quantity,
    totalPkr: row.total_pkr,
    totalFormatted: formatPkr(row.total_pkr),
    paymentMethod: PAYMENT_METHOD_LABEL,
    status: row.status,
    whatsappUrl: `https://wa.me/${ownerWhatsapp}?text=${encodeURIComponent(message)}`,
  };
}

async function findByIdempotencyKey(db, key) {
  return db.prepare('SELECT * FROM orders WHERE idempotency_key = ?1').bind(key).first();
}

async function findRecentDuplicate(db, fingerprint) {
  return db
    .prepare(
      `SELECT * FROM orders WHERE fingerprint = ?1
         AND created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?2)
       ORDER BY id DESC LIMIT 1`,
    )
    .bind(fingerprint, `-${DUPLICATE_WINDOW_MINUTES} minutes`)
    .first();
}

/**
 * Create an order. Returns { order, created, duplicateOf? }.
 * - Same idempotency key → the original order is returned (safe retries / double clicks).
 * - Same content within DUPLICATE_WINDOW_MINUTES → the original order is returned.
 * @param {{ DB: D1Database }} env
 */
export async function createOrder(env, { value, upload, idempotencyKey, ipHash, userAgent }) {
  const db = env.DB;

  const existing = await findByIdempotencyKey(db, idempotencyKey);
  if (existing) return { order: existing, created: false, duplicateOf: 'idempotency_key' };

  const fingerprint = await orderFingerprint(value);
  const recent = await findRecentDuplicate(db, fingerprint);
  if (recent) return { order: recent, created: false, duplicateOf: 'recent_submission' };

  for (let attempt = 0; attempt < 3; attempt++) {
    const orderNumber = generateOrderNumber();
    // Upload first: if storage fails, no order is created and the customer can retry.
    const stored = upload
      ? await putDesign(env, { orderNumber, bytes: upload.bytes, contentType: upload.type.contentType, ext: upload.type.ext })
      : null;

    const statements = [
      db
        .prepare(
          `INSERT INTO orders (order_number, idempotency_key, fingerprint, customer_name, email, whatsapp, city,
             delivery_address, package, package_label, quantity, total_pkr, nfc_url, design_details, ip_hash, user_agent)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)`,
        )
        .bind(
          orderNumber,
          idempotencyKey,
          fingerprint,
          value.customerName,
          value.email,
          value.whatsapp,
          value.city,
          value.deliveryAddress,
          value.package,
          value.packageLabel,
          value.quantity,
          value.totalPkr,
          value.nfcUrl,
          value.designDetails,
          ipHash,
          userAgent,
        ),
      db
        .prepare(
          `INSERT INTO order_events (order_id, actor, event_type, to_value)
           SELECT id, 'customer', 'created', 'new' FROM orders WHERE order_number = ?1`,
        )
        .bind(orderNumber),
    ];
    if (upload) {
      statements.push(
        db
          .prepare(
            `INSERT INTO order_files (order_id, storage, storage_key, storage_id, original_name, content_type, size_bytes)
             SELECT id, ?2, ?3, ?4, ?5, ?6, ?7 FROM orders WHERE order_number = ?1`,
          )
          .bind(orderNumber, stored.provider, stored.filePath, stored.fileId, upload.originalName, upload.type.contentType, upload.size),
      );
    }

    try {
      await db.batch(statements); // atomic: all statements commit or none do
      const order = await db.prepare('SELECT * FROM orders WHERE order_number = ?1').bind(orderNumber).first();
      return { order, created: true };
    } catch (err) {
      if (stored) await deleteDesign(env, stored.fileId);
      const msg = String(err?.message || err);
      if (msg.includes('UNIQUE') && msg.includes('idempotency_key')) {
        // A concurrent request with the same key won the race.
        const winner = await findByIdempotencyKey(db, idempotencyKey);
        if (winner) return { order: winner, created: false, duplicateOf: 'idempotency_key' };
      }
      if (msg.includes('UNIQUE') && msg.includes('order_number')) continue; // astronomically rare: retry
      throw err;
    }
  }
  throw new Error('could not allocate a unique order number');
}

// ---------------------------------------------------------------- admin queries

function escapeLike(s) {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * List orders with search, filters and pagination.
 * @param {D1Database} db
 */
export async function listOrders(db, { q, status, payment, from, to, page = 1, pageSize = 25 }) {
  const where = [];
  const binds = [];
  const bind = (v) => {
    binds.push(v);
    return `?${binds.length}`;
  };

  if (q) {
    const like = bind(`%${escapeLike(q)}%`);
    const digits = q.replace(/\D/g, '');
    const parts = [
      `order_number LIKE ${like} ESCAPE '\\'`,
      `customer_name LIKE ${like} ESCAPE '\\'`,
      `email LIKE ${like} ESCAPE '\\'`,
      `city LIKE ${like} ESCAPE '\\'`,
      `whatsapp LIKE ${like} ESCAPE '\\'`,
    ];
    if (digits.length >= 4) {
      // Let "0314 9945969" match the stored "+923149945969".
      parts.push(`whatsapp LIKE ${bind(`%${digits.replace(/^0/, '')}%`)}`);
    }
    where.push(`(${parts.join(' OR ')})`);
  }
  if (status) where.push(`status = ${bind(status)}`);
  if (payment) where.push(`payment_status = ${bind(payment)}`);
  if (from) where.push(`created_at >= ${bind(`${from}T00:00:00.000Z`)}`);
  if (to) where.push(`created_at <= ${bind(`${to}T23:59:59.999Z`)}`);

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const offset = (page - 1) * pageSize;

  const [countRow, rows] = await Promise.all([
    db.prepare(`SELECT COUNT(*) AS n FROM orders ${whereSql}`).bind(...binds).first(),
    db
      .prepare(
        `SELECT o.id, o.order_number, o.status, o.customer_name, o.whatsapp, o.email, o.city, o.package_label,
                o.quantity, o.total_pkr, o.payment_status, o.created_at,
                (SELECT COUNT(*) FROM order_files f WHERE f.order_id = o.id) AS file_count
           FROM orders o ${whereSql}
          ORDER BY o.created_at DESC, o.id DESC
          LIMIT ${bind(pageSize)} OFFSET ${bind(offset)}`,
      )
      .bind(...binds)
      .all(),
  ]);

  return { total: countRow?.n ?? 0, page, pageSize, orders: rows.results };
}

export async function getOrderDetail(db, orderNumber) {
  const order = await db.prepare('SELECT * FROM orders WHERE order_number = ?1').bind(orderNumber).first();
  if (!order) return null;
  const [files, notes, events] = await db.batch([
    db.prepare('SELECT id, original_name, content_type, size_bytes, created_at FROM order_files WHERE order_id = ?1 ORDER BY id').bind(order.id),
    db.prepare('SELECT id, author, body, created_at FROM order_notes WHERE order_id = ?1 ORDER BY id DESC').bind(order.id),
    db.prepare('SELECT id, actor, event_type, from_value, to_value, created_at FROM order_events WHERE order_id = ?1 ORDER BY id DESC').bind(order.id),
  ]);
  // Internal fields are not needed by the dashboard.
  const { idempotency_key: _k, fingerprint: _f, ip_hash: _i, ...safe } = order;
  return { order: safe, files: files.results, notes: notes.results, events: events.results };
}

export async function getStats(db) {
  const [byStatus, byPayment, totals] = await db.batch([
    db.prepare('SELECT status, COUNT(*) AS n FROM orders GROUP BY status'),
    db.prepare(`SELECT payment_status, COUNT(*) AS n FROM orders WHERE status <> 'cancelled' GROUP BY payment_status`),
    db.prepare(
      `SELECT
         COUNT(*) AS total_orders,
         COALESCE(SUM(CASE WHEN created_at >= strftime('%Y-%m-%dT00:00:00.000Z','now') THEN 1 ELSE 0 END), 0) AS orders_today,
         COALESCE(SUM(CASE WHEN created_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-7 days') THEN 1 ELSE 0 END), 0) AS orders_7d,
         COALESCE(SUM(CASE WHEN status <> 'cancelled' AND payment_status = 'pending' THEN total_pkr ELSE 0 END), 0) AS cod_pending_pkr,
         COALESCE(SUM(CASE WHEN payment_status = 'collected' THEN COALESCE(cod_amount_collected, total_pkr) ELSE 0 END), 0) AS cod_collected_pkr,
         COALESCE(SUM(CASE WHEN status <> 'cancelled' THEN quantity ELSE 0 END), 0) AS cards_ordered
       FROM orders`,
    ),
  ]);
  const statusCounts = Object.fromEntries(ORDER_STATUSES.map((s) => [s, 0]));
  for (const r of byStatus.results) statusCounts[r.status] = r.n;
  const paymentCounts = Object.fromEntries(PAYMENT_STATUSES.map((s) => [s, 0]));
  for (const r of byPayment.results) paymentCounts[r.payment_status] = r.n;
  return { ...totals.results[0], statusCounts, paymentCounts };
}

/**
 * Apply an admin update (status and/or COD payment) and record audit events.
 */
export async function updateOrder(db, orderNumber, changes, actor) {
  const order = await db.prepare('SELECT * FROM orders WHERE order_number = ?1').bind(orderNumber).first();
  if (!order) throw new HttpError(404, 'not_found', 'Order not found.');

  const sets = [];
  const binds = [];
  const events = [];
  const bind = (v) => {
    binds.push(v);
    return `?${binds.length}`;
  };

  if (changes.status && changes.status !== order.status) {
    sets.push(`status = ${bind(changes.status)}`);
    events.push(['status_changed', order.status, changes.status]);
  }

  if (changes.paymentStatus && changes.paymentStatus !== order.payment_status) {
    sets.push(`payment_status = ${bind(changes.paymentStatus)}`);
    events.push(['payment_changed', order.payment_status, changes.paymentStatus]);
    if (changes.paymentStatus === 'collected') {
      const amount = changes.codAmountCollected ?? order.total_pkr;
      sets.push(`cod_amount_collected = ${bind(amount)}`);
      sets.push(`cod_collected_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`);
      events.push(['cod_collected', null, formatPkr(amount)]);
    } else {
      sets.push('cod_amount_collected = NULL', 'cod_collected_at = NULL');
    }
  } else if (changes.codAmountCollected != null && order.payment_status === 'collected' && changes.codAmountCollected !== order.cod_amount_collected) {
    sets.push(`cod_amount_collected = ${bind(changes.codAmountCollected)}`);
    events.push(['cod_amount_corrected', order.cod_amount_collected == null ? null : formatPkr(order.cod_amount_collected), formatPkr(changes.codAmountCollected)]);
  }

  if (sets.length === 0) return { changed: false };

  sets.push(`updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`);
  const idParam = bind(order.id);
  const statements = [db.prepare(`UPDATE orders SET ${sets.join(', ')} WHERE id = ${idParam}`).bind(...binds)];
  for (const [type, fromV, toV] of events) {
    statements.push(
      db
        .prepare('INSERT INTO order_events (order_id, actor, event_type, from_value, to_value) VALUES (?1, ?2, ?3, ?4, ?5)')
        .bind(order.id, actor, type, fromV, toV),
    );
  }
  await db.batch(statements);
  return { changed: true };
}

export async function addNote(db, orderNumber, body, author) {
  const order = await db.prepare('SELECT id FROM orders WHERE order_number = ?1').bind(orderNumber).first();
  if (!order) throw new HttpError(404, 'not_found', 'Order not found.');
  return db
    .prepare('INSERT INTO order_notes (order_id, author, body) VALUES (?1, ?2, ?3) RETURNING id, author, body, created_at')
    .bind(order.id, author, body)
    .first();
}

/**
 * Permanently delete an order with its files, notes and history. Design files
 * are removed from ImageKit first; if any removal fails nothing is deleted, so
 * the admin can retry without leaving an untracked private file behind.
 */
export async function deleteOrder(env, orderNumber) {
  const db = env.DB;
  const order = await db.prepare('SELECT id FROM orders WHERE order_number = ?1').bind(orderNumber).first();
  if (!order) throw new HttpError(404, 'not_found', 'Order not found.');

  const files = await db.prepare('SELECT storage_id FROM order_files WHERE order_id = ?1').bind(order.id).all();
  for (const f of files.results) {
    if (f.storage_id && !(await deleteDesign(env, f.storage_id))) {
      throw new HttpError(502, 'storage_delete_failed', 'Could not delete the design file from storage. The order was not deleted; please try again.');
    }
  }

  await db.batch(
    ['order_notes', 'order_events', 'order_files'].map((t) => db.prepare(`DELETE FROM ${t} WHERE order_id = ?1`).bind(order.id))
      .concat(db.prepare('DELETE FROM orders WHERE id = ?1').bind(order.id)),
  );
}
