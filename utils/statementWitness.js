'use strict';

const crypto = require('crypto');
const { formatCalendarDate } = require('./istDate');

function sha256Hex(input) {
  return crypto.createHash('sha256').update(String(input)).digest('hex');
}

function normalizePaiseString(val) {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'bigint') return val.toString();
  if (typeof val === 'number' && Number.isFinite(val)) {
    return String(Math.trunc(val));
  }
  const str = String(val).trim();
  if (!/^-?\d+$/.test(str)) return null;
  return str;
}

/**
 * Computes deterministic cross-format witness keys for statement rows.
 * Intentionally excludes bank_reference and raw narration so CSV vs PDF vs
 * scientific-notation-ref CSV overlap resolves identically.
 *
 * Tuple: (user_id, bank_account_id, txn_date, direction, amount_paise, balance_after_paise_or_NULL, occ)
 */
function computeStatementWitnessKeys(userId, bankAccountId, rows = []) {
  const acctKey = bankAccountId ? String(bankAccountId).trim() : 'NONE';
  const indexed = (Array.isArray(rows) ? rows : []).map((row, idx) => ({
    row,
    originalIdx: idx,
    rowIndex:
      row && row.rowIndex !== undefined && row.rowIndex !== null
        ? Number(row.rowIndex)
        : row && row.row_index !== undefined && row.row_index !== null
        ? Number(row.row_index)
        : idx,
  }));

  const sorted = [...indexed].sort((a, b) => a.rowIndex - b.rowIndex || a.originalIdx - b.originalIdx);
  const occCounter = new Map();
  const results = new Array(indexed.length).fill(null);

  for (const item of sorted) {
    const r = item.row || {};
    const accuracyStatus = r.accuracyStatus || r.accuracy_status || 'passed';
    const rawDate = r.txnDate || r.txn_date;
    const txnDate = rawDate ? formatCalendarDate(rawDate) : null;
    const direction = r.direction ? String(r.direction).toLowerCase() : null;
    const amtPaise = normalizePaiseString(
      r.amountPaise !== undefined ? r.amountPaise : r.amount_paise
    );
    const balPaise = normalizePaiseString(
      r.balanceAfterPaise !== undefined ? r.balanceAfterPaise : r.balance_after_paise
    );

    if (
      accuracyStatus !== 'passed' ||
      !txnDate ||
      (direction !== 'credit' && direction !== 'debit') ||
      !amtPaise ||
      BigInt(amtPaise) <= 0n
    ) {
      results[item.originalIdx] = null;
      continue;
    }

    const baseKey = [
      String(userId),
      acctKey,
      txnDate,
      direction,
      amtPaise,
      balPaise !== null ? balPaise : 'NULL',
    ].join('|');

    const occ = (occCounter.get(baseKey) || 0) + 1;
    occCounter.set(baseKey, occ);
    results[item.originalIdx] = sha256Hex(`${baseKey}|${occ}`);
  }

  return results;
}

module.exports = {
  computeStatementWitnessKeys,
};
