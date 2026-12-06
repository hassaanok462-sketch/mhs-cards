import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { accessToken, adminCall, adminJson, call, env, mockAccessCerts, ORIGIN, orderForm, PDF_BYTES, PNG_BYTES, postOrder } from './helpers.js';
import { imagekit } from './fake-imagekit.js';

let pdfOrder;
let pngOrder;

beforeEach(async () => {
  await mockAccessCerts();
});
afterEach(() => vi.restoreAllMocks());

beforeAll(async () => {
  const pdf = new File([PDF_BYTES], 'design.pdf', { type: 'application/pdf' });
  pdfOrder = (await (await postOrder(orderForm({ full_name: 'Pdf Customer', city: 'Karachi' }, { file: pdf }))).json()).order.orderNumber;
  const png = new File([PNG_BYTES], 'logo.png', { type: 'image/png' });
  pngOrder = (await (await postOrder(orderForm({ full_name: 'Ayesha Siddiqui', city: 'Peshawar', whatsapp: '+92 321 7654321', quantity: '50', package: '50' }, { file: png }))).json()).order.orderNumber;
});

describe('admin authentication & authorisation', () => {
  it('refuses requests without an Access token', async () => {
    const res = await call('/api/admin/orders');
    expect(res.status).toBe(401);
  });

  it('accepts a valid Access JWT for an allow-listed admin', async () => {
    const res = await adminCall('/api/admin/me');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ email: 'owner@mhscards.test', via: 'access' });
  });

  it('also accepts the CF_Authorization cookie', async () => {
    const token = await accessToken();
    const res = await call('/api/admin/me', { headers: { Cookie: `other=1; CF_Authorization=${token}` } });
    expect(res.status).toBe(200);
  });

  it('forbids authenticated users who are not on the admin allow-list', async () => {
    const res = await adminCall('/api/admin/orders', {}, { email: 'stranger@gmail.com' });
    expect(res.status).toBe(403);
  });

  it.each([
    ['expired token', { exp: Math.floor(Date.now() / 1000) - 3600 }],
    ['wrong audience', { aud: ['some-other-app'] }],
    ['wrong issuer', { iss: 'https://evil.cloudflareaccess.com' }],
    ['not yet valid', { nbf: Math.floor(Date.now() / 1000) + 3600 }],
    ['missing email', { email: undefined }],
  ])('rejects a JWT with %s', async (_label, claims) => {
    const res = await adminCall('/api/admin/me', {}, claims);
    expect(res.status).toBe(401);
  });

  it('rejects a JWT signed by an attacker key', async () => {
    const attacker = await crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign', 'verify'],
    );
    const forged = await accessToken({}, { signWith: attacker });
    const res = await call('/api/admin/me', { headers: { 'Cf-Access-Jwt-Assertion': forged } });
    expect(res.status).toBe(401);
  });

  it('rejects tokens with an alg other than RS256 (alg=none attack)', async () => {
    const enc = (o) => btoa(JSON.stringify(o)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
    const none = `${enc({ alg: 'none', kid: 'test-key-1' })}.${enc({ email: 'owner@mhscards.test', aud: ['test-aud-tag'], iss: 'https://mhs-test.cloudflareaccess.com', exp: 9999999999 })}.`;
    const res = await call('/api/admin/me', { headers: { 'Cf-Access-Jwt-Assertion': none } });
    expect(res.status).toBe(401);
  });

  it('fails closed with 503 when Access is not configured', async () => {
    const res = await call('/api/admin/me', { headers: { 'Cf-Access-Jwt-Assertion': await accessToken() } }, { ...env, ACCESS_AUD: '', ADMIN_PASSWORD_HASH: '', SESSION_SECRET: '' });
    expect(res.status).toBe(503);
    const noAdmins = await call('/api/admin/me', { headers: { 'Cf-Access-Jwt-Assertion': await accessToken() } }, { ...env, ADMIN_EMAILS: '' });
    expect(noAdmins.status).toBe(503);
    expect(res.status).toBe(503);
  });

  it('never honours the dev bypass in production, even on localhost', async () => {
    const prodEnv = { ...env, ENVIRONMENT: 'production', DEV_ADMIN_EMAIL: 'dev@localhost' };
    expect((await call('http://localhost:8787/api/admin/me', {}, prodEnv)).status).toBe(401);
    const devEnv = { ...env, ENVIRONMENT: 'development', DEV_ADMIN_EMAIL: 'dev@localhost' };
    expect((await call('https://mhs-cards.example.workers.dev/api/admin/me', {}, devEnv)).status).toBe(401);
    expect((await call('http://localhost:8787/api/admin/me', {}, devEnv)).status).toBe(200);
  });

  it('protects the admin dashboard page itself', async () => {
    const denied = await call('/admin/');
    expect(denied.status).toBe(302);
    expect(denied.headers.get('location')).toBe('/admin/login');
    expect(await denied.text()).not.toContain('ordersBody');
    const ok = await adminCall('/admin/');
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain('ordersBody');
    expect(ok.headers.get('content-security-policy')).toContain("script-src 'self'");
    expect(ok.headers.get('x-robots-tag')).toContain('noindex');
  });
});

