/**
 * Dates the way people say them. Shared by the backend (model input/output),
 * the issue panel and the ledger page.
 */

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** Rewrites ISO dates (2026-12-21, optionally with a time) as "21 December 2026". */
export function humanDates(text) {
  if (typeof text !== 'string') return text;
  return text.replace(/\b(\d{4})-(\d{2})-(\d{2})(?:T[\d:.]+Z?)?\b/g, (m, y, mo, d) => {
    const month = MONTHS[Number(mo) - 1];
    return month ? `${Number(d)} ${month} ${y}` : m;
  });
}
