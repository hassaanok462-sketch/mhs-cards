// Private design-file storage on ImageKit.
//
// Files are uploaded server-side with the private API key (Worker secret
// IMAGEKIT_PRIVATE_KEY) as *private* files, which ImageKit refuses to serve
// without a signed URL. Only the Worker can sign URLs; admins download files
// through the authenticated admin API, never directly from ImageKit.

import { HttpError } from './http.js';

const UPLOAD_URL = 'https://upload.imagekit.io/api/v1/files/upload';
const API_URL = 'https://api.imagekit.io/v1/files';
const SIGNED_URL_TTL_SECONDS = 120;

export function storageConfig(env) {
  const privateKey = String(env.IMAGEKIT_PRIVATE_KEY || '').trim();
  const endpoint = String(env.IMAGEKIT_URL_ENDPOINT || '').trim().replace(/\/+$/, '');
  if (!privateKey.startsWith('private_') || !/^https:\/\/ik\.imagekit\.io\/[A-Za-z0-9_-]+$/.test(endpoint)) return null;
  return { privateKey, endpoint, auth: `Basic ${btoa(`${privateKey}:`)}` };
}

function requireConfig(env) {
  const cfg = storageConfig(env);
  if (!cfg) {
    throw new HttpError(503, 'uploads_unavailable', 'Design uploads are temporarily unavailable. Please submit without a file and send your design on WhatsApp.');
  }
  return cfg;
}

/**
 * Upload a validated design file as a private ImageKit file.
 * @returns {Promise<{ provider: 'imagekit', fileId: string, filePath: string }>}
 */
export async function putDesign(env, { orderNumber, bytes, contentType, ext }) {
  const cfg = requireConfig(env);
  const form = new FormData();
  // A random name: customer-supplied names never reach the storage provider.
  form.set('file', new Blob([bytes], { type: contentType }), `${crypto.randomUUID()}.${ext}`);
  form.set('fileName', `${crypto.randomUUID()}.${ext}`);
  form.set('folder', `/mhs-cards/orders/${orderNumber}`);
  form.set('isPrivateFile', 'true');
  form.set('useUniqueFileName', 'true');

  let res;
  try {
    res = await fetch(UPLOAD_URL, { method: 'POST', headers: { Authorization: cfg.auth }, body: form });
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', event: 'imagekit_upload_network', message: String(err?.message || err) }));
    throw new HttpError(502, 'upload_failed', "We couldn't save your design file. Please try again, or submit without it and send it on WhatsApp.");
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.fileId || !body.filePath) {
    console.error(JSON.stringify({ level: 'error', event: 'imagekit_upload_failed', status: res.status, message: body.message }));
    throw new HttpError(502, 'upload_failed', "We couldn't save your design file. Please try again, or submit without it and send it on WhatsApp.");
  }
  return { provider: 'imagekit', fileId: body.fileId, filePath: body.filePath };
}

/**
 * Delete a private file. Never throws; returns whether the file is gone
 * (404 counts as gone). Order-save cleanup ignores the result: an orphaned
 * private file is harmless and visible in ImageKit.
 */
export async function deleteDesign(env, fileId) {
  const cfg = storageConfig(env);
  if (!cfg || !fileId) return false;
  try {
    const res = await fetch(`${API_URL}/${encodeURIComponent(fileId)}`, { method: 'DELETE', headers: { Authorization: cfg.auth } });
    if (res.ok || res.status === 404) return true;
    console.error(JSON.stringify({ level: 'error', event: 'imagekit_delete_failed', status: res.status }));
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', event: 'imagekit_delete_network', message: String(err?.message || err) }));
  }
  return false;
}

async function hmacSha1Hex(key, message) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Short-lived signed URL for the *original* bytes of a private file
 * (tr:orig-true disables ImageKit's automatic optimisation/format conversion).
 */
export async function signedOriginalUrl(cfg, filePath, now = Date.now()) {
  const expire = Math.floor(now / 1000) + SIGNED_URL_TTL_SECONDS;
  const path = `tr:orig-true/${String(filePath).replace(/^\/+/, '')}`;
  const sig = await hmacSha1Hex(cfg.privateKey, `${path}${expire}`);
  return `${cfg.endpoint}/${path}?ik-t=${expire}&ik-s=${sig}`;
}

/** Fetch a private design file's bytes for an authenticated admin. */
export async function getDesign(env, filePath) {
  const cfg = requireConfig(env);
  const res = await fetch(await signedOriginalUrl(cfg, filePath));
  if (res.status === 404) return null;
  if (!res.ok || !res.body) {
    console.error(JSON.stringify({ level: 'error', event: 'imagekit_fetch_failed', status: res.status }));
    throw new HttpError(502, 'storage_error', 'The design file could not be loaded from storage. Please try again.');
  }
  return { body: res.body, size: res.headers.get('content-length') };
}