describe('admin order management', () => {
  it('lists orders newest first without exposing internal fields', async () => {
    const { orders, total } = await (await adminCall('/api/admin/orders')).json();
    expect(total).toBeGreaterThanOrEqual(2);
    expect(orders[0].order_number).toBe(pngOrder);
    expect(orders[0]).not.toHaveProperty('idempotency_key');
    expect(orders[0]).not.toHaveProperty('ip_hash');
    expect(orders[0].file_count).toBe(1);
  });

  it('searches by name, city, order number and phone digits', async () => {
    const search = async (q) => (await (await adminCall(`/api/admin/orders?q=${encodeURIComponent(q)}`)).json()).orders.map((o) => o.order_number);
    expect(await search('ayesha')).toEqual([pngOrder]);
    expect(await search('Peshawar')).toEqual([pngOrder]);
    expect(await search(pngOrder.slice(-6))).toEqual([pngOrder]);
    expect(await search('0321 7654321')).toEqual([pngOrder]);
    expect(await search('%')).toEqual([]); // LIKE wildcards are escaped
    expect(await search("' OR 1=1 --")).toEqual([]);
  });

  it('filters by status, payment and date, and validates filters', async () => {
    const today = new Date().toISOString().slice(0, 10);
    expect((await (await adminCall(`/api/admin/orders?status=new&from=${today}&to=${today}`)).json()).total).toBeGreaterThanOrEqual(2);
    expect((await (await adminCall('/api/admin/orders?status=delivered')).json()).total).toBe(0);
    expect((await adminCall('/api/admin/orders?status=hacked')).status).toBe(400);
    expect((await adminCall('/api/admin/orders?from=yesterday')).status).toBe(400);
  });

  it('returns full order detail with files, notes and history', async () => {
    const res = await adminCall(`/api/admin/orders/${pngOrder}`);
    expect(res.status).toBe(200);
    const d = await res.json();
    expect(d.order).toMatchObject({ customer_name: 'Ayesha Siddiqui', whatsapp: '+923217654321', total_pkr: 14000 });
    expect(d.order).not.toHaveProperty('fingerprint');
    expect(d.files).toHaveLength(1);
    expect(d.events[0].event_type).toBe('created');
    expect((await adminCall('/api/admin/orders/MHS-000000-AAAAAA')).status).toBe(404);
    expect((await adminCall('/api/admin/orders/..%2F..%2Fetc')).status).toBe(404);
  });

  it('updates status and COD collection with an audit trail', async () => {
    let res = await adminJson(`/api/admin/orders/${pngOrder}`, 'PATCH', { status: 'shipped' });
    expect(res.status).toBe(200);
    res = await adminJson(`/api/admin/orders/${pngOrder}`, 'PATCH', { status: 'delivered', paymentStatus: 'collected' });
    const d = await res.json();
    expect(d.order).toMatchObject({ status: 'delivered', payment_status: 'collected', cod_amount_collected: 14000 });
    expect(d.order.cod_collected_at).toBeTruthy();
    expect(d.events.map((e) => e.event_type)).toEqual(['cod_collected', 'payment_changed', 'status_changed', 'status_changed', 'created']);
    expect(d.events[0].actor).toBe('owner@mhscards.test');

    res = await adminJson(`/api/admin/orders/${pngOrder}`, 'PATCH', { codAmountCollected: 13500 });
    expect((await res.json()).order.cod_amount_collected).toBe(13500);

    const stats = (await (await adminCall('/api/admin/stats')).json()).stats;
    expect(stats.statusCounts.delivered).toBe(1);
    expect(stats.paymentCounts.collected).toBe(1);
    expect(stats.cod_collected_pkr).toBe(13500);
  });

  it('validates updates', async () => {
    expect((await adminJson(`/api/admin/orders/${pdfOrder}`, 'PATCH', { status: 'teleported' })).status).toBe(422);
    expect((await adminJson(`/api/admin/orders/${pdfOrder}`, 'PATCH', { paymentStatus: 'collected', codAmountCollected: -5 })).status).toBe(422);
    expect((await adminJson(`/api/admin/orders/${pdfOrder}`, 'PATCH', {})).status).toBe(400);
  });

  it('blocks cross-site (CSRF) and non-JSON admin writes', async () => {
    const token = await accessToken();
    const base = { method: 'PATCH', body: JSON.stringify({ status: 'cancelled' }) };
    const evil = await call(`/api/admin/orders/${pdfOrder}`, { ...base, headers: { 'Cf-Access-Jwt-Assertion': token, 'Content-Type': 'application/json', Origin: 'https://evil.example' } });
    expect(evil.status).toBe(403);
    const noOrigin = await call(`/api/admin/orders/${pdfOrder}`, { ...base, headers: { 'Cf-Access-Jwt-Assertion': token, 'Content-Type': 'application/json' } });
    expect(noOrigin.status).toBe(403);
    const form = await call(`/api/admin/orders/${pdfOrder}`, { ...base, headers: { 'Cf-Access-Jwt-Assertion': token, 'Content-Type': 'text/plain', Origin: ORIGIN } });
    expect(form.status).toBe(415);
    const row = await env.DB.prepare('SELECT status FROM orders WHERE order_number = ?').bind(pdfOrder).first();
    expect(row.status).toBe('new');
  });

  it('adds internal notes', async () => {
    const res = await adminJson(`/api/admin/orders/${pdfOrder}/notes`, 'POST', { body: 'Customer wants gold foil <b>name</b>' });
    expect(res.status).toBe(201);
    expect((await res.json()).note).toMatchObject({ author: 'owner@mhscards.test', body: 'Customer wants gold foil <b>name</b>' });
    expect((await adminJson(`/api/admin/orders/${pdfOrder}/notes`, 'POST', { body: '   ' })).status).toBe(422);
    const d = await (await adminCall(`/api/admin/orders/${pdfOrder}`)).json();
    expect(d.notes).toHaveLength(1);
  });
});

