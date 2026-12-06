import { describe, expect, it } from 'vitest';
import { formatPkr, MAX_QUANTITY, PACKS, quote } from '../src/lib/pricing.js';
import { cleanText, isUuid, normalizeWhatsapp, validateOrderFields } from '../src/lib/validation.js';
import { safeFileName, sniffFileType } from '../src/lib/files.js';
import { generateOrderNumber, ORDER_NUMBER_RE } from '../src/lib/orders.js';
import { normalizeTeamDomain } from '../src/lib/access.js';
import { PDF_BYTES, PNG_BYTES, VALID_ORDER } from './helpers.js';

describe('pricing (confirmed business rules)', () => {
  it.each([
    [1, 300, '1 Card'],
    [5, 1500, 'Pack of 5'],
    [10, 2500, 'Pack of 10'],
    [20, 5500, 'Pack of 20'],
    [50, 14000, 'Pack of 50'],
  ])('%i cards cost Rs. %i', (qty, total, label) => {
    expect(quote(qty)).toEqual({ package: String(qty), packageLabel: label, quantity: qty, totalPkr: total });
  });

  it.each([[2, 600], [7, 2100], [11, 3300], [49, 14700], [51, 15300], [1000, 300000]])(
    'custom quantity %i costs Rs. 300 per card (%i)',
    (qty, total) => {
      expect(quote(qty)).toMatchObject({ package: 'custom', totalPkr: total });
    },
  );

  it('rejects quantities outside 1..MAX_QUANTITY and non-integers', () => {
    for (const bad of [0, -1, MAX_QUANTITY + 1, 1.5, NaN, '10']) expect(() => quote(bad)).toThrow(RangeError);
  });

  it('has exactly the five confirmed packs', () => {
    expect(Object.keys(PACKS)).toEqual(['1', '5', '10', '20', '50']);
  });

  it('formats rupees like the website', () => {
    expect(formatPkr(300)).toBe('Rs. 300');
    expect(formatPkr(14000)).toBe('Rs. 14,000');
    expect(formatPkr(300000)).toBe('Rs. 300,000');
  });
});

describe('validation', () => {
  const get = (o) => (k) => o[k];

  it('normalises Pakistani WhatsApp numbers in every common format', () => {
    for (const n of ['03149945969', '0314 9945969', '+92 314 9945969', '923149945969', '0092-314-9945969', '(0314) 994-5969']) {
      expect(normalizeWhatsapp(n)).toBe('+923149945969');
    }
  });

  it('accepts international numbers with a leading + and rejects junk', () => {
    expect(normalizeWhatsapp('+44 7911 123456')).toBe('+447911123456');
    for (const bad of ['12345', 'abc', '0300123', '+0123456789', '', '0414 9945969']) expect(normalizeWhatsapp(bad)).toBeNull();
  });

  it('accepts a valid order and computes the price server-side', () => {
    const r = validateOrderFields(get(VALID_ORDER));
    expect(r.ok).toBe(true);
    expect(r.value).toMatchObject({ email: 'hamza@example.com', whatsapp: '+923001234567', quantity: 10, totalPkr: 2500, package: '10' });
  });

  it('ignores any client-supplied total', () => {
    const r = validateOrderFields(get({ ...VALID_ORDER, estimated_total: 'Rs. 1', total_pkr: '1' }));
    expect(r.value.totalPkr).toBe(2500);
  });

  it('reports every invalid field', () => {
    const r = validateOrderFields(get({ full_name: 'A', email: 'nope', whatsapp: '12', city: '', delivery_address: 'short', quantity: '1.5', package: 'gold' }));
    expect(r.ok).toBe(false);
    expect(Object.keys(r.errors).sort()).toEqual(['city', 'delivery_address', 'email', 'full_name', 'package', 'quantity', 'whatsapp']);
  });

  it.each(['0', '-3', '1e3', '10.0', ' ', 'ten', '1001'])('rejects quantity %j', (q) => {
    expect(validateOrderFields(get({ ...VALID_ORDER, package: 'custom', quantity: q })).errors.quantity).toBeTruthy();
  });

  it('rejects a pack/quantity mismatch (tampering)', () => {
    expect(validateOrderFields(get({ ...VALID_ORDER, package: '50', quantity: '1' })).errors.package).toMatch(/does not match/);
  });

  it('prices "custom" with a pack-sized quantity at the pack price, like the form', () => {
    expect(validateOrderFields(get({ ...VALID_ORDER, package: 'custom', quantity: '20' })).value).toMatchObject({ package: '20', totalPkr: 5500 });
  });

  it('enforces maximum lengths', () => {
    const r = validateOrderFields(get({ ...VALID_ORDER, design_details: 'x'.repeat(2001), nfc_url: 'y'.repeat(501) }));
    expect(r.errors).toHaveProperty('design_details');
    expect(r.errors).toHaveProperty('nfc_url');
  });

  it('strips control characters and collapses whitespace', () => {
    expect(cleanText('  Ali\u0000\u0007  Khan \n ')).toBe('Ali Khan');
    expect(cleanText('line1\r\nline2', { multiline: true })).toBe('line1\nline2');
    expect(cleanText(42)).toBe('');
  });

  it('validates idempotency keys as UUIDs', () => {
    expect(isUuid(crypto.randomUUID())).toBe(true);
    expect(isUuid('not-a-uuid')).toBe(false);
    expect(isUuid("1' OR '1'='1")).toBe(false);
  });
});

