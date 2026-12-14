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

const MONTH_NAME_MAP = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

function buildValidatedIsoDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return null;
  }
  if (year < 1900 || year > 2100 || month < 1 || month > 12) return null;
  const maxDays = getDaysInCalendarMonth(year, month);
  if (day < 1 || day > maxDays) return null;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Extracts a 24-hour HH:mm time string from a date-time string or SMS/statement text.
 * Converts ISO timestamps carrying explicit timezone offsets/Z into Asia/Kolkata wall clock time.
 */
function extractNormalizedTime(rawVal) {
  if (rawVal === null || rawVal === undefined) return null;
  const s = String(rawVal).trim();
  if (!s) return null;

  // ISO timestamp with explicit timezone offset or trailing Z
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const dt = new Date(s);
    if (!Number.isNaN(dt.getTime())) {
      return getIstCurrentTimeString(dt);
    }
  }

  // 12-hour clock e.g. "2:35 PM", "02:35:10 pm"
  const m12 = /(?:^|[\s,T])(0?[1-9]|1[0-2]):([0-5]\d)(?::[0-5]\d)?\s*(AM|PM)\b/i.exec(s);
  if (m12) {
    let hour = parseInt(m12[1], 10);
    const minute = m12[2];
    const meridiem = m12[3].toUpperCase();
    if (meridiem === 'PM' && hour < 12) hour += 12;
    if (meridiem === 'AM' && hour === 12) hour = 0;
    return `${String(hour).padStart(2, '0')}:${minute}`;
  }

  // 24-hour clock e.g. "14:35:10" or "09:15"
  const m24 = /(?:^|[\s,T])([01]?\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?(?=$|[\s,;Z+-])/.exec(s);
  if (m24) {
    const hour = parseInt(m24[1], 10);
    return `${String(hour).padStart(2, '0')}:${m24[2]}`;
  }

  return null;
}

/**
 * Parses and normalizes user-supplied, SMS, or bank statement date strings into strict YYYY-MM-DD (IST).
 * Never substitutes today's upload date when a non-empty date fails validation.
 *
 * @param {string|Date} rawDate
 * @param {object} [options]
 * @returns {{ valid: boolean, date: string|null, reason?: string, isDefault?: boolean }}
 */
