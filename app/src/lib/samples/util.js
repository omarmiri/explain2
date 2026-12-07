import { humanDates } from '../dates';

export { humanDates };

/** An ISO date `offset` days from today, so a sample always looks current. */
export const day = (offset) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
};

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const monthOf = (iso) => (iso ? `${MONTH_NAMES[+iso.slice(5, 7) - 1]} ${iso.slice(0, 4)}` : 'later this year');

export const shift = (iso, days) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
