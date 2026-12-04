/**
 * STS FINTECH PRIVATE LIMITED
 * Canonical Asia/Kolkata (IST) Date & Calendar Utilities
 *
 * Eliminates UTC vs OS-local timezone drift across ledger serialization,
 * rolling lookback windows, month boundaries, and year rollovers.
 */

const IST_TIMEZONE = 'Asia/Kolkata';

const istDateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: IST_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const istTimeFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: IST_TIMEZONE,
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

/**
 * Returns today's calendar date in Asia/Kolkata as 'YYYY-MM-DD'.
 *
 * @param {Date|number|string} [now=new Date()]
 * @returns {string}
 */
function getIstTodayString(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(d.getTime())) {
    return istDateFormatter.format(new Date());
  }
  return istDateFormatter.format(d);
}

/**
 * Returns current wall-clock time in Asia/Kolkata as 'HH:mm'.
 *
 * @param {Date|number|string} [now=new Date()]
 * @returns {string}
 */
function getIstCurrentTimeString(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now);
  const formatted = istTimeFormatter.format(Number.isNaN(d.getTime()) ? new Date() : d);
  // Intl hour12:false can emit '24:00' at exact midnight in some ICU builds
  return formatted.startsWith('24:') ? `00:${formatted.slice(3)}` : formatted;
}

/**
 * Parses a strict YYYY-MM-DD calendar date string into numeric parts after
 * verifying calendar validity (e.g. rejects 2026-02-30, accepts 2024-02-29).
 *
 * @param {string} dateStr
 * @returns {{ year: number, month: number, day: number, dateStr: string } | null}
 */
function parseCalendarDateParts(dateStr) {
  if (!dateStr || typeof dateStr !== 'string') return null;
  const match = dateStr.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;

  const year = parseInt(match[1], 10);
  const month = parseInt(match[2], 10);
  const day = parseInt(match[3], 10);

  if (month < 1 || month > 12) return null;
  const maxDays = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day < 1 || day > maxDays) return null;

  return {
    year,
    month,
    day,
    dateStr: `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
  };
}

/**
 * Returns { year, month (1-12), day (1-31), dateStr } in Asia/Kolkata.
 *
 * @param {Date|number|string} [now=new Date()]
 * @returns {{ year: number, month: number, day: number, dateStr: string }}
 */
function getIstCalendarParts(now = new Date()) {
  const dateStr = getIstTodayString(now);
  return parseCalendarDateParts(dateStr);
}

/**
 * Safely formats a PostgreSQL DATE value (string 'YYYY-MM-DD' or node-postgres
 * local midnight Date object) or ISO string into 'YYYY-MM-DD' WITHOUT UTC shifting.
 *
 * Note: node-postgres parses PostgreSQL DATE (OID 1082) into a local-midnight Date
 * (e.g. 2026-12-04T00:00:00+05:30). Calling .toISOString() on that Date would
 * shift it back to 2026-12-03 in UTC. Reading local calendar getters preserves
 * the exact SQL DATE value.
 *
 * @param {string|Date|null|undefined} value
 * @returns {string|null}
 */
function formatCalendarDate(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const prefixMatch = trimmed.match(/^(\d{4}-\d{2}-\d{2})/);
    if (prefixMatch) {
      const valid = parseCalendarDateParts(prefixMatch[1]);
      return valid ? valid.dateStr : prefixMatch[1];
    }
    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) return null;
    return getIstTodayString(parsed);
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    const year = value.getFullYear();
    const month = String(value.getMonth() + 1).padStart(2, '0');
    const day = String(value.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
  return null;
}

/**
 * Adds or subtracts whole calendar days to a YYYY-MM-DD string using UTC-noon math.
 *
 * @param {string} dateStr
 * @param {number} days
 * @returns {string}
 */
function addCalendarDays(dateStr, days) {
  const parts = parseCalendarDateParts(dateStr);
  if (!parts) return dateStr;
  const dt = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days, 12, 0, 0));
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Returns the number of calendar days in a given (year, month 1-12).
 *
 * @param {number} year
 * @param {number} month 1..12
 * @returns {number}
 */
function getDaysInCalendarMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Returns inclusive calendar day count between two YYYY-MM-DD strings.
 *
 * @param {string} startDateStr
 * @param {string} endDateStr
 * @returns {number}
 */
function getCalendarDaysInclusive(startDateStr, endDateStr) {
  const s = parseCalendarDateParts(startDateStr);
  const e = parseCalendarDateParts(endDateStr);
  if (!s || !e) return 1;
  const t1 = Date.UTC(s.year, s.month - 1, s.day, 12, 0, 0);
  const t2 = Date.UTC(e.year, e.month - 1, e.day, 12, 0, 0);
  return Math.round(Math.abs(t2 - t1) / (1000 * 60 * 60 * 24)) + 1;
}

/**
 * Returns calendar bounds for the month of (year, month 1-12) and its immediately
 * preceding calendar month (handling Jan -> Dec previous-year rollover and leap Feb).
 *
 * @param {number} year
 * @param {number} month 1..12
 * @returns {{ monthStart: string, monthEnd: string, prevMonthStart: string, prevMonthEnd: string, totalDaysInMonth: number }}
 */
function getMonthAndPreviousMonthBounds(year, month) {
  const totalDaysInMonth = getDaysInCalendarMonth(year, month);
  const monthStart = `${year}-${String(month).padStart(2, '0')}-01`;
  const monthEnd = `${year}-${String(month).padStart(2, '0')}-${String(totalDaysInMonth).padStart(2, '0')}`;

  const prevYear = month === 1 ? year - 1 : year;
  const prevMonth = month === 1 ? 12 : month - 1;
  const prevDays = getDaysInCalendarMonth(prevYear, prevMonth);
  const prevMonthStart = `${prevYear}-${String(prevMonth).padStart(2, '0')}-01`;
  const prevMonthEnd = `${prevYear}-${String(prevMonth).padStart(2, '0')}-${String(prevDays).padStart(2, '0')}`;

  return {
    monthStart,
    monthEnd,
    prevMonthStart,
    prevMonthEnd,
    totalDaysInMonth,
  };
}

module.exports = {
  IST_TIMEZONE,
  getIstTodayString,
  getIstCurrentTimeString,
  getIstCalendarParts,
  parseCalendarDateParts,
  formatCalendarDate,
  addCalendarDays,
  getDaysInCalendarMonth,
  getCalendarDaysInclusive,
  getMonthAndPreviousMonthBounds,
};
