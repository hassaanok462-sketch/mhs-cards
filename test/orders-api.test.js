import { describe, expect, it } from 'vitest';
import { call, env, orderForm, PDF_BYTES, PNG_BYTES, postOrder } from './helpers.js';

const file = (bytes, name, type) => new File([bytes], name, { type });

describe('POST /api/orders', () => {
  it('creates an order, prices it on the server and stores it in D1', async () => {
    const res = await postOrder(orderForm({ quantity: '20', package: '20', estimated_total: 'Rs. 1' }));
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, created: true, duplicate: false });
    expect(body.order).toMatchObject({ packageLabel: 'Pack of 20', quantity: 20, totalPkr: 5500, totalFormatted: 'Rs. 5,500', paymentMethod: 'Cash on Delivery', status: 'new' });
    expect(body.order.orderNumber).toMatch(/^MHS-\d{6}-[0-9A-Z]{6}$/);
    expect(body.order.whatsappUrl).toMatch(/^https:\/\/wa\.me\/923149945969\?text=/);

    const row = await env.DB.prepare('SELECT * FROM orders WHERE order_number = ?').bind(body.order.orderNumber).first();
    expect(row).toMatchObject({ total_pkr: 5500, quantity: 20, payment_method: 'cod', payment_status: 'pending', status: 'new', whatsapp: '+923001234567', email: 'hamza@example.com' });
    expect(row.ip_hash).toMatch(/^[0-9a-f]{64}$/);
    const ev = await env.DB.prepare('SELECT event_type FROM order_events WHERE order_id = ?').bind(row.id).all();
    expect(ev.results.map((e) => e.event_type)).toEqual(['created']);
  });

  it('prices custom quantities at Rs. 300 per card', async () => {
    const body = await (await postOrder(orderForm({ package: 'custom', quantity: '13' }))).json();
    expect(body.order).toMatchObject({ packageLabel: 'Custom Quantity (13 cards)', totalPkr: 3900 });
  });

  it('returns field errors for invalid input and stores nothing', async () => {
    const before = await env.DB.prepare('SELECT COUNT(*) AS n FROM orders').first();
    const res = await postOrder(orderForm({ email: 'bad', whatsapp: '123', quantity: '0' }));
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.error).toBe('validation_failed');
    expect(Object.keys(body.fields).sort()).toEqual(['email', 'quantity', 'whatsapp']);
    const after = await env.DB.prepare('SELECT COUNT(*) AS n FROM orders').first();
    expect(after.n).toBe(before.n);
  });

  it('rejects tampered package/quantity combinations', async () => {
    const res = await postOrder(orderForm({ package: '50', quantity: '1' }));
    expect(res.status).toBe(422);
    expect((await res.json()).fields.package).toBeTruthy();
  });

  describe('duplicate protection', () => {
    it('returns the original order when the same idempotency key is replayed', async () => {
      const key = crypto.randomUUID();
      const first = await (await postOrder(orderForm(), { key })).json();
      const res = await postOrder(orderForm(), { key });
      expect(res.status).toBe(200);
      const second = await res.json();
      expect(second).toMatchObject({ created: false, duplicate: true, duplicateOf: 'idempotency_key' });
      expect(second.order.orderNumber).toBe(first.order.orderNumber);
    });

    it('collapses concurrent double-submits with the same key into one order', async () => {
      const key = crypto.randomUUID();
      const form = orderForm({ delivery_address: `Concurrent House ${key.slice(0, 6)}` });
      const results = await Promise.all([postOrder(form, { key }), postOrder(form, { key }), postOrder(form, { key })]);
      const bodies = await Promise.all(results.map((r) => r.json()));
      expect(new Set(bodies.map((b) => b.order.orderNumber)).size).toBe(1);
      const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM orders WHERE idempotency_key = ?').bind(key).first();
      expect(n.n).toBe(1);
    });

    it('treats an identical submission with a new key within 10 minutes as a duplicate', async () => {
      const fields = { delivery_address: 'House 99, Duplicate Street, G-9' };
      const first = await (await postOrder(orderForm(fields))).json();
      const second = await (await postOrder(orderForm(fields))).json();
      expect(second).toMatchObject({ created: false, duplicateOf: 'recent_submission' });
      expect(second.order.orderNumber).toBe(first.order.orderNumber);
    });

    it('requires a valid idempotency key', async () => {
      const res = await call('/api/orders', { method: 'POST', body: orderForm() });
      expect(res.status).toBe(400);
      const res2 = await postOrder(orderForm(), { key: 'abc' });
      expect(res2.status).toBe(400);
    });
  });

  describe('file uploads', () => {
    it('stores a valid PNG privately in R2 and links it to the order', async () => {
      const res = await postOrder(orderForm({}, { file: file(PNG_BYTES, 'My Logo.png', 'image/png') }));
      expect(res.status).toBe(201);
      const { order } = await res.json();
      const f = await env.DB.prepare(
        'SELECT f.* FROM order_files f JOIN orders o ON o.id = f.order_id WHERE o.order_number = ?',
      ).bind(order.orderNumber).first();
      expect(f).toMatchObject({ original_name: 'My-Logo.png', content_type: 'image/png', size_bytes: PNG_BYTES.byteLength });
      expect(f.r2_key).toMatch(new RegExp(`^orders/${order.orderNumber}/[0-9a-f-]{36}\\.png$`));
      const obj = await env.DESIGNS.get(f.r2_key);
      expect(new Uint8Array(await obj.arrayBuffer())).toEqual(PNG_BYTES);
    });

    it('accepts PDFs whatever the browser claims the type is', async () => {
      const res = await postOrder(orderForm({}, { file: file(PDF_BYTES, 'card', 'application/octet-stream') }));
      expect(res.status).toBe(201);
    });

    it('rejects disguised files (HTML renamed to .png) and stores nothing', async () => {
      const before = await env.DESIGNS.list();
      const res = await postOrder(orderForm({}, { file: file('<html><script>alert(1)</script>', 'logo.png', 'image/png') }));
      expect(res.status).toBe(422);
      expect((await res.json()).fields.design_file).toMatch(/Unsupported file type/);
      const after = await env.DESIGNS.list();
      expect(after.objects.length).toBe(before.objects.length);
    });

    it('rejects files over 8 MB', async () => {
      const big = new Uint8Array(8 * 1024 * 1024 + 1);
      big.set(PNG_BYTES);
      const res = await postOrder(orderForm({}, { file: file(big, 'big.png', 'image/png') }));
      expect([413, 422]).toContain(res.status);
    });

    it('treats an empty file input as no upload', async () => {
      const res = await postOrder(orderForm({}, { file: file(new Uint8Array(0), '', 'application/octet-stream') }));
      expect(res.status).toBe(201);
    });
  });

  describe('abuse protection', () => {
    it('rejects submissions that fill the honeypot field', async () => {
      const res = await postOrder(orderForm({ 'bot-field': 'http://spam.example' }));
      expect(res.status).toBe(400);
    });

    it('rate-limits to 5 orders per IP per 10 minutes', async () => {
      const ip = '198.51.100.77';
      const statuses = [];
      for (let i = 0; i < 6; i++) {
        const res = await postOrder(orderForm(), { headers: { 'cf-connecting-ip': ip } });
        statuses.push(res.status);
      }
      expect(statuses.slice(0, 5).every((s) => s === 201)).toBe(true);
      expect(statuses[5]).toBe(429);
    });

    it('rejects non-multipart bodies', async () => {
      const res = await call('/api/orders', { method: 'POST', body: JSON.stringify({ quantity: 1 }), headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() } });
      expect(res.status).toBe(415);
    });

    it('rejects declared oversize bodies before reading them', async () => {
      const res = await call('/api/orders', {
        method: 'POST',
        body: 'x',
        headers: { 'Content-Type': 'multipart/form-data; boundary=x', 'Content-Length': String(50 * 1024 * 1024) },
      });
      expect(res.status).toBe(413);
    });
  });
});

describe('other public endpoints', () => {
  it('GET /api/health reports database status', async () => {
    const res = await call('/api/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, service: 'mhs-cards', database: 'ok' });
  });

  it('GET /api/pricing returns the confirmed price table', async () => {
    const { pricing } = await (await call('/api/pricing')).json();
    expect(pricing.packs.map((p) => [p.quantity, p.total])).toEqual([[1, 300], [5, 1500], [10, 2500], [20, 5500], [50, 14000]]);
    expect(pricing).toMatchObject({ customUnitPrice: 300, paymentMethod: 'Cash on Delivery' });
  });

  it('returns JSON 404/405 for unknown API routes and methods', async () => {
    expect((await call('/api/nope')).status).toBe(404);
    expect((await call('/api/orders')).status).toBe(405);
    expect((await call('/api/health', { method: 'DELETE' })).status).toBe(405);
  });

  it('sets security headers on API responses', async () => {
    const res = await call('/api/health');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
  });

  it('serves the static website through the assets binding', async () => {
    const res = await call('/');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('MHS');
    expect(html).toContain('https://wa.me/923149945969');
  });
});