function normalizeCalendarDateInput(rawDate, options = {}) {
  const refNow = options.now || new Date();
  const todayStr = getIstTodayString(refNow);

  if (rawDate === null || rawDate === undefined || (typeof rawDate === 'string' && rawDate.trim() === '')) {
    return { valid: true, date: todayStr, isDefault: true };
  }

  if (rawDate instanceof Date) {
    if (Number.isNaN(rawDate.getTime())) {
      return { valid: false, date: null, reason: 'Invalid Date object.' };
    }
    return { valid: true, date: getIstTodayString(rawDate) };
  }

  if (typeof rawDate !== 'string') {
    return { valid: false, date: null, reason: 'Date must be a string.' };
  }

  const trimmed = rawDate.trim();
  const lower = trimmed.toLowerCase();

  if (lower === 'today' || lower === 'innikku' || lower === 'aaj') {
    return { valid: true, date: todayStr };
  }
  if (lower === 'yesterday' || lower === 'nethu' || lower === 'kal') {
    return { valid: true, date: addCalendarDays(todayStr, -1) };
  }

  // ISO timestamp with explicit timezone offset / Z -> convert to IST calendar date
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) {
    const dt = new Date(trimmed);
    if (!Number.isNaN(dt.getTime())) {
      return { valid: true, date: getIstTodayString(dt) };
    }
  }

  // Strip optional trailing time portion for wall-clock date strings
  const dateOnly = trimmed
    .replace(/(?:[T\s]+(?:\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:\s*(?:AM|PM))?))$/i, '')
    .trim();

  // YYYY-MM-DD or YYYY/MM/DD
  let m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(dateOnly);
  if (m) {
    const year = parseInt(m[1], 10);
    const month = parseInt(m[2], 10);
    const day = parseInt(m[3], 10);
    const iso = buildValidatedIsoDate(year, month, day);
    if (!iso) {
      return {
        valid: false,
        date: null,
        reason: `Invalid calendar date "${rawDate}".`,
      };
    }
    return { valid: true, date: iso };
  }

  // DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(dateOnly);
  if (m) {
    const iso = buildValidatedIsoDate(parseInt(m[3], 10), parseInt(m[2], 10), parseInt(m[1], 10));
    if (!iso) {
      return { valid: false, date: null, reason: `Invalid calendar date "${rawDate}".` };
    }
    return { valid: true, date: iso };
  }

  // DD/MM/YY, DD-MM-YY, DD.MM.YY
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2})$/.exec(dateOnly);
  if (m) {
    const yy = parseInt(m[3], 10);
    const fullYear = yy >= 70 ? 1900 + yy : 2000 + yy;
    const iso = buildValidatedIsoDate(fullYear, parseInt(m[2], 10), parseInt(m[1], 10));
    if (!iso) {
      return { valid: false, date: null, reason: `Invalid calendar date "${rawDate}".` };
    }
    return { valid: true, date: iso };
  }

  // DD MMM YYYY or DD-MMM-YYYY or DD-MMM-YY
  m = /^(\d{1,2})[\s-]+([A-Za-z]{3,9})[\s,-]+(\d{2,4})$/.exec(dateOnly);
  if (m) {
    const mo = MONTH_NAME_MAP[m[2].toLowerCase()];
    let yr = parseInt(m[3], 10);
    if (yr < 100) yr = yr >= 70 ? 1900 + yr : 2000 + yr;
    if (mo) {
      const iso = buildValidatedIsoDate(yr, mo, parseInt(m[1], 10));
      if (!iso) {
        return { valid: false, date: null, reason: `Invalid calendar date "${rawDate}".` };
      }
      return { valid: true, date: iso };
    }
  }

  // MMM DD, YYYY
  m = /^([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})$/.exec(dateOnly);
  if (m) {
    const mo = MONTH_NAME_MAP[m[1].toLowerCase()];
    if (mo) {
      const iso = buildValidatedIsoDate(parseInt(m[3], 10), mo, parseInt(m[2], 10));
      if (!iso) {
        return { valid: false, date: null, reason: `Invalid calendar date "${rawDate}".` };
      }
      return { valid: true, date: iso };
    }
  }

  // Yearless dates: DD MMM / DD-MMM or DD/MM / DD-MM (infer year from period or current IST year)
  const fallbackYear = Number(options.fallbackYear) || parseInt(todayStr.slice(0, 4), 10);
  const inferYearForMonthDay = (mo, day) => {
    const pStart = options.periodStart;
    const pEnd = options.periodEnd;
    if (pStart && pEnd) {
      const startYear = parseInt(pStart.slice(0, 4), 10);
      const endYear = parseInt(pEnd.slice(0, 4), 10);
      for (let yr = startYear; yr <= endYear; yr++) {
        const candidate = buildValidatedIsoDate(yr, mo, day);
        if (candidate && candidate >= pStart && candidate <= pEnd) {
          return candidate;
        }
      }
      return buildValidatedIsoDate(endYear, mo, day);
    }
    return buildValidatedIsoDate(fallbackYear, mo, day);
  };

  m = /^(\d{1,2})[\s-]+([A-Za-z]{3,9})$/.exec(dateOnly);
  if (m) {
    const mo = MONTH_NAME_MAP[m[2].toLowerCase()];
    if (mo) {
      const iso = inferYearForMonthDay(mo, parseInt(m[1], 10));
      if (!iso) return { valid: false, date: null, reason: `Invalid calendar date "${rawDate}".` };
      return { valid: true, date: iso };
    }
  }

  m = /^(\d{1,2})[-/](\d{1,2})$/.exec(dateOnly);
  if (m) {
    const iso = inferYearForMonthDay(parseInt(m[2], 10), parseInt(m[1], 10));
    if (!iso) return { valid: false, date: null, reason: `Invalid calendar date "${rawDate}".` };
    return { valid: true, date: iso };
  }

  return { valid: false, date: null, reason: `Invalid format "${rawDate}". Expected YYYY-MM-DD.` };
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
  extractNormalizedTime,
  normalizeCalendarDateInput,
};