describe('private design files', () => {
  async function fileUrl(orderNumber) {
    const d = await (await adminCall(`/api/admin/orders/${orderNumber}`)).json();
    return `/api/admin/orders/${orderNumber}/files/${d.files[0].id}`;
  }

  it('are never accessible without admin auth', async () => {
    const url = await fileUrl(pngOrder);
    expect((await call(url)).status).toBe(401);
    expect((await call(`/orders/${pngOrder}`)).status).toBe(404);
    expect((await call(`/admin/../api/admin/orders/${pngOrder}`)).status).toBe(401);
  });

  it('are served to admins as non-cacheable attachments', async () => {
    const res = await adminCall(await fileUrl(pngOrder));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('content-disposition')).toMatch(/^attachment; filename="MHS-/);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG_BYTES);
  });

  it('only previews raster images inline; PDFs are always sandboxed downloads', async () => {
    const png = await adminCall(`${await fileUrl(pngOrder)}?inline=1`);
    expect(png.headers.get('content-disposition')).toMatch(/^inline/);
    const pdf = await adminCall(`${await fileUrl(pdfOrder)}?inline=1`);
    expect(pdf.headers.get('content-disposition')).toMatch(/^attachment/);
    expect(pdf.headers.get('content-security-policy')).toContain('sandbox');
    expect(pdf.headers.get('x-content-type-options')).toBe('nosniff');
    expect(new Uint8Array(await pdf.arrayBuffer())).toEqual(PDF_BYTES);
  });

  it('are private on ImageKit: an unsigned or tampered URL is refused', async () => {
    const row = await env.DB.prepare('SELECT f.storage_key FROM order_files f JOIN orders o ON o.id = f.order_id WHERE o.order_number = ?').bind(pngOrder).first();
    expect((await fetch(`https://ik.imagekit.io/ebzcrhdmq${row.storage_key}`)).status).toBe(403);
    const { signedOriginalUrl, storageConfig } = await import('../src/lib/storage.js');
    const signed = await signedOriginalUrl(storageConfig(env), row.storage_key);
    expect((await fetch(signed)).status).toBe(200);
    expect((await fetch(signed.replace(/ik-s=./, 'ik-s=0'))).status).toBe(403);
  });

  it('returns 404 when the file is gone from storage', async () => {
    const row = await env.DB.prepare('SELECT f.storage_key FROM order_files f JOIN orders o ON o.id = f.order_id WHERE o.order_number = ?').bind(pdfOrder).first();
    const saved = imagekit.files.get(row.storage_key);
    imagekit.files.delete(row.storage_key);
    try {
      expect((await adminCall(await fileUrl(pdfOrder))).status).toBe(404);
    } finally {
      imagekit.files.set(row.storage_key, saved);
    }
  });

  it('cannot be fetched through a different order number', async () => {
    const url = await fileUrl(pngOrder);
    const fileId = url.split('/').pop();
    expect((await adminCall(`/api/admin/orders/${pdfOrder}/files/${fileId}`)).status).toBe(404);
  });
});

