// Upload validation. The file type is decided by inspecting the bytes
// (magic numbers), never by the browser-supplied MIME type or file name.

export const MAX_UPLOAD_BYTES = 8 * 1024 * 1024; // 8 MB
/** Largest request body accepted for an order (upload + form fields). */
export const MAX_REQUEST_BYTES = MAX_UPLOAD_BYTES + 256 * 1024;

export const ALLOWED_TYPES = Object.freeze({
  png: { contentType: 'image/png', ext: 'png', inlineSafe: true },
  jpeg: { contentType: 'image/jpeg', ext: 'jpg', inlineSafe: true },
  webp: { contentType: 'image/webp', ext: 'webp', inlineSafe: true },
  pdf: { contentType: 'application/pdf', ext: 'pdf', inlineSafe: false },
});
// SVG is deliberately NOT accepted: it is XML that can carry scripts.

function startsWith(bytes, signature, offset = 0) {
  if (bytes.length < offset + signature.length) return false;
  return signature.every((b, i) => bytes[offset + i] === b);
}

/**
 * Detect the file type from its first bytes.
 * @param {Uint8Array} bytes
 * @returns {null | typeof ALLOWED_TYPES[keyof typeof ALLOWED_TYPES]}
 */
export function sniffFileType(bytes) {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return ALLOWED_TYPES.png;
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return ALLOWED_TYPES.jpeg;
  // WebP: "RIFF" <4-byte size> "WEBP"
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return ALLOWED_TYPES.webp;
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) return ALLOWED_TYPES.pdf; // %PDF-
  return null;
}

/** Make a client file name safe to store and to put in a Content-Disposition header. */
export function safeFileName(name, ext) {
  const base = String(name || 'design')
    .normalize('NFKD')
    .replace(/\.[A-Za-z0-9]{1,5}$/, '')
    .replace(/[^A-Za-z0-9 _-]+/g, '')
    .replace(/\s+/g, '-')
    .slice(0, 60)
    .replace(/^[-_]+|[-_]+$/g, '');
  return `${base || 'design'}.${ext}`;
}

/**
 * Validate an uploaded File from FormData.
 * @param {unknown} file
 * @returns {Promise<null | { bytes: Uint8Array, type: object, originalName: string, size: number }>}
 *   null when no file was provided.
 * @throws {{ field: string, message: string }} on invalid input
 */
export async function readUpload(file) {
  if (file == null || file === '') return null;
  if (typeof file === 'string' || typeof file.arrayBuffer !== 'function') {
    throw { field: 'design_file', message: 'The design upload was not a valid file.' };
  }
  if (file.size === 0) return null; // an empty file input submits a zero-byte part
  if (file.size > MAX_UPLOAD_BYTES) {
    throw { field: 'design_file', message: 'The design file is larger than 8 MB.' };
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const type = sniffFileType(bytes);
  if (!type) {
    throw { field: 'design_file', message: 'Unsupported file type. Please upload a PNG, JPG, WebP or PDF.' };
  }
  return { bytes, type, originalName: safeFileName(file.name, type.ext), size: bytes.byteLength };
}
