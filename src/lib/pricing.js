// Confirmed MHS Cards pricing. This module is the single source of truth for
// totals: the browser's displayed total is only an estimate and is never trusted.

/** Fixed packs: quantity → total price in PKR. */
export const PACKS = Object.freeze({
  1: Object.freeze({ label: '1 Card', total: 300 }),
  5: Object.freeze({ label: 'Pack of 5', total: 1500 }),
  10: Object.freeze({ label: 'Pack of 10', total: 2500 }),
  20: Object.freeze({ label: 'Pack of 20', total: 5500 }),
  50: Object.freeze({ label: 'Pack of 50', total: 14000 }),
});

/** Custom quantities are charged per card. */
export const CUSTOM_UNIT_PRICE = 300;

/** Upper bound for a single web order (abuse protection; larger orders via WhatsApp). */
export const MAX_QUANTITY = 1000;

export const PAYMENT_METHOD = 'cod';
export const PAYMENT_METHOD_LABEL = 'Cash on Delivery';

export const PACKAGE_VALUES = Object.freeze(['1', '5', '10', '20', '50', 'custom']);

/**
 * Price a quantity. A quantity equal to a pack size gets that pack's price
 * (the same behaviour as the order form); any other quantity is custom.
 * @param {number} quantity integer, 1..MAX_QUANTITY
 */
export function quote(quantity) {
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
    throw new RangeError(`quantity must be an integer between 1 and ${MAX_QUANTITY}`);
  }
  const pack = PACKS[quantity];
  if (pack) {
    return { package: String(quantity), packageLabel: pack.label, quantity, totalPkr: pack.total };
  }
  return {
    package: 'custom',
    packageLabel: `Custom Quantity (${quantity} cards)`,
    quantity,
    totalPkr: quantity * CUSTOM_UNIT_PRICE,
  };
}

/** Format an integer amount as "Rs. 14,000" (standard thousands grouping, as on the website). */
export function formatPkr(amount) {
  const digits = String(Math.trunc(amount)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `Rs. ${digits}`;
}

/** Public, read-only pricing table for clients. */
export function pricingTable() {
  return {
    currency: 'PKR',
    packs: Object.entries(PACKS).map(([qty, p]) => ({
      quantity: Number(qty),
      label: p.label,
      total: p.total,
    })),
    customUnitPrice: CUSTOM_UNIT_PRICE,
    maxQuantity: MAX_QUANTITY,
    paymentMethod: PAYMENT_METHOD_LABEL,
  };
}
