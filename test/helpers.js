import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { vi } from 'vitest';
import worker from '../src/index.js';
import { _resetJwksCache } from '../src/lib/access.js';

export const ORIGIN = 'https://mhs-cards.example.workers.dev';
export const TEAM = 'mhs-test.cloudflareaccess.com';
export const AUD = 'test-aud-tag';

let ipCounter = 1;
export function freshIp() {
  ipCounter += 1;
  return `203.0.${Math.floor(ipCounter / 250)}.${ipCounter % 250}`;
}

/** Call the Worker's fetch handler directly. */
export async function call(path, init = {}, bindings = env) {
  const headers = new Headers(init.headers || {});
  if (!headers.has('cf-connecting-ip')) headers.set('cf-connecting-ip', freshIp());
  const request = new Request(path.startsWith('http') ? path : ORIGIN + path, { ...init, headers });
  const ctx = createExecutionContext();
  const res = await worker.fetch(request, bindings, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

export const VALID_ORDER = Object.freeze({
  full_name: 'Muhammad Hamza',
  email: 'Hamza@Example.com',
  whatsapp: '0300 1234567',
  city: 'Islamabad',
  delivery_address: 'House 12, Street 5, F-7/2',
  package: '10',
  quantity: '10',
  nfc_url: 'https://example.com/hamza',
  design_details: 'Name: Muhammad Hamza\nTitle: Founder',
});

/** Build a multipart order form. Every call gets a unique address unless overridden. */
export function orderForm(overrides = {}, { file } = {}) {
  const fd = new FormData();
  const fields = { ...VALID_ORDER, delivery_address: `${VALID_ORDER.delivery_address} #${crypto.randomUUID().slice(0, 8)}`, ...overrides };
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) fd.set(k, v);
  if (file) fd.set('design_file', file);
  return fd;
}

export function postOrder(form, { key = crypto.randomUUID(), headers = {} } = {}) {
  return call('/api/orders', { method: 'POST', body: form, headers: { 'Idempotency-Key': key, ...headers } });
}

export const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82]);
export const PDF_BYTES = new TextEncoder().encode('%PDF-1.7\n%âãÏÓ\n1 0 obj\n<<>>\nendobj\n');

// ------------------------------------------------------------ Cloudflare Access test identity provider

let keyPair;
const KID = 'test-key-1';

async function getKeys() {
  if (!keyPair) {
    keyPair = await crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign', 'verify'],
    );
  }
  return keyPair;
}

function b64url(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const encJson = (o) => b64url(new TextEncoder().encode(JSON.stringify(o)));

/** Mint an Access-style JWT signed by the test key. */
export async function accessToken(claims = {}, { kid = KID, signWith } = {}) {
  const { privateKey } = signWith || (await getKeys());
  const now = Math.floor(Date.now() / 1000);
  const header = encJson({ alg: 'RS256', kid, typ: 'JWT' });
  const payload = encJson({ aud: [AUD], iss: `https://${TEAM}`, email: 'owner@mhscards.test', iat: now, nbf: now - 5, exp: now + 3600, sub: 'user-1', ...claims });
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(`${header}.${payload}`));
  return `${header}.${payload}.${b64url(sig)}`;
}

/** Serve the test public key at the team's /cdn-cgi/access/certs endpoint. */
export async function mockAccessCerts() {
  const { publicKey } = await getKeys();
  const jwk = await crypto.subtle.exportKey('jwk', publicKey);
  _resetJwksCache();
  const realFetch = globalThis.fetch;
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url === `https://${TEAM}/cdn-cgi/access/certs`) {
      return Response.json({ keys: [{ ...jwk, kid: KID, alg: 'RS256', use: 'sig' }] });
    }
    return realFetch(input, init);
  });
}

export async function adminCall(path, init = {}, claims) {
  const token = await accessToken(claims);
  const headers = { 'Cf-Access-Jwt-Assertion': token, ...(init.headers || {}) };
  return call(path, { ...init, headers });
}

export function adminJson(path, method, body, claims) {
  return adminCall(path, { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', Origin: ORIGIN } }, claims);
}

export { env };
