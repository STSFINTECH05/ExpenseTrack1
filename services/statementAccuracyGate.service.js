/**
 * STS FINTECH PRIVATE LIMITED
 * Phase 3A Statement Accuracy Gate & Integer-Paise Reconciliation Engine
 *
 * Strict invariants:
 * - Zero IEEE-754 floating-point arithmetic for monetary values (BigInt integer paise only).
 * - Never silently rounds >2 decimal fractional values; flags precision_flagged rows for review.
 * - Never invents opening/closing/running balances or statement periods from extracted rows.
 * - Reports 'passed', 'failed', or 'not_verifiable' honestly per check.
 */

const MAX_NUMERIC_12_2_PAISE = 999999999999n; // 9,999,999,999.99

function isValidIsoDate(str) {
  if (typeof str !== 'string') return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str.trim());
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === mo - 1 &&
    dt.getUTCDate() === d
  );
}

/**
 * Parses a canonical decimal string into exact BigInt paise (1 INR = 100 paise).
 * Rejects >2 significant fractional digits without rounding.
 */
function parseDecimalToPaise(rawVal) {
  if (rawVal === null || rawVal === undefined) {
    return { valid: false, empty: true, paise: null, precisionFlagged: false, error: 'EMPTY' };
  }
  const str = String(rawVal).trim();
  if (!str) {
    return { valid: false, empty: true, paise: null, precisionFlagged: false, error: 'EMPTY' };
  }

  const m = /^([+-])?(\d+)(?:\.(\d+))?$/.exec(str);
  if (!m) {
    return {
      valid: false,
      empty: false,
      paise: null,
      precisionFlagged: false,
      error: 'INVALID_DECIMAL_STRING',
    };
  }

  const sign = m[1] === '-' ? -1n : 1n;
  const wholePart = m[2];
  const fracRaw = m[3] || '';

  // Trim trailing zeros to check true fractional precision
  const fracSignificant = fracRaw.replace(/0+$/, '');
  if (fracSignificant.length > 2) {
    return {
      valid: false,
      empty: false,
      paise: null,
      precisionFlagged: true,
      error: 'PRECISION_GT_2_DECIMALS',
    };
  }

  const fracTwo = (fracSignificant + '00').slice(0, 2);
  const absPaise = BigInt(wholePart) * 100n + BigInt(fracTwo);
  if (absPaise > MAX_NUMERIC_12_2_PAISE) {
    return {
      valid: false,
      empty: false,
      paise: null,
      precisionFlagged: false,
      error: 'AMOUNT_EXCEEDS_LIMIT',
    };
  }

  return {
    valid: true,
    empty: false,
    paise: sign * absPaise,
    precisionFlagged: false,
    error: null,
  };
}

/**
 * Formats a BigInt paise value as an exact 2-decimal string (e.g. 12345n -> "123.45").
 */
function paiseToDecimalString(paise) {
  if (paise === null || paise === undefined) return null;
  const val = typeof paise === 'bigint' ? paise : BigInt(paise);
  const neg = val < 0n;
  const abs = neg ? -val : val;
  const whole = abs / 100n;
  const frac = (abs % 100n).toString().padStart(2, '0');
  return `${neg ? '-' : ''}${whole.toString()}.${frac}`;
}

