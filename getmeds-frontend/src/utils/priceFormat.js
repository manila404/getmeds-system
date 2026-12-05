/**
 * Dec 4, 2026: a price can have up to 6 decimals (158.33333 — see OrderForm.jsx), so a
 * unit price is shown as entered: at least 2 decimals, up to 6 (120 -> 120.00,
 * 158.33333 -> 158.33333). Amounts and totals are money and always show exactly 2.
 */
export const priceText = (n) =>
  `₱${(Number(n) || 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 6 })}`;

export const moneyText = (n) =>
  `₱${(Number(n) || 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