describe('deleting an order', () => {
  async function newOrderWithFile() {
    const png = new File([PNG_BYTES], 'logo.png', { type: 'image/png' });
    const orderNumber = (await (await postOrder(orderForm({ full_name: 'Delete Me' }, { file: png }))).json()).order.orderNumber;
    await adminJson(`/api/admin/orders/${orderNumber}/notes`, 'POST', { body: 'note' });
    await adminJson(`/api/admin/orders/${orderNumber}`, 'PATCH', { status: 'confirmed' });
    const row = await env.DB.prepare('SELECT o.id, f.storage_key, f.storage_id FROM orders o JOIN order_files f ON f.order_id = o.id WHERE o.order_number = ?').bind(orderNumber).first();
    return { orderNumber, ...row };
  }
  async function rowCounts(orderId) {
    const q = (table, col) => env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${col} = ?`).bind(orderId).first('n');
    return [await q('orders', 'id'), await q('order_files', 'order_id'), await q('order_notes', 'order_id'), await q('order_events', 'order_id')];
  }

  it('removes the order, its files, notes and history, and the design file in ImageKit', async () => {
    const o = await newOrderWithFile();
    const res = await adminJson(`/api/admin/orders/${o.orderNumber}`, 'DELETE', { confirm: o.orderNumber });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, deleted: o.orderNumber });
    expect(await rowCounts(o.id)).toEqual([0, 0, 0, 0]);
    expect(imagekit.files.has(o.storage_key)).toBe(false);
    expect(imagekit.deletes).toContain(o.storage_id);
    expect((await adminCall(`/api/admin/orders/${o.orderNumber}`)).status).toBe(404);
  });

  it('requires the order number as confirmation', async () => {
    const o = await newOrderWithFile();
    expect((await adminJson(`/api/admin/orders/${o.orderNumber}`, 'DELETE', {})).status).toBe(422);
    expect((await adminJson(`/api/admin/orders/${o.orderNumber}`, 'DELETE', { confirm: pdfOrder })).status).toBe(422);
    expect(await rowCounts(o.id)).toEqual([1, 1, 1, 2]);
  });

  it('keeps the order when the design file cannot be deleted from ImageKit', async () => {
    const o = await newOrderWithFile();
    imagekit.failNextDelete = true;
    const res = await adminJson(`/api/admin/orders/${o.orderNumber}`, 'DELETE', { confirm: o.orderNumber });
    expect(res.status).toBe(502);
    expect(await rowCounts(o.id)).toEqual([1, 1, 1, 2]);
    expect(imagekit.files.has(o.storage_key)).toBe(true);
  });

  it('is refused without admin auth or from another site', async () => {
    const o = await newOrderWithFile();
    const body = JSON.stringify({ confirm: o.orderNumber });
    expect((await call(`/api/admin/orders/${o.orderNumber}`, { method: 'DELETE', body, headers: { 'Content-Type': 'application/json', Origin: ORIGIN } })).status).toBe(401);
    const evil = await call(`/api/admin/orders/${o.orderNumber}`, { method: 'DELETE', body, headers: { 'Cf-Access-Jwt-Assertion': await accessToken(), 'Content-Type': 'application/json', Origin: 'https://evil.example' } });
    expect(evil.status).toBe(403);
    expect(await rowCounts(o.id)).toEqual([1, 1, 1, 2]);
  });

  it('returns 404 for an unknown order', async () => {
    const n = 'MHS-000000-AAAAAA';
    expect((await adminJson(`/api/admin/orders/${n}`, 'DELETE', { confirm: n })).status).toBe(404);
  });
});

describe('scheduled housekeeping', () => {
  it('prunes expired rate-limit counters', async () => {
    const { default: worker } = await import('../src/index.js');
    await env.DB.prepare("INSERT INTO rate_limits (key, window_start, count) VALUES ('orderCreate:old', 1, 3)").run();
    const waits = [];
    await worker.scheduled({}, env, { waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
    expect(await env.DB.prepare("SELECT * FROM rate_limits WHERE key = 'orderCreate:old'").first()).toBeNull();
  });
});