function evaluateStatementAccuracy({ rows = [], metadata = {} } = {}) {
  const safeRows = Array.isArray(rows) ? rows : [];
  const meta = metadata && typeof metadata === 'object' ? metadata : {};

  let totalCreditsPaise = 0n;
  let totalDebitsPaise = 0n;
  let passedRowsCount = 0;
  let failedRowsCount = 0;
  let rowsWithInvalidOrFlaggedAmount = 0;
  let balanceParseErrors = 0;

  const evaluatedRows = safeRows.map((rawRow, idx) => {
    const errors = Array.isArray(rawRow.parse_errors) ? [...rawRow.parse_errors] : [];
    const txnDate = isValidIsoDate(rawRow.txn_date) ? rawRow.txn_date.trim() : null;
    if (!txnDate && !errors.includes('INVALID_OR_MISSING_DATE')) {
      errors.push('INVALID_OR_MISSING_DATE');
    }

    const direction =
      rawRow.direction === 'credit' || rawRow.direction === 'debit' ? rawRow.direction : null;
    if (
      !direction &&
      !errors.includes('AMBIGUOUS_DIRECTION') &&
      !errors.includes('UNRECOGNIZED_DR_CR_MARKER') &&
      !errors.includes('MISSING_AMOUNT')
    ) {
      errors.push('INVALID_DIRECTION');
    }

    let precisionFlagged = Boolean(rawRow.precision_flagged);
    let amountPaise = null;
    let amountDecimal = null;
    let amountFailed = false;

    if (rawRow.amount_str !== null && rawRow.amount_str !== undefined) {
      const parsedAmt = parseDecimalToPaise(rawRow.amount_str);
      if (parsedAmt.precisionFlagged) {
        precisionFlagged = true;
        amountFailed = true;
        if (!errors.includes('PRECISION_GT_2_DECIMALS')) {
          errors.push('PRECISION_GT_2_DECIMALS');
        }
      } else if (!parsedAmt.valid || parsedAmt.paise <= 0n) {
        amountFailed = true;
        if (!errors.includes(parsedAmt.error || 'INVALID_OR_ZERO_AMOUNT')) {
          errors.push(parsedAmt.error || 'INVALID_OR_ZERO_AMOUNT');
        }
      } else if (precisionFlagged) {
        // Parser flagged precision even if amount_str wasn't truncated, or balance was flagged
        // Only treat amount itself as failed if amount detail was flagged
        const amtFlaggedInDetails = Array.isArray(rawRow.precision_details)
          ? rawRow.precision_details.some((d) => !String(d).startsWith('balance:'))
          : true;
        if (amtFlaggedInDetails) {
          amountFailed = true;
          if (!errors.includes('PRECISION_GT_2_DECIMALS')) {
            errors.push('PRECISION_GT_2_DECIMALS');
          }
        } else {
          amountPaise = parsedAmt.paise;
          amountDecimal = paiseToDecimalString(parsedAmt.paise);
        }
      } else {
        amountPaise = parsedAmt.paise;
        amountDecimal = paiseToDecimalString(parsedAmt.paise);
      }
    } else {
      amountFailed = true;
      if (!errors.includes('MISSING_AMOUNT')) {
        errors.push('MISSING_AMOUNT');
      }
    }

    if (amountFailed) {
      rowsWithInvalidOrFlaggedAmount++;
    } else if (amountPaise !== null && direction === 'credit') {
      totalCreditsPaise += amountPaise;
    } else if (amountPaise !== null && direction === 'debit') {
      totalDebitsPaise += amountPaise;
    }

    let balanceAfterPaise = null;
    let balanceAfterDecimal = null;
    if (rawRow.balance_after_str !== null && rawRow.balance_after_str !== undefined) {
      const parsedBal = parseDecimalToPaise(rawRow.balance_after_str);
      if (parsedBal.precisionFlagged) {
        precisionFlagged = true;
        balanceParseErrors++;
        if (!errors.includes('BALANCE_PRECISION_GT_2_DECIMALS')) {
          errors.push('BALANCE_PRECISION_GT_2_DECIMALS');
        }
      } else if (!parsedBal.valid) {
        balanceParseErrors++;
        if (!errors.includes(`BALANCE_${parsedBal.error}`)) {
          errors.push(`BALANCE_${parsedBal.error}`);
        }
      } else {
        balanceAfterPaise = parsedBal.paise;
        balanceAfterDecimal = paiseToDecimalString(parsedBal.paise);
      }
    } else if (errors.some((e) => String(e).startsWith('BALANCE_'))) {
      balanceParseErrors++;
    }

    const uniqueErrors = Array.from(new Set(errors));
    const accuracyStatus = uniqueErrors.length === 0 ? 'passed' : 'failed';
    if (accuracyStatus === 'passed') {
      passedRowsCount++;
    } else {
      failedRowsCount++;
    }

    return {
      rowIndex: Number.isInteger(rawRow.row_index) ? rawRow.row_index : idx,
      pageNumber: Number.isInteger(rawRow.page_number) && rawRow.page_number >= 1 ? rawRow.page_number : 1,
      txnDate,
      rawDateText: rawRow.raw_date_text ? String(rawRow.raw_date_text).slice(0, 64) : null,
      direction,
      amountPaise,
      amountDecimal,
      rawAmountText: rawRow.raw_amount_text ? String(rawRow.raw_amount_text).slice(0, 64) : null,
      balanceAfterPaise,
      balanceAfterDecimal,
      rawBalanceText: rawRow.raw_balance_text ? String(rawRow.raw_balance_text).slice(0, 64) : null,
      rawDescription: String(rawRow.raw_description || '').trim() || 'Unknown Transaction',
      cleanMerchant: String(rawRow.clean_merchant || rawRow.raw_description || 'Unknown Transaction')
        .trim()
        .slice(0, 255),
      bankReference: rawRow.bank_reference ? String(rawRow.bank_reference).trim().slice(0, 120) : null,
      precisionFlagged,
      accuracyStatus,
      accuracyErrors: uniqueErrors,
      extractionConfidence: rawRow.extraction_confidence || null,
    };
  });

  // -------------------------------------------------------------------------
  // Check 1: Row Validity
  // -------------------------------------------------------------------------
  const rowValidityCheck =
    safeRows.length === 0
      ? {
          status: 'failed',
          reason: 'No transaction rows were extracted from the statement.',
          totalRows: 0,
          passedRows: 0,
          failedRows: 0,
        }
      : failedRowsCount > 0
      ? {
          status: 'failed',
          reason: `${failedRowsCount} row(s) failed accuracy validation (missing date/amount/direction or >2 decimal places).`,
          totalRows: safeRows.length,
          passedRows: passedRowsCount,
          failedRows: failedRowsCount,
        }
      : {
          status: 'passed',
          reason: `All ${safeRows.length} extracted row(s) passed date, direction, and 2-decimal paise validation.`,
          totalRows: safeRows.length,
          passedRows: passedRowsCount,
          failedRows: 0,
        };

  // -------------------------------------------------------------------------
  // Check 2: Period Coverage (ONLY if statement file metadata declared period)
  // -------------------------------------------------------------------------
  const periodStart = isValidIsoDate(meta.period_start) ? meta.period_start.trim() : null;
  const periodEnd = isValidIsoDate(meta.period_end) ? meta.period_end.trim() : null;
  let periodCheck;

  if (!periodStart || !periodEnd || periodStart > periodEnd) {
    periodCheck = {
      status: 'not_verifiable',
      reason: 'Statement period start/end dates were not explicitly present in file metadata.',
      periodStart: null,
      periodEnd: null,
      outOfRangeRows: 0,
    };
  } else {
    const datedRows = evaluatedRows.filter((r) => Boolean(r.txnDate));
    const outOfRange = datedRows.filter((r) => r.txnDate < periodStart || r.txnDate > periodEnd);
    if (datedRows.length === 0) {
      periodCheck = {
        status: 'failed',
        reason: 'Declared statement period could not be matched against any valid transaction date.',
        periodStart,
        periodEnd,
        outOfRangeRows: 0,
      };
    } else if (outOfRange.length > 0) {
      periodCheck = {
        status: 'failed',
        reason: `${outOfRange.length} row(s) fall outside declared statement period (${periodStart} to ${periodEnd}).`,
        periodStart,
        periodEnd,
        outOfRangeRows: outOfRange.length,
        outOfRangeTransactions: outOfRange.map((row) => ({
          rowIndex: row.rowIndex,
          txnDate: row.txnDate,
        })),
      };
    } else {
      periodCheck = {
        status: 'passed',
        reason: `All ${datedRows.length} dated row(s) fall within declared statement period (${periodStart} to ${periodEnd}).`,
        periodStart,
        periodEnd,
        outOfRangeRows: 0,
      };
    }
  }

  // -------------------------------------------------------------------------
  // Check 3: Running Balance Continuity (ONLY if rows carry running balances)
  // -------------------------------------------------------------------------
  let pairsChecked = 0;
  const continuityMismatches = [];

  for (let i = 1; i < evaluatedRows.length; i++) {
    const prev = evaluatedRows[i - 1];
    const curr = evaluatedRows[i];
    if (
      prev.balanceAfterPaise !== null &&
      curr.balanceAfterPaise !== null &&
      curr.amountPaise !== null &&
      (curr.direction === 'credit' || curr.direction === 'debit')
    ) {
      pairsChecked++;
      const expectedPaise =
        curr.direction === 'credit'
          ? prev.balanceAfterPaise + curr.amountPaise
          : prev.balanceAfterPaise - curr.amountPaise;
      if (expectedPaise !== curr.balanceAfterPaise) {
        continuityMismatches.push({
          rowIndex: curr.rowIndex,
          expectedBalance: paiseToDecimalString(expectedPaise),
          actualBalance: curr.balanceAfterDecimal,
          delta: paiseToDecimalString(curr.balanceAfterPaise - expectedPaise),
        });
      }
    }
  }

  let runningBalanceCheck;
  if (balanceParseErrors > 0) {
    runningBalanceCheck = {
      status: 'failed',
      reason: `${balanceParseErrors} running balance value(s) failed decimal/precision validation.`,
      pairsChecked,
      mismatchCount: continuityMismatches.length + balanceParseErrors,
      sampleMismatches: continuityMismatches.slice(0, 10),
    };
  } else if (pairsChecked === 0) {
    runningBalanceCheck = {
      status: 'not_verifiable',
      reason: 'Statement does not provide consecutive running balance values to verify row-by-row continuity.',
      pairsChecked: 0,
      mismatchCount: 0,
      sampleMismatches: [],
    };
  } else if (continuityMismatches.length > 0) {
    runningBalanceCheck = {
      status: 'failed',
      reason: `Running balance continuity failed at ${continuityMismatches.length} transition(s).`,
      pairsChecked,
      mismatchCount: continuityMismatches.length,
      sampleMismatches: continuityMismatches.slice(0, 10),
    };
  } else {
    runningBalanceCheck = {
      status: 'passed',
      reason: `Verified ${pairsChecked} consecutive running balance transition(s) in exact paise.`,
      pairsChecked,
      mismatchCount: 0,
      sampleMismatches: [],
    };
  }

  // -------------------------------------------------------------------------
  // Check 4: Opening + Credits - Debits = Closing (independent pass ONLY if printed)
  // -------------------------------------------------------------------------
  const rawClosingInput =
    meta.closing_balance !== null && meta.closing_balance !== undefined && String(meta.closing_balance).trim() !== ''
      ? meta.closing_balance
      : meta.clear_balance;

  const hasOpening =
    meta.opening_balance !== null && meta.opening_balance !== undefined && String(meta.opening_balance).trim() !== '';
  const hasClosing =
    rawClosingInput !== null && rawClosingInput !== undefined && String(rawClosingInput).trim() !== '';

  const openingSource = !hasOpening
    ? 'none'
    : meta.opening_source === 'derived'
    ? 'derived'
    : 'printed';
  const closingSource = !hasClosing
    ? 'none'
    : meta.closing_source === 'derived'
    ? 'derived'
    : 'printed';
  const closingBalanceSource =
    meta.closing_balance_source ||
    (closingSource === 'printed'
      ? meta.clear_balance !== null && meta.clear_balance !== undefined && meta.closing_balance == null
        ? 'clear_balance'
        : 'printed'
      : closingSource === 'derived'
      ? 'derived_from_last_row'
      : null);

  let clearBalanceDecimal = null;
  if (meta.clear_balance !== null && meta.clear_balance !== undefined && String(meta.clear_balance).trim() !== '') {
    const parsedClear = parseDecimalToPaise(meta.clear_balance);
    clearBalanceDecimal = parsedClear.valid ? paiseToDecimalString(parsedClear.paise) : String(meta.clear_balance);
  }

  const tailIndependentlyVerified = closingSource === 'printed';
  const tailVerificationNote = tailIndependentlyVerified ? null : 'tail not independently verified';
  const openingVerificationNote =
    openingSource === 'derived' ? 'first row amount not independently confirmed' : null;

  let openingBalancePaise = null;
  let closingBalancePaise = null;
  let reconciliationDeltaPaise = null;
  let openingClosingCheck;

  if (!hasOpening || !hasClosing) {
    openingClosingCheck = {
      status: 'not_verifiable',
      reason: !hasOpening && !hasClosing
        ? 'Opening and closing balances were not present in statement metadata (tail not independently verified).'
        : !hasOpening
        ? 'Opening balance was not present in statement metadata.'
        : 'Closing balance was not present in statement metadata (tail not independently verified).',
      openingBalance: hasOpening ? String(meta.opening_balance) : null,
      closingBalance: hasClosing ? String(rawClosingInput) : null,
      openingSource,
      closingSource,
      closingBalanceSource,
      clearBalance: clearBalanceDecimal,
      tailIndependentlyVerified,
      tailVerificationNote,
      openingVerificationNote,
      expectedClosingBalance: null,
      delta: null,
    };
  } else {
    const openParsed = parseDecimalToPaise(meta.opening_balance);
    const closeParsed = parseDecimalToPaise(rawClosingInput);

    if (!openParsed.valid || !closeParsed.valid) {
      openingClosingCheck = {
        status: 'failed',
        reason: 'Opening or closing balance metadata has invalid decimal format or >2 decimal places.',
        openingBalance: String(meta.opening_balance),
        closingBalance: String(rawClosingInput),
        openingSource,
        closingSource,
        closingBalanceSource,
        clearBalance: clearBalanceDecimal,
        tailIndependentlyVerified,
        tailVerificationNote,
        openingVerificationNote,
        expectedClosingBalance: null,
        delta: null,
      };
    } else {
      openingBalancePaise = openParsed.paise;
      closingBalancePaise = closeParsed.paise;

      if (rowsWithInvalidOrFlaggedAmount > 0) {
        openingClosingCheck = {
          status: 'failed',
          reason: `Cannot verify opening/closing totals because ${rowsWithInvalidOrFlaggedAmount} row(s) have invalid or >2 decimal amounts.`,
          openingBalance: paiseToDecimalString(openingBalancePaise),
          closingBalance: paiseToDecimalString(closingBalancePaise),
          openingSource,
          closingSource,
          closingBalanceSource,
          clearBalance: clearBalanceDecimal,
          tailIndependentlyVerified,
          tailVerificationNote,
          openingVerificationNote,
          expectedClosingBalance: null,
          delta: null,
        };
      } else {
        const expectedClosingPaise = openingBalancePaise + totalCreditsPaise - totalDebitsPaise;
        reconciliationDeltaPaise = closingBalancePaise - expectedClosingPaise;
        if (reconciliationDeltaPaise !== 0n) {
          openingClosingCheck = {
            status: 'failed',
            reason: `Opening + credits - debits differs from closing balance by ${paiseToDecimalString(reconciliationDeltaPaise)}.`,
            openingBalance: paiseToDecimalString(openingBalancePaise),
            closingBalance: paiseToDecimalString(closingBalancePaise),
            openingSource,
            closingSource,
            closingBalanceSource,
            clearBalance: clearBalanceDecimal,
            tailIndependentlyVerified,
            tailVerificationNote,
            openingVerificationNote,
            expectedClosingBalance: paiseToDecimalString(expectedClosingPaise),
            delta: paiseToDecimalString(reconciliationDeltaPaise),
          };
        } else if (closingSource !== 'printed') {
          const notes = [];
          if (openingVerificationNote) notes.push(openingVerificationNote);
          if (tailVerificationNote) notes.push(tailVerificationNote);
          const noteSuffix = notes.length > 0 ? `; ${notes.join('; ')}` : '';
          openingClosingCheck = {
            status: 'not_verifiable',
            reason: `Closing balance was derived (${closingSource}) and does not independently confirm statement end${noteSuffix}.`,
            openingBalance: paiseToDecimalString(openingBalancePaise),
            closingBalance: paiseToDecimalString(closingBalancePaise),
            openingSource,
            closingSource,
            closingBalanceSource,
            clearBalance: clearBalanceDecimal,
            tailIndependentlyVerified,
            tailVerificationNote,
            openingVerificationNote,
            expectedClosingBalance: paiseToDecimalString(expectedClosingPaise),
            delta: '0.00',
          };
        } else if (openingSource === 'derived') {
          openingClosingCheck = {
            status: 'passed',
            reason: 'Printed closing balance matches running chain totals (delta 0.00); opening balance derived (first row amount not independently confirmed).',
            openingBalance: paiseToDecimalString(openingBalancePaise),
            closingBalance: paiseToDecimalString(closingBalancePaise),
            openingSource,
            closingSource,
            closingBalanceSource,
            clearBalance: clearBalanceDecimal,
            tailIndependentlyVerified,
            tailVerificationNote,
            openingVerificationNote,
            expectedClosingBalance: paiseToDecimalString(expectedClosingPaise),
            delta: '0.00',
          };
        } else {
          openingClosingCheck = {
            status: 'passed',
            reason: 'Printed opening balance + total credits - total debits equals printed closing balance exactly (delta 0.00).',
            openingBalance: paiseToDecimalString(openingBalancePaise),
            closingBalance: paiseToDecimalString(closingBalancePaise),
            openingSource,
            closingSource,
            closingBalanceSource,
            clearBalance: clearBalanceDecimal,
            tailIndependentlyVerified,
            tailVerificationNote,
            openingVerificationNote,
            expectedClosingBalance: paiseToDecimalString(expectedClosingPaise),
            delta: '0.00',
          };
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Check 5: Printed Summary Block & "(N txns)" Cross-Check (when present)
  // -------------------------------------------------------------------------
  const rawCross = meta.summary_cross_check && typeof meta.summary_cross_check === 'object'
    ? meta.summary_cross_check
    : null;
  let summaryCrossCheck;
  if (!rawCross || !rawCross.present) {
    summaryCrossCheck = {
      status: 'not_verifiable',
      reason: 'Statement did not contain a printable summary block or transaction count to cross-check.',
      mismatches: [],
    };
  } else if (rawCross.passed === false || (Array.isArray(rawCross.mismatches) && rawCross.mismatches.length > 0)) {
    const mismatches = Array.isArray(rawCross.mismatches) ? rawCross.mismatches : ['SUMMARY_MISMATCH'];
    summaryCrossCheck = {
      status: 'failed',
      reason: `Printed summary / transaction count cross-check failed: ${mismatches.join('; ')}`,
      mismatches,
      expectedDebitTxns: rawCross.expected_debit_txns ?? null,
      actualDebitTxns: rawCross.actual_debit_txns ?? null,
      expectedCreditTxns: rawCross.expected_credit_txns ?? null,
      actualCreditTxns: rawCross.actual_credit_txns ?? null,
    };
  } else {
    summaryCrossCheck = {
      status: 'passed',
      reason: 'Extracted opening/closing balances, totals, and transaction counts match printed summary block.',
      mismatches: [],
      expectedDebitTxns: rawCross.expected_debit_txns ?? null,
      actualDebitTxns: rawCross.actual_debit_txns ?? null,
      expectedCreditTxns: rawCross.expected_credit_txns ?? null,
      actualCreditTxns: rawCross.actual_credit_txns ?? null,
    };
  }

  // -------------------------------------------------------------------------
  // Aggregate Honest 4-Tier Statement Reconciliation Verdict
  //   1. mismatch: any check failed
  //   2. verified: continuous chain (or 1-row exact printed open+close match) + printed closing matches
  //   3. chain_verified: continuous chain on every row, but no printed closing confirms statement end
  //   4. not_verifiable: no balance column or chain cannot be evaluated
  // -------------------------------------------------------------------------
  const checkStatuses = [
    rowValidityCheck.status,
    periodCheck.status,
    runningBalanceCheck.status,
    openingClosingCheck.status,
    summaryCrossCheck.status,
  ];

  const singleRowPrintedExact =
    evaluatedRows.length === 1 &&
    openingSource === 'printed' &&
    closingSource === 'printed' &&
    openingClosingCheck.status === 'passed' &&
    evaluatedRows[0].balanceAfterPaise !== null &&
    closingBalancePaise !== null &&
    evaluatedRows[0].balanceAfterPaise === closingBalancePaise;

  let reconciliationStatus;
  if (checkStatuses.includes('failed')) {
    reconciliationStatus = 'mismatch';
  } else if (
    closingSource === 'printed' &&
    openingClosingCheck.status === 'passed' &&
    (runningBalanceCheck.status === 'passed' || singleRowPrintedExact)
  ) {
    reconciliationStatus = 'verified';
  } else if (runningBalanceCheck.status === 'passed') {
    reconciliationStatus = 'chain_verified';
  } else {
    reconciliationStatus = 'not_verifiable';
  }

  // Derive covered months ONLY from valid row dates (stored separately in statement_months)
  const monthsSet = new Set();
  for (const r of evaluatedRows) {
    if (r.txnDate) monthsSet.add(r.txnDate.slice(0, 7));
  }
  const statementMonths = Array.from(monthsSet).sort();

  return {
    rows: evaluatedRows,
    rowCountExtracted: evaluatedRows.length,
    rowCountPassed: passedRowsCount,
    rowCountFailed: failedRowsCount,
    totalCreditsPaise,
    totalDebitsPaise,
    totalCreditsDecimal: paiseToDecimalString(totalCreditsPaise),
    totalDebitsDecimal: paiseToDecimalString(totalDebitsPaise),
    openingBalancePaise,
    openingBalanceDecimal: openingBalancePaise !== null ? paiseToDecimalString(openingBalancePaise) : null,
    closingBalancePaise,
    closingBalanceDecimal: closingBalancePaise !== null ? paiseToDecimalString(closingBalancePaise) : null,
    openingSource,
    closingSource,
    closingBalanceSource,
    clearBalanceDecimal,
    tailIndependentlyVerified,
    tailVerificationNote,
    openingVerificationNote,
    reconciliationDeltaPaise,
    reconciliationDeltaDecimal:
      reconciliationDeltaPaise !== null ? paiseToDecimalString(reconciliationDeltaPaise) : null,
    periodStart,
    periodEnd,
    statementMonths,
    reconciliationStatus,
    reconciliationDetails: {
      reconciliationStatus,
      openingSource,
      closingSource,
      closingBalanceSource,
      clearBalance: clearBalanceDecimal,
      tailIndependentlyVerified,
      tailVerificationNote,
      openingVerificationNote,
      checks: {
        row_validity: rowValidityCheck,
        period_coverage: periodCheck,
        running_balance_continuity: runningBalanceCheck,
        opening_closing_reconciliation: openingClosingCheck,
        summary_cross_check: summaryCrossCheck,
      },
      totals: {
        totalCredits: paiseToDecimalString(totalCreditsPaise),
        totalDebits: paiseToDecimalString(totalDebitsPaise),
        totalRows: evaluatedRows.length,
        passedRows: passedRowsCount,
        failedRows: failedRowsCount,
      },
    },
  };
}

module.exports = {
  isValidIsoDate,
  parseDecimalToPaise,
  paiseToDecimalString,
  evaluateStatementAccuracy,
};
