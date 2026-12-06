// Server-side validation of order submissions. Everything coming from the
// browser is untrusted: values are normalised, length-limited and checked here.

import { MAX_QUANTITY, PACKAGE_VALUES, PACKS, quote } from './pricing.js';

export const LIMITS = Object.freeze({
  name: [2, 100],
  email: [6, 254],
  city: [2, 80],
  address: [8, 300],
  nfcUrl: [0, 500],
  designDetails: [0, 2000],
});

// Control characters (except tab/newline) are stripped from all text input.
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]{2,}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function cleanText(value, { multiline = false } = {}) {
  if (typeof value !== 'string') return '';
  let s = value.normalize('NFC').replace(CONTROL_CHARS, '');
  s = multiline ? s.replace(/\r\n?/g, '\n') : s.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ');
  return s.trim();
}

/**
 * Normalise a WhatsApp number. Pakistani mobile numbers in any common format
 * (0314…, 92314…, +92 314…, 0092…) become +923XXXXXXXXX. Other international
 * numbers must be written with a leading "+" and 8–15 digits.
 * @returns {string|null}
 */
export function normalizeWhatsapp(raw) {
  if (typeof raw !== 'string') return null;
  const compact = raw.trim().replace(/[\s\-().]/g, '');
  const pk = compact.match(/^(?:\+92|0092|92|0)?(3\d{9})$/);
  if (pk) return `+92${pk[1]}`;
  const intl = compact.match(/^(?:\+|00)([1-9]\d{7,14})$/);
  if (intl) return `+${intl[1]}`;
  return null;
}

export function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

function checkLength(errors, field, value, [min, max], label) {
  if (value.length < min) {
    errors[field] = min <= 1 ? `${label} is required.` : `${label} must be at least ${min} characters.`;
  } else if (value.length > max) {
    errors[field] = `${label} must be at most ${max} characters.`;
  }
}

/**
 * Validate the text fields of an order form.
 * @param {(name: string) => unknown} get FormData-like getter
 * @returns {{ ok: true, value: object } | { ok: false, errors: Record<string,string> }}
 */
export function validateOrderFields(get) {
  const errors = {};
  const str = (name) => {
    const v = get(name);
    return typeof v === 'string' ? v : '';
  };

  const customerName = cleanText(str('full_name'));
  checkLength(errors, 'full_name', customerName, LIMITS.name, 'Full name');

  const email = cleanText(str('email')).toLowerCase();
  if (!email) errors.email = 'Email is required.';
  else if (email.length > LIMITS.email[1] || !EMAIL_RE.test(email)) errors.email = 'Please enter a valid email address.';

  const whatsappRaw = cleanText(str('whatsapp'));
  const whatsapp = normalizeWhatsapp(whatsappRaw);
  if (!whatsappRaw) errors.whatsapp = 'WhatsApp number is required.';
  else if (!whatsapp) errors.whatsapp = 'Please enter a valid WhatsApp number, e.g. +92 300 1234567.';

  const city = cleanText(str('city'));
  checkLength(errors, 'city', city, LIMITS.city, 'City');

  const deliveryAddress = cleanText(str('delivery_address'));
  checkLength(errors, 'delivery_address', deliveryAddress, LIMITS.address, 'Delivery address');

  const nfcUrl = cleanText(str('nfc_url'));
  checkLength(errors, 'nfc_url', nfcUrl, LIMITS.nfcUrl, 'Website / profile URL');

  const designDetails = cleanText(str('design_details'), { multiline: true });
  checkLength(errors, 'design_details', designDetails, LIMITS.designDetails, 'Card & design details');

  // Quantity: digits only, no decimals, exponents or signs.
  const qtyRaw = cleanText(str('quantity'));
  let quantity = NaN;
  if (!/^\d{1,6}$/.test(qtyRaw)) {
    errors.quantity = 'Quantity must be a whole number.';
  } else {
    quantity = Number(qtyRaw);
    if (quantity < 1) errors.quantity = 'Quantity must be at least 1.';
    else if (quantity > MAX_QUANTITY) {
      errors.quantity = `For more than ${MAX_QUANTITY} cards please contact us on WhatsApp.`;
    }
  }

  // Package must be a known option and consistent with the quantity.
  const pkg = cleanText(str('package')) || 'custom';
  if (!PACKAGE_VALUES.includes(pkg)) {
    errors.package = 'Please choose a valid package.';
  } else if (!errors.quantity && pkg !== 'custom' && PACKS[pkg] && Number(pkg) !== quantity) {
    errors.package = 'The selected package does not match the quantity.';
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors };

  return {
    ok: true,
    value: {
      customerName,
      email,
      whatsapp,
      city,
      deliveryAddress,
      nfcUrl: nfcUrl || null,
      designDetails: designDetails || null,
      ...quote(quantity),
    },
  };
}