describe('file sniffing', () => {
  const enc = (s) => new TextEncoder().encode(s);
  it('detects allowed types from magic bytes', () => {
    expect(sniffFileType(PNG_BYTES).contentType).toBe('image/png');
    expect(sniffFileType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10])).contentType).toBe('image/jpeg');
    expect(sniffFileType(PDF_BYTES).contentType).toBe('application/pdf');
    expect(sniffFileType(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x1a, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38])).contentType).toBe('image/webp');
  });
  it('rejects disguised or unsupported files', () => {
    expect(sniffFileType(enc('<html><script>alert(1)</script></html>'))).toBeNull();
    expect(sniffFileType(enc('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBeNull(); // SVG is not accepted
    expect(sniffFileType(enc('<?xml version="1.0"?><svg viewBox="0 0 1 1"/>'))).toBeNull();
    expect(sniffFileType(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]))).toBeNull(); // RIFF WAV, not WebP
    expect(sniffFileType(enc('MZ\u0090\u0000 executable'))).toBeNull();
    expect(sniffFileType(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]))).toBeNull(); // GIF
    expect(sniffFileType(new Uint8Array([0x50, 0x4b, 0x03, 0x04]))).toBeNull(); // ZIP
    expect(sniffFileType(new Uint8Array(0))).toBeNull();
  });
  it('sanitises file names', () => {
    expect(safeFileName('../../etc/passwd', 'png')).toBe('etcpasswd.png');
    expect(safeFileName('My Logo (final).PNG', 'png')).toBe('My-Logo-final.png');
    expect(safeFileName('"><img src=x>.png', 'png')).toBe('img-srcx.png');
    expect(safeFileName('', 'pdf')).toBe('design.pdf');
  });
});

describe('order numbers', () => {
  it('have the MHS-YYMMDD-XXXXXX format and are unique', () => {
    const n = generateOrderNumber(new Date(Date.UTC(2026, 11, 6)));
    expect(n).toMatch(/^MHS-261206-/);
    expect(n).toMatch(ORDER_NUMBER_RE);
    const many = new Set(Array.from({ length: 2000 }, () => generateOrderNumber()));
    expect(many.size).toBe(2000);
  });
});

describe('access configuration', () => {
  it('normalises the team domain', () => {
    expect(normalizeTeamDomain('https://MyTeam.cloudflareaccess.com/')).toBe('myteam.cloudflareaccess.com');
    expect(normalizeTeamDomain('evil.com/../x')).toBe('evil.com');
    expect(normalizeTeamDomain('not a domain')).toBe('');
  });
});
