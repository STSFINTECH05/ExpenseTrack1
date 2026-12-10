/**
 * STS FINTECH PRIVATE LIMITED
 * Financial Intelligence Engine (Service)
 *
 * Provides deterministic, multi-user isolated statistical financial analytics,
 * category breakdowns, period comparisons, spending trends, and rule-based insights.
 *
 * Source of truth: `segregation` table (strictly isolated by req.user.id).
 * NOTE: Never combines segregation and finance_records to prevent duplicate counting.
 */

const pool = require('../db');
const {
  getIstTodayString,
  getIstCalendarParts,
  parseCalendarDateParts,
  formatCalendarDate,
  addCalendarDays,
  getCalendarDaysInclusive,
  getMonthAndPreviousMonthBounds,
  getDaysInCalendarMonth,
} = require('../utils/istDate');
const { LINKED_REFUNDS_CTE } = require('../utils/ledgerTotals');

// =============================================================================
// Date Helper Utilities (YYYY-MM-DD, Asia/Kolkata Safe)
// =============================================================================
function formatDateString(date) {
  if (!date) return getIstTodayString();
  if (typeof date === 'string') return formatCalendarDate(date);
  return getIstTodayString(date);
}

function parseDateInput(str) {
  const parts = parseCalendarDateParts(str);
  return parts ? parts.dateStr : null;
}

function addDays(dateStr, days) {
  return addCalendarDays(dateStr, days);
}

function getDaysDifference(startDateStr, endDateStr) {
  return getCalendarDaysInclusive(startDateStr, endDateStr);
}

// =============================================================================
// 1. Income & Expense Summaries
// =============================================================================
async function getIncomeSummary(userId, startDate, endDate) {
  const query = `
    SELECT
      COALESCE(SUM(amount), 0)::numeric AS total_income,
      COUNT(*)::int AS count
    FROM segregation
    WHERE user_id = $1
      AND COALESCE(excluded_from_totals, FALSE) = FALSE
      AND COALESCE(flow_type, 'income') = 'income'
      AND type IN ('additional_income', 'fixed_income')
      AND date >= $2 AND date <= $3;
  `;
  const res = await pool.query(query, [userId, startDate, endDate]);
  return {
    totalIncome: parseFloat(res.rows[0]?.total_income) || 0,
    count: parseInt(res.rows[0]?.count, 10) || 0,
  };
}

async function getExpenseSummary(userId, startDate, endDate) {
  const query = `
    WITH ${LINKED_REFUNDS_CTE}
    SELECT
      (
        COALESCE((
          SELECT SUM(amount)
          FROM segregation
          WHERE user_id = $1
            AND COALESCE(excluded_from_totals, FALSE) = FALSE
            AND COALESCE(flow_type, 'expense') IN ('expense', 'bill')
            AND type IN ('additional_expense', 'fixed_expense', 'bill')
            AND date >= $2 AND date <= $3
        ), 0)
        -
        COALESCE((
          SELECT SUM(effective_refund_amount)
          FROM linked_refunds
          WHERE refund_date >= $2 AND refund_date <= $3
        ), 0)
      )::numeric AS total_expenses,
      COALESCE((
        SELECT COUNT(*)
        FROM segregation
        WHERE user_id = $1
          AND COALESCE(excluded_from_totals, FALSE) = FALSE
          AND COALESCE(flow_type, 'expense') IN ('expense', 'bill')
          AND type IN ('additional_expense', 'fixed_expense', 'bill')
          AND date >= $2 AND date <= $3
      ), 0)::int AS count;
  `;
  const res = await pool.query(query, [userId, startDate, endDate]);
  return {
    totalExpenses: parseFloat(res.rows[0]?.total_expenses) || 0,
    count: parseInt(res.rows[0]?.count, 10) || 0,
  };
}

// =============================================================================
// 2. Savings Summary
// =============================================================================
async function getSavingsSummary(userId, startDate, endDate) {
  const [inc, exp] = await Promise.all([
    getIncomeSummary(userId, startDate, endDate),
    getExpenseSummary(userId, startDate, endDate),
  ]);

  const totalIncome = inc.totalIncome;
  const totalExpenses = exp.totalExpenses;
  const totalSavings = Math.round((totalIncome - totalExpenses) * 100) / 100;
  const savingsRate =
    totalIncome > 0
      ? Math.round(((totalSavings / totalIncome) * 100) * 100) / 100
      : 0;

  const totalDays = Math.max(1, getDaysDifference(startDate, endDate));
  const averageDailyExpense =
    Math.round((totalExpenses / totalDays) * 100) / 100;

  return {
    totalIncome,
    totalExpenses,
    totalSavings,
    savingsRate,
    averageDailyExpense,
    totalTransactions: inc.count + exp.count,
    incomeCount: inc.count,
    expenseCount: exp.count,
    totalDays,
  };
}

// =============================================================================
// 3. Daily Spending Breakdown
// =============================================================================
async function getDailySpending(userId, startDate, endDate) {
  const query = `
    WITH gross_daily AS (
      SELECT
        date::text AS date_key,
        COALESCE(SUM(CASE WHEN COALESCE(flow_type, 'income') = 'income' AND type IN ('additional_income', 'fixed_income') THEN amount ELSE 0 END), 0)::numeric AS income,
        COALESCE(SUM(CASE WHEN COALESCE(flow_type, 'expense') IN ('expense', 'bill') AND type IN ('additional_expense', 'fixed_expense', 'bill') THEN amount ELSE 0 END), 0)::numeric AS expense,
        COUNT(*)::int AS count
      FROM segregation
      WHERE user_id = $1
        AND COALESCE(excluded_from_totals, FALSE) = FALSE
        AND COALESCE(flow_type, 'expense') IN ('income', 'expense', 'bill')
        AND type IN ('additional_income', 'fixed_income', 'additional_expense', 'fixed_expense', 'bill')
        AND date >= $2 AND date <= $3
      GROUP BY date
    ),
    ${LINKED_REFUNDS_CTE},
    refund_daily AS (
      SELECT
        refund_date::text AS date_key,
        COALESCE(SUM(effective_refund_amount), 0)::numeric AS refund_amount
      FROM linked_refunds
      WHERE refund_date >= $2 AND refund_date <= $3
      GROUP BY refund_date
    )
    SELECT
      COALESCE(g.date_key, r.date_key) AS date,
      COALESCE(g.income, 0)::numeric AS income,
      (COALESCE(g.expense, 0) - COALESCE(r.refund_amount, 0))::numeric AS expense,
      COALESCE(g.count, 0)::int AS count
    FROM gross_daily g
    FULL OUTER JOIN refund_daily r ON g.date_key = r.date_key
    ORDER BY date ASC;
  `;
  const res = await pool.query(query, [userId, startDate, endDate]);

  let highestSpendingDay = null;
  let maxExpense = -1;

  const dailyList = (res.rows || []).map((r) => {
    const expense = parseFloat(r.expense) || 0;
    const income = parseFloat(r.income) || 0;
    const net = Math.round((income - expense) * 100) / 100;

    if (expense > maxExpense && expense > 0) {
      maxExpense = expense;
      highestSpendingDay = {
        date: r.date,
        amount: expense,
      };
    }

    return {
      date: r.date,
      income,
      expense,
      net,
      transactionCount: parseInt(r.count, 10) || 0,
    };
  });

  return {
    dailyBreakdown: dailyList,
    highestSpendingDay,
  };
}

// =============================================================================
// 4. Spending By Category & Top Categories
// =============================================================================
async function getSpendingByCategory(userId, startDate, endDate, prevStartDate = null, prevEndDate = null) {
  // Current period category query (NET of linked refunds, never clamped at zero)
  const query = `
    WITH gross_cats AS (
      SELECT
        COALESCE(NULLIF(TRIM(category), ''), 'Uncategorized') AS category,
        COALESCE(SUM(amount), 0)::numeric AS amount,
        COUNT(*)::int AS count
      FROM segregation
      WHERE user_id = $1
        AND COALESCE(excluded_from_totals, FALSE) = FALSE
        AND COALESCE(flow_type, 'expense') IN ('expense', 'bill')
        AND type IN ('additional_expense', 'fixed_expense', 'bill')
        AND date >= $2 AND date <= $3
      GROUP BY COALESCE(NULLIF(TRIM(category), ''), 'Uncategorized')
    ),
    ${LINKED_REFUNDS_CTE},
    refund_cats AS (
      SELECT
        target_category AS category,
        COALESCE(SUM(effective_refund_amount), 0)::numeric AS refund_amount
      FROM linked_refunds
      WHERE refund_date >= $2 AND refund_date <= $3
      GROUP BY target_category
    )
    SELECT
      COALESCE(g.category, r.category) AS category,
      (COALESCE(g.amount, 0) - COALESCE(r.refund_amount, 0))::numeric AS amount,
      COALESCE(g.count, 0)::int AS count
    FROM gross_cats g
    FULL OUTER JOIN refund_cats r ON g.category = r.category
    ORDER BY amount DESC;
  `;
  const res = await pool.query(query, [userId, startDate, endDate]);

  const totalExpense = Math.round(
    (res.rows || []).reduce((sum, r) => sum + (parseFloat(r.amount) || 0), 0) * 100
  ) / 100;

  // Previous period category query (if comparison range provided)
  let prevCatMap = new Map();
  if (prevStartDate && prevEndDate) {
    const prevQuery = `
      WITH gross_cats AS (
        SELECT
          COALESCE(NULLIF(TRIM(category), ''), 'Uncategorized') AS category,
          COALESCE(SUM(amount), 0)::numeric AS amount
        FROM segregation
        WHERE user_id = $1
          AND COALESCE(excluded_from_totals, FALSE) = FALSE
          AND COALESCE(flow_type, 'expense') IN ('expense', 'bill')
          AND type IN ('additional_expense', 'fixed_expense', 'bill')
          AND date >= $2 AND date <= $3
        GROUP BY COALESCE(NULLIF(TRIM(category), ''), 'Uncategorized')
      ),
      ${LINKED_REFUNDS_CTE},
      refund_cats AS (
        SELECT
          target_category AS category,
          COALESCE(SUM(effective_refund_amount), 0)::numeric AS refund_amount
        FROM linked_refunds
        WHERE refund_date >= $2 AND refund_date <= $3
        GROUP BY target_category
      )
      SELECT
        COALESCE(g.category, r.category) AS category,
        (COALESCE(g.amount, 0) - COALESCE(r.refund_amount, 0))::numeric AS amount
      FROM gross_cats g
      FULL OUTER JOIN refund_cats r ON g.category = r.category;
    `;
    const prevRes = await pool.query(prevQuery, [userId, prevStartDate, prevEndDate]);
    (prevRes.rows || []).forEach((r) => {
      prevCatMap.set(r.category, parseFloat(r.amount) || 0);
    });
  }

  const increasingCategories = [];
  const decreasingCategories = [];

  const categories = (res.rows || []).map((r) => {
    const catAmount = parseFloat(r.amount) || 0;
    const percentage = totalExpense > 0
      ? Math.round(((catAmount / totalExpense) * 100) * 100) / 100
      : 0;

    const prevAmount = prevCatMap.get(r.category) || 0;
    let changePercentage = 0;
    let trend = 'stable';

    if (prevAmount > 0) {
      changePercentage = Math.round((((catAmount - prevAmount) / prevAmount) * 100) * 100) / 100;
      if (changePercentage > 0) trend = 'increasing';
      else if (changePercentage < 0) trend = 'decreasing';
    } else if (catAmount > 0 && prevStartDate) {
      trend = 'new';
      changePercentage = 100;
    }

    if (trend === 'increasing') {
      increasingCategories.push({ category: r.category, changePercentage, current: catAmount, previous: prevAmount });
    } else if (trend === 'decreasing') {
      decreasingCategories.push({ category: r.category, changePercentage, current: catAmount, previous: prevAmount });
    }

    return {
      category: r.category,
      amount: catAmount,
      percentage,
      count: parseInt(r.count, 10) || 0,
      previousAmount: prevAmount,
      changePercentage,
      trend,
    };
  });

  const highestSpendingCategory = categories.length > 0 ? categories[0] : null;
  const topFive = categories.slice(0, 5);

  return {
    categories,
    highestSpendingCategory,
    topFive,
    increasingCategories,
    decreasingCategories,
  };
}

async function getTopSpendingCategories(userId, startDate, endDate, limit = 5) {
  const result = await getSpendingByCategory(userId, startDate, endDate);
  return result.categories.slice(0, limit);
}

// =============================================================================
// 5. Monthly Comparison & Monthly History
// =============================================================================
async function getMonthlyComparison(userId, targetDateStr = null) {
  const refDateStr = targetDateStr
    ? (parseDateInput(targetDateStr) || getIstTodayString(targetDateStr))
    : getIstTodayString();
  const parts = parseCalendarDateParts(refDateStr);
  const bounds = getMonthAndPreviousMonthBounds(parts.year, parts.month);

  const currentMonthStart = bounds.monthStart;
  const currentMonthEnd = refDateStr;
  const prevMonthStart = bounds.prevMonthStart;
  const prevMonthEnd = bounds.prevMonthEnd;

  const [currentSummary, prevSummary] = await Promise.all([
    getSavingsSummary(userId, currentMonthStart, currentMonthEnd),
    getSavingsSummary(userId, prevMonthStart, prevMonthEnd),
  ]);

  const expenseChangePct = prevSummary.totalExpenses > 0
    ? Math.round((((currentSummary.totalExpenses - prevSummary.totalExpenses) / prevSummary.totalExpenses) * 100) * 100) / 100
    : 0;

  const incomeChangePct = prevSummary.totalIncome > 0
    ? Math.round((((currentSummary.totalIncome - prevSummary.totalIncome) / prevSummary.totalIncome) * 100) * 100) / 100
    : 0;

  const savingsChangePct = prevSummary.totalSavings !== 0
    ? Math.round((((currentSummary.totalSavings - prevSummary.totalSavings) / Math.abs(prevSummary.totalSavings)) * 100) * 100) / 100
    : 0;

  return {
    currentPeriod: {
      startDate: currentMonthStart,
      endDate: currentMonthEnd,
      ...currentSummary,
    },
    previousPeriod: {
      startDate: prevMonthStart,
      endDate: prevMonthEnd,
      ...prevSummary,
    },
    comparison: {
      expenseChangePct,
      incomeChangePct,
      savingsChangePct,
      expenseDifference: Math.round((currentSummary.totalExpenses - prevSummary.totalExpenses) * 100) / 100,
      incomeDifference: Math.round((currentSummary.totalIncome - prevSummary.totalIncome) * 100) / 100,
      savingsDifference: Math.round((currentSummary.totalSavings - prevSummary.totalSavings) * 100) / 100,
    },
  };
}

async function getMonthlyHistory(userId, monthsBack = 12) {
  const query = `
    WITH gross_monthly AS (
      SELECT
        TO_CHAR(date, 'YYYY-MM') AS month_key,
        COALESCE(SUM(CASE WHEN COALESCE(flow_type, 'income') = 'income' AND type IN ('additional_income', 'fixed_income') THEN amount ELSE 0 END), 0)::numeric AS income,
        COALESCE(SUM(CASE WHEN COALESCE(flow_type, 'expense') IN ('expense', 'bill') AND type IN ('additional_expense', 'fixed_expense', 'bill') THEN amount ELSE 0 END), 0)::numeric AS expense,
        COUNT(*)::int AS count
      FROM segregation
      WHERE user_id = $1
        AND COALESCE(excluded_from_totals, FALSE) = FALSE
        AND COALESCE(flow_type, 'expense') IN ('income', 'expense', 'bill')
        AND type IN ('additional_income', 'fixed_income', 'additional_expense', 'fixed_expense', 'bill')
        AND date >= ((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date - INTERVAL '${monthsBack} months')
      GROUP BY TO_CHAR(date, 'YYYY-MM')
    ),
    ${LINKED_REFUNDS_CTE},
    refund_monthly AS (
      SELECT
        TO_CHAR(refund_date, 'YYYY-MM') AS month_key,
        COALESCE(SUM(effective_refund_amount), 0)::numeric AS refund_amount
      FROM linked_refunds
      WHERE refund_date >= ((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date - INTERVAL '${monthsBack} months')
      GROUP BY TO_CHAR(refund_date, 'YYYY-MM')
    )
    SELECT
      COALESCE(g.month_key, r.month_key) AS month_key,
      COALESCE(g.income, 0)::numeric AS income,
      (COALESCE(g.expense, 0) - COALESCE(r.refund_amount, 0))::numeric AS expense,
      COALESCE(g.count, 0)::int AS count
    FROM gross_monthly g
    FULL OUTER JOIN refund_monthly r ON g.month_key = r.month_key
    ORDER BY month_key ASC;
  `;
  const res = await pool.query(query, [userId]);

  return (res.rows || []).map((r) => {
    const income = parseFloat(r.income) || 0;
    const expense = parseFloat(r.expense) || 0;
    const savings = Math.round((income - expense) * 100) / 100;
    const savingsRate = income > 0 ? Math.round(((savings / income) * 100) * 100) / 100 : 0;

    return {
      month: r.month_key,
      income,
      expense,
      savings,
      savingsRate,
      transactionCount: parseInt(r.count, 10) || 0,
    };
  });
}

// =============================================================================
// 6. Yearly Comparison & Yearly History
// =============================================================================
async function getYearlyComparison(userId, targetYear = null) {
  const currentYear = targetYear ? parseInt(targetYear, 10) : getIstCalendarParts().year;
  const prevYear = currentYear - 1;

  const currentYearStart = `${currentYear}-01-01`;
  const currentYearEnd = `${currentYear}-12-31`;

  const prevYearStart = `${prevYear}-01-01`;
  const prevYearEnd = `${prevYear}-12-31`;

  const [currentSummary, prevSummary] = await Promise.all([
    getSavingsSummary(userId, currentYearStart, currentYearEnd),
    getSavingsSummary(userId, prevYearStart, prevYearEnd),
  ]);

  // Monthly breakdown for target year (NET of linked refunds)
  const monthlyBreakdownQuery = `
    WITH gross_monthly AS (
      SELECT
        TO_CHAR(date, 'YYYY-MM') AS month_key,
        COALESCE(SUM(CASE WHEN COALESCE(flow_type, 'income') = 'income' AND type IN ('additional_income', 'fixed_income') THEN amount ELSE 0 END), 0)::numeric AS income,
        COALESCE(SUM(CASE WHEN COALESCE(flow_type, 'expense') IN ('expense', 'bill') AND type IN ('additional_expense', 'fixed_expense', 'bill') THEN amount ELSE 0 END), 0)::numeric AS expense
      FROM segregation
      WHERE user_id = $1
        AND COALESCE(excluded_from_totals, FALSE) = FALSE
        AND COALESCE(flow_type, 'expense') IN ('income', 'expense', 'bill')
        AND type IN ('additional_income', 'fixed_income', 'additional_expense', 'fixed_expense', 'bill')
        AND date >= $2 AND date <= $3
      GROUP BY TO_CHAR(date, 'YYYY-MM')
    ),
    ${LINKED_REFUNDS_CTE},
    refund_monthly AS (
      SELECT
        TO_CHAR(refund_date, 'YYYY-MM') AS month_key,
        COALESCE(SUM(effective_refund_amount), 0)::numeric AS refund_amount
      FROM linked_refunds
      WHERE refund_date >= $2 AND refund_date <= $3
      GROUP BY TO_CHAR(refund_date, 'YYYY-MM')
    )
    SELECT
      COALESCE(g.month_key, r.month_key) AS month_key,
      COALESCE(g.income, 0)::numeric AS income,
      (COALESCE(g.expense, 0) - COALESCE(r.refund_amount, 0))::numeric AS expense
    FROM gross_monthly g
    FULL OUTER JOIN refund_monthly r ON g.month_key = r.month_key
    ORDER BY month_key ASC;
  `;
  const monthRes = await pool.query(monthlyBreakdownQuery, [userId, currentYearStart, currentYearEnd]);

  const months = (monthRes.rows || []).map((r) => {
    const income = parseFloat(r.income) || 0;
    const expense = parseFloat(r.expense) || 0;
    return {
      month: r.month_key,
      income,
      expense,
      savings: Math.round((income - expense) * 100) / 100,
    };
  });

  const expenseChangePct = prevSummary.totalExpenses > 0
    ? Math.round((((currentSummary.totalExpenses - prevSummary.totalExpenses) / prevSummary.totalExpenses) * 100) * 100) / 100
    : 0;

  const incomeChangePct = prevSummary.totalIncome > 0
    ? Math.round((((currentSummary.totalIncome - prevSummary.totalIncome) / prevSummary.totalIncome) * 100) * 100) / 100
    : 0;

  return {
    year: currentYear,
    summary: currentSummary,
    previousYear: {
      year: prevYear,
      summary: prevSummary,
    },
    comparison: {
      expenseChangePct,
      incomeChangePct,
      expenseDifference: Math.round((currentSummary.totalExpenses - prevSummary.totalExpenses) * 100) / 100,
      incomeDifference: Math.round((currentSummary.totalIncome - prevSummary.totalIncome) * 100) / 100,
    },
    monthlyBreakdown: months,
  };
}

// =============================================================================
// 7. Deterministic Statistical Insights Generator
// =============================================================================
function generateStatisticalInsights({ summary, categoryAnalysis, comparison, highestDay }) {
  const insights = [];

  const totalIncome = summary.totalIncome || 0;
  const totalExpenses = summary.totalExpenses || 0;
  const totalSavings = summary.totalSavings || 0;
  const savingsRate = summary.savingsRate || 0;

  // 1. Balance Health & Deficit/Surplus Insight
  if (totalExpenses > totalIncome && totalIncome > 0) {
    const deficit = Math.round((totalExpenses - totalIncome) * 100) / 100;
    insights.push({
      id: 'deficit_alert',
      type: 'warning',
      category: 'budget',
      title: 'Expense Exceeded Income',
      message: `Total expenses exceeded income by ₹${deficit.toLocaleString('en-IN')}. Consider reviewing discretionary spending.`,
      severity: 'high',
    });
  } else if (totalIncome > 0 && savingsRate >= 20) {
    insights.push({
      id: 'healthy_savings',
      type: 'positive',
      category: 'savings',
      title: 'Strong Savings Rate',
      message: `You maintained a healthy savings rate of ${savingsRate}% during this period, retaining ₹${totalSavings.toLocaleString('en-IN')}.`,
      severity: 'low',
    });
  } else if (totalIncome > 0 && savingsRate < 10 && savingsRate >= 0) {
    insights.push({
      id: 'low_savings',
      type: 'caution',
      category: 'savings',
      title: 'Low Savings Rate',
      message: `Your savings rate is currently ${savingsRate}%. A recommended target benchmark is at least 20% of net income.`,
      severity: 'medium',
    });
  } else if (totalIncome === 0 && totalExpenses > 0) {
    insights.push({
      id: 'no_income_recorded',
      type: 'neutral',
      category: 'cashflow',
      title: 'Expenses Recorded Without Income',
      message: `₹${totalExpenses.toLocaleString('en-IN')} in expenses recorded with zero incoming cash flow in this period.`,
      severity: 'medium',
    });
  }

  // 2. Highest Spending Category Concentration
  if (categoryAnalysis?.highestSpendingCategory && totalExpenses > 0) {
    const top = categoryAnalysis.highestSpendingCategory;
    if (top.percentage >= 40) {
      insights.push({
        id: 'category_concentration',
        type: 'caution',
        category: 'concentration',
        title: `Heavy Outlay in ${top.category}`,
        message: `${top.category} accounts for ${top.percentage}% (₹${top.amount.toLocaleString('en-IN')}) of total expenditure.`,
        severity: 'medium',
      });
    } else {
      insights.push({
        id: 'top_category',
        type: 'neutral',
        category: 'breakdown',
        title: `Top Spending: ${top.category}`,
        message: `${top.category} is your highest expense area at ₹${top.amount.toLocaleString('en-IN')} (${top.percentage}%).`,
        severity: 'low',
      });
    }
  }

  // 3. Peak Daily Expenditure Day
  if (highestDay && highestDay.amount > 0) {
    insights.push({
      id: 'peak_spending_day',
      type: 'neutral',
      category: 'daily',
      title: 'Peak Spending Day',
      message: `Highest single-day expenditure was ₹${highestDay.amount.toLocaleString('en-IN')} on ${highestDay.date}.`,
      severity: 'low',
    });
  }

  // 4. Period-over-Period Trend Insights
  if (comparison && comparison.expenseChangePct !== undefined) {
    const change = comparison.expenseChangePct;
    if (change > 15) {
      insights.push({
        id: 'spending_surge',
        type: 'warning',
        category: 'trend',
        title: 'Spending Increased',
        message: `Total spending rose by ${change}% compared to the previous period.`,
        severity: 'medium',
      });
    } else if (change < -15) {
      insights.push({
        id: 'spending_reduction',
        type: 'positive',
        category: 'trend',
        title: 'Spending Decreased',
        message: `Great discipline! Spending decreased by ${Math.abs(change)}% compared to the previous period.`,
        severity: 'low',
      });
    }
  }

  // 5. Category Trend Surge / Drop
  if (categoryAnalysis?.increasingCategories?.length > 0) {
    const surge = categoryAnalysis.increasingCategories[0];
    if (surge.changePercentage >= 25) {
      insights.push({
        id: `surge_${surge.category.toLowerCase().replace(/[^a-z0-9]/g, '_')}`,
        type: 'caution',
        category: 'category_trend',
        title: `${surge.category} Outlay Surged`,
        message: `${surge.category} expenses surged by ${surge.changePercentage}% compared to previous period.`,
        severity: 'medium',
      });
    }
  }

  // If no transactions exist
  if (summary.totalTransactions === 0) {
    insights.push({
      id: 'empty_ledger',
      type: 'neutral',
      category: 'onboarding',
      title: 'No Financial Records Found',
      message: 'No income or expense entries were recorded for this period. Add records in Segregation to view analytics.',
      severity: 'low',
    });
  }

  return insights;
}

// =============================================================================
// 8. Main Orchestrator: getFinancialOverview
// =============================================================================
async function getFinancialOverview(userId, options = {}) {
  const period = options.period || '30d';
  const istParts = getIstCalendarParts(options.now);
  const todayStr = istParts.dateStr;

  let startDate = options.startDate;
  let endDate = options.endDate;
  let prevStartDate = null;
  let prevEndDate = null;

  if (period === '10d') {
    endDate = todayStr;
    startDate = addDays(todayStr, -9); // 10 days inclusive
    prevEndDate = addDays(startDate, -1);
    prevStartDate = addDays(prevEndDate, -9);
  } else if (period === '30d') {
    endDate = todayStr;
    startDate = addDays(todayStr, -29); // 30 days inclusive
    prevEndDate = addDays(startDate, -1);
    prevStartDate = addDays(prevEndDate, -29);
  } else if (period === 'currentMonth') {
    const bounds = getMonthAndPreviousMonthBounds(istParts.year, istParts.month);
    startDate = bounds.monthStart;
    endDate = todayStr;
    prevStartDate = bounds.prevMonthStart;
    prevEndDate = bounds.prevMonthEnd;
  } else if (period === 'yearly') {
    const currentYear = istParts.year;
    startDate = `${currentYear}-01-01`;
    endDate = `${currentYear}-12-31`;
    prevStartDate = `${currentYear - 1}-01-01`;
    prevEndDate = `${currentYear - 1}-12-31`;
  } else if (period === 'custom') {
    const parsedStart = parseDateInput(options.startDate);
    const parsedEnd = parseDateInput(options.endDate);

    if (!parsedStart || !parsedEnd) {
      throw new Error('Invalid custom date range. Expected YYYY-MM-DD format for start_date and end_date.');
    }
    if (parsedStart > parsedEnd) {
      throw new Error('start_date cannot be later than end_date.');
    }

    // Restrict date range to maximum 5 years (1826 days)
    const daysDiff = getDaysDifference(parsedStart, parsedEnd);
    if (daysDiff > 1826) {
      throw new Error('Custom date range exceeds maximum allowed window of 5 years.');
    }

    startDate = parsedStart;
    endDate = parsedEnd;

    // Symmetric previous period
    prevEndDate = addDays(startDate, -1);
    prevStartDate = addDays(prevEndDate, -(daysDiff - 1));
  } else {
    // Default fallback to 30d
    endDate = todayStr;
    startDate = addDays(todayStr, -29);
    prevEndDate = addDays(startDate, -1);
    prevStartDate = addDays(prevEndDate, -29);
  }

  // Execute queries in parallel
  const [summary, prevSummary, dailyResult, categoryAnalysis] = await Promise.all([
    getSavingsSummary(userId, startDate, endDate),
    prevStartDate ? getSavingsSummary(userId, prevStartDate, prevEndDate) : null,
    getDailySpending(userId, startDate, endDate),
    getSpendingByCategory(userId, startDate, endDate, prevStartDate, prevEndDate),
  ]);

  // Compute comparison delta
  let comparisons = null;
  if (prevSummary) {
    const expenseChangePct = prevSummary.totalExpenses > 0
      ? Math.round((((summary.totalExpenses - prevSummary.totalExpenses) / prevSummary.totalExpenses) * 100) * 100) / 100
      : 0;

    const incomeChangePct = prevSummary.totalIncome > 0
      ? Math.round((((summary.totalIncome - prevSummary.totalIncome) / prevSummary.totalIncome) * 100) * 100) / 100
      : 0;

    const savingsChangePct = prevSummary.totalSavings !== 0
      ? Math.round((((summary.totalSavings - prevSummary.totalSavings) / Math.abs(prevSummary.totalSavings)) * 100) * 100) / 100
      : 0;

    comparisons = {
      previousPeriod: {
        startDate: prevStartDate,
        endDate: prevEndDate,
        ...prevSummary,
      },
      expenseChangePct,
      incomeChangePct,
      savingsChangePct,
      expenseDifference: Math.round((summary.totalExpenses - prevSummary.totalExpenses) * 100) / 100,
      incomeDifference: Math.round((summary.totalIncome - prevSummary.totalIncome) * 100) / 100,
      savingsDifference: Math.round((summary.totalSavings - prevSummary.totalSavings) * 100) / 100,
    };
  }

  // Generate statistical observations
  const insights = generateStatisticalInsights({
    summary,
    categoryAnalysis,
    comparison: comparisons,
    highestDay: dailyResult.highestSpendingDay,
  });

  // 1. Financial Health Indicator (Deterministic, Transparent 0-100 Score)
  let financialHealth = null;
  try {
    financialHealth = calculateHealthScoreFromMetrics({
      summary,
      comparisons,
      totalTransactions: summary.totalTransactions,
    });
  } catch (healthErr) {
    console.warn('[STS FINTECH AI] Financial health score warning:', healthErr.message);
  }

  // 2. Current Month-End Expense Projection (Calendar-Day Run-Rate)
  let monthEndProjection = null;
  try {
    monthEndProjection = await getMonthEndProjection(userId);
  } catch (projErr) {
    console.warn('[STS FINTECH AI] Month-end projection warning:', projErr.message);
  }

  // 3. Rule-Based 50/30/20 Budget Recommendations
  let budgetRecommendations = null;
  try {
    budgetRecommendations = calculateBudgetRecommendationsFromMetrics({
      summary,
      categoryAnalysis,
    });
  } catch (budgetErr) {
    console.warn('[STS FINTECH AI] Budget recommendations warning:', budgetErr.message);
  }

  return {
    success: true,
    period,
    currency: 'INR',
    dateRange: {
      startDate,
      endDate,
      totalDays: summary.totalDays,
    },
    summary: {
      totalIncome: summary.totalIncome,
      totalExpenses: summary.totalExpenses,
      totalSavings: summary.totalSavings,
      savingsRate: summary.savingsRate,
      averageDailyExpense: summary.averageDailyExpense,
      totalTransactions: summary.totalTransactions,
      incomeCount: summary.incomeCount,
      expenseCount: summary.expenseCount,
    },
    categories: categoryAnalysis.categories,
    highestSpendingCategory: categoryAnalysis.highestSpendingCategory,
    topCategories: categoryAnalysis.topFive,
    dailyBreakdown: dailyResult.dailyBreakdown,
    highestSpendingDay: dailyResult.highestSpendingDay,
    comparisons,
    insights,
    financialHealth,
    monthEndProjection,
    budgetRecommendations,
  };
}

// =============================================================================
// 9. Cash-Flow & Savings Indicator (Continuous Metric & Outcome Classification)
// =============================================================================
function calculateHealthScoreFromMetrics({ summary, comparisons, totalTransactions }) {
  const totalIncome = summary?.totalIncome || 0;
  const totalExpenses = summary?.totalExpenses || 0;
  const totalSavings = summary?.totalSavings !== undefined ? summary.totalSavings : (totalIncome - totalExpenses);
  const savingsRate = summary?.savingsRate || 0;
  const count = totalTransactions !== undefined ? totalTransactions : (summary?.totalTransactions || 0);

  const incomeCents = Math.round(totalIncome * 100);
  const expenseCents = Math.round(totalExpenses * 100);

  // Component 1: Savings Rate (Weight: 40 points)
  let savingsScore = 0;
  let savingsExplanation = '';
  if (totalIncome <= 0) {
    savingsScore = 0;
    savingsExplanation = totalExpenses > 0
      ? 'Zero income recorded against ongoing expenses (0% savings rate).'
      : 'No income or savings recorded in this reporting period.';
  } else if (savingsRate < 0) {
    savingsScore = 0;
    savingsExplanation = `Deficit spending detected. Expenses exceed income (savings rate: ${savingsRate}%).`;
  } else if (savingsRate >= 20) {
    savingsScore = 40;
    savingsExplanation = `Healthy savings rate of ${savingsRate}% meets or exceeds the 20% benchmark.`;
  } else {
    savingsScore = Math.round((savingsRate / 20) * 40 * 10) / 10;
    savingsExplanation = `Savings rate of ${savingsRate}% is below the recommended 20% benchmark.`;
  }

  // Component 2: Expense-to-Income Ratio / Budget Cushion (Weight: 35 points)
  // Uses continuous interpolation across all boundary bands to eliminate discrete jumps
  let expenseToIncomeScore = 0;
  let ratio = 0;
  let expenseExplanation = '';
  if (totalIncome <= 0) {
    expenseToIncomeScore = 0;
    ratio = totalExpenses > 0 ? 1.0 : 0;
    expenseExplanation = totalExpenses > 0
      ? '100% expense outflow with zero recorded income.'
      : 'No transactions recorded to calculate expense-to-income ratio.';
  } else {
    ratio = Math.round((totalExpenses / totalIncome) * 10000) / 10000;
    if (ratio <= 0.50) {
      expenseToIncomeScore = 35;
      expenseExplanation = `Strong budget cushion. Expenses absorb only ${Math.round(ratio * 100)}% of income.`;
    } else if (ratio < 0.70) {
      // Continuous interpolation between 0.50 (35 pts) and 0.70 (30 pts)
      const interpolated = 35 - ((ratio - 0.50) / 0.20) * 5;
      expenseToIncomeScore = Math.round(interpolated * 10) / 10;
      expenseExplanation = `Comfortable spending ratio. Expenses absorb ${Math.round(ratio * 100)}% of income.`;
    } else if (ratio < 0.90) {
      // Continuous interpolation between 0.70 (30 pts) and 0.90 (15 pts)
      const interpolated = 30 - ((ratio - 0.70) / 0.20) * 15;
      expenseToIncomeScore = Math.round(interpolated * 10) / 10;
      expenseExplanation = `Moderate spending ratio. Expenses absorb ${Math.round(ratio * 100)}% of income.`;
    } else if (ratio <= 1.00) {
      // Continuous interpolation between 0.90 (15 pts) and 1.00 (5 pts)
      const interpolated = 15 - ((ratio - 0.90) / 0.10) * 10;
      expenseToIncomeScore = Math.round(interpolated * 10) / 10;
      expenseExplanation = `Tight cashflow cushion. Expenses absorb ${Math.round(ratio * 100)}% of income.`;
    } else {
      // Deficit: 5 pts at ratio 1.0 down to 0 at ratio 1.5
      expenseToIncomeScore = Math.max(0, Math.round((5 - (ratio - 1.0) * 10) * 10) / 10);
      expenseExplanation = `Expenses exceed income by ${Math.round((ratio - 1.0) * 100)}% (deficit spending).`;
    }
  }

  // Component 3: Cashflow Trend & Stability (Weight: 25 points)
  let trendScore = 0;
  let hasHistory = false;
  let trendExplanation = '';
  let trendPct = 0;

  if (comparisons && comparisons.previousPeriod && comparisons.previousPeriod.totalExpenses > 0) {
    hasHistory = true;
    trendPct = comparisons.expenseChangePct || 0;
    if (trendPct <= -10) {
      trendScore = 25;
      trendExplanation = `Spending decreased by ${Math.abs(trendPct)}% compared to the previous period.`;
    } else if (trendPct <= 5) {
      trendScore = 20;
      trendExplanation = `Spending remained stable (${trendPct >= 0 ? '+' : ''}${trendPct}% vs previous period).`;
    } else if (trendPct <= 15) {
      trendScore = 14;
      trendExplanation = `Spending increased moderately by ${trendPct}% vs previous period.`;
    } else if (trendPct <= 30) {
      trendScore = 8;
      trendExplanation = `Spending surged by ${trendPct}% vs previous period.`;
    } else {
      trendScore = 3;
      trendExplanation = `Significant spending surge of ${trendPct}% vs previous period.`;
    }
  } else {
    hasHistory = false;
    trendScore = 15; // Neutral baseline factor
    trendExplanation = 'Insufficient historical baseline; evaluated on neutral baseline factor.';
  }

  const rawScore = savingsScore + expenseToIncomeScore + trendScore;
  const score = count === 0 ? 0 : Math.min(100, Math.max(0, Math.round(rawScore)));

  // Explicit Financial Outcome Classification (not based solely on arbitrary score thresholds)
  let outcome = 'empty_ledger';
  let displayLabel = 'Insufficient Data';
  let label = 'Insufficient Data';

  if (count === 0 || (incomeCents === 0 && expenseCents === 0)) {
    outcome = 'empty_ledger';
    displayLabel = 'Insufficient Data';
    label = 'Insufficient Data';
  } else if (incomeCents <= 0 && expenseCents > 0) {
    outcome = 'no_income_with_expenses';
    displayLabel = 'No Income Recorded / Expenses Exist';
    label = 'No Income Recorded';
  } else if (expenseCents > incomeCents) {
    outcome = 'deficit';
    displayLabel = 'Deficit / Over-Budget';
    label = 'Critical / Deficit';
  } else if (incomeCents > 0 && expenseCents === incomeCents) {
    outcome = 'break_even';
    displayLabel = 'Break-even / No Surplus';
    label = 'Break-even / No Surplus';
  } else {
    outcome = 'positive_savings';
    if (score >= 80) {
      label = 'Excellent';
      displayLabel = hasHistory ? 'Excellent' : 'Provisional – Limited History';
    } else if (score >= 65) {
      label = 'Good';
      displayLabel = hasHistory ? 'Good' : 'Provisional – Limited History';
    } else if (score >= 50) {
      label = 'Moderate';
      displayLabel = hasHistory ? 'Moderate' : 'Provisional – Limited History';
    } else {
      label = 'Attention Needed';
      displayLabel = hasHistory ? 'Attention Needed' : 'Provisional – Limited History';
    }
  }

  const isProvisional = !hasHistory && count > 0;
  const confidenceStatus = (hasHistory && count > 0) ? 'confirmed' : 'provisional';

  let limitation = null;
  if (count === 0) {
    limitation = 'No financial records found in the selected period. Add records to view indicator score.';
  } else if (isProvisional) {
    limitation = 'Provisional indicator based on single-period cash flow. Additional historical reporting periods are required before an ongoing trend assessment can be confirmed.';
  }

  const combinedCashFlowScore = Math.round((savingsScore + expenseToIncomeScore) * 10) / 10;

  return {
    indicatorName: 'Cash-Flow & Savings Indicator',
    score,
    label,
    displayLabel,
    outcome,
    isProvisional,
    confidenceStatus,
    combinedCashFlowScore,
    maxCombinedCashFlowScore: 75,
    components: {
      savingsRate: {
        score: savingsScore,
        maxScore: 40,
        value: savingsRate,
        explanation: savingsExplanation,
      },
      expenseToIncome: {
        score: expenseToIncomeScore,
        maxScore: 35,
        ratio: Math.round(ratio * 100) / 100,
        explanation: expenseExplanation,
      },
      cashFlowTrend: {
        score: trendScore,
        maxScore: 25,
        trendPct,
        hasHistory,
        explanation: trendExplanation,
      },
    },
    groupedDimensions: {
      cashFlowRetentionAndCushion: {
        title: 'Combined Cash-Flow Retention & Budget Cushion',
        score: combinedCashFlowScore,
        maxScore: 75,
        explanation: 'Savings rate and expense-to-income cushion represent two expressions of the same underlying net cash flow ratio (1 - expenses/income).',
      },
      longitudinalTrend: {
        title: 'Period-over-Period Trend Context',
        score: trendScore,
        maxScore: 25,
        isProvisional,
        explanation: trendExplanation,
      },
    },
    summary: `${displayLabel}: Score ${score}/100. ${savingsExplanation} ${expenseExplanation}`,
    disclaimer:
      'Informational rule-based Cash-Flow & Savings Indicator derived from active ledger records. Not a credit score, investment rating, or comprehensive measure of financial wellbeing.',
    dataCoverage: {
      hasIncome: totalIncome > 0,
      hasExpenses: totalExpenses > 0,
      hasHistory,
      totalTransactions: count,
      limitation,
    },
    generatedAt: new Date().toISOString(),
  };
}

async function getFinancialHealthScore(userId, period = '30d') {
  const overview = await getFinancialOverview(userId, { period });
  return overview.financialHealth;
}

// =============================================================================
// 10. Current Month-End Expense Projection (Calendar-Day Run-Rate)
// =============================================================================
async function getMonthEndProjection(userId, options = {}) {
  if (!userId || typeof userId !== 'number') {
    throw new Error('Valid integer userId is required to calculate month-end projection.');
  }

  const refDateStr = options.targetDate
    ? (parseDateInput(options.targetDate) || getIstTodayString(options.targetDate))
    : getIstTodayString(options.now);
  const parts = parseCalendarDateParts(refDateStr);
  const year = parts.year;
  const month = parts.month; // 1-12

  // Total calendar days in this specific month (handles leap years e.g. Feb 29 vs 28)
  const totalDaysInMonth = getDaysInCalendarMonth(year, month);

  // Elapsed days: capped at totalDaysInMonth, minimum 1 (on 1st of month, elapsed days = 1)
  const elapsedCalendarDays = Math.max(1, Math.min(parts.day, totalDaysInMonth));
  const remainingCalendarDays = Math.max(0, totalDaysInMonth - elapsedCalendarDays);

  const monthStartStr = `${year}-${String(month).padStart(2, '0')}-01`;
  const todayStr = refDateStr;
  const monthEndStr = `${year}-${String(month).padStart(2, '0')}-${String(totalDaysInMonth).padStart(2, '0')}`;

  // 1. Month-to-date actual expenses up to today (excludes future-dated transactions & neutral flows, NET of linked refunds)
  const actualQuery = `
    WITH ${LINKED_REFUNDS_CTE}
    SELECT
      (
        COALESCE((
          SELECT SUM(amount)
          FROM segregation
          WHERE user_id = $1
            AND COALESCE(excluded_from_totals, FALSE) = FALSE
            AND COALESCE(flow_type, 'expense') IN ('expense', 'bill')
            AND type IN ('additional_expense', 'fixed_expense', 'bill')
            AND date >= $2 AND date <= $3
        ), 0)
        -
        COALESCE((
          SELECT SUM(effective_refund_amount)
          FROM linked_refunds
          WHERE refund_date >= $2 AND refund_date <= $3
        ), 0)
      )::numeric AS actual_expense,
      COALESCE((
        SELECT COUNT(*)
        FROM segregation
        WHERE user_id = $1
          AND COALESCE(excluded_from_totals, FALSE) = FALSE
          AND COALESCE(flow_type, 'expense') IN ('expense', 'bill')
          AND type IN ('additional_expense', 'fixed_expense', 'bill')
          AND date >= $2 AND date <= $3
      ), 0)::int AS count;
  `;
  const actualRes = await pool.query(actualQuery, [userId, monthStartStr, todayStr]);
  const actualExpenseToDate = parseFloat(actualRes.rows[0]?.actual_expense) || 0;
  const actualTransactionCount = parseInt(actualRes.rows[0]?.count, 10) || 0;

  // 2. Scheduled/future commitments in the remainder of the month (exposed separately)
  let futureCommitments = { amount: 0, count: 0 };
  if (remainingCalendarDays > 0) {
    const futureQuery = `
      SELECT
        COALESCE(SUM(amount), 0)::numeric AS future_amount,
        COUNT(*)::int AS future_count
      FROM segregation
      WHERE user_id = $1
        AND COALESCE(excluded_from_totals, FALSE) = FALSE
        AND COALESCE(flow_type, 'expense') IN ('expense', 'bill')
        AND type IN ('additional_expense', 'fixed_expense', 'bill')
        AND date > $2 AND date <= $3;
    `;
    const futureRes = await pool.query(futureQuery, [userId, todayStr, monthEndStr]);
    futureCommitments = {
      amount: parseFloat(futureRes.rows[0]?.future_amount) || 0,
      count: parseInt(futureRes.rows[0]?.future_count, 10) || 0,
    };
  }

  // 3. Daily run-rate and extrapolation
  const dailyRunRate = actualExpenseToDate > 0
    ? Math.round((actualExpenseToDate / elapsedCalendarDays) * 100) / 100
    : 0;

  let projectedMonthEndExpense = 0;
  if (elapsedCalendarDays >= totalDaysInMonth) {
    projectedMonthEndExpense = actualExpenseToDate;
  } else {
    projectedMonthEndExpense = Math.round((dailyRunRate * totalDaysInMonth) * 100) / 100;
  }

  const remainingProjectedExpense = Math.max(
    0,
    Math.round((projectedMonthEndExpense - actualExpenseToDate) * 100) / 100
  );

  return {
    month: `${year}-${String(month).padStart(2, '0')}`,
    totalDaysInMonth,
    elapsedDays: elapsedCalendarDays,
    remainingDays: remainingCalendarDays,
    actualExpenseToDate,
    dailyRunRate,
    projectedMonthEndExpense,
    remainingProjectedExpense,
    futureCommitments,
    actualTransactionCount,
    isReliable: elapsedCalendarDays >= 3 && actualTransactionCount > 0,
    method: 'Linear calendar-day run-rate extrapolation',
    assumptions:
      'Assumes spending continues at the current daily average rate through the remainder of the calendar month. Excludes future-dated transactions from actual spending to date. This is an informational run-rate estimate, not a guaranteed financial forecast.',
    generatedAt: new Date().toISOString(),
  };
}

// =============================================================================
// 11. Explicit 50/30/20 Category Mappings & Recommendation Engine
// =============================================================================
// Note: Record types ('fixed_expense', 'additional_expense') MUST NOT be used alone
// to determine Needs vs Wants. Only explicit category labels are evaluated.
const NEEDS_CATEGORIES = new Set([
  'housing',
  'rent',
  'mortgage',
  'utilities',
  'electricity',
  'water',
  'gas',
  'groceries',
  'supermarket',
  'healthcare',
  'medical',
  'medicine',
  'pharmacy',
  'insurance',
  'education',
  'tuition',
  'school fees',
  'transportation',
  'commute',
  'fuel',
  'petrol',
  'diesel',
  'bills',
  'childcare',
  'emi',
  'loan repayment',
  'taxes',
]);

const WANTS_CATEGORIES = new Set([
  'food & dining',
  'dining',
  'dining out',
  'restaurants',
  'restaurant',
  'cafes',
  'cafe',
  'entertainment',
  'movies',
  'shopping',
  'clothing',
  'electronics',
  'gadgets',
  'travel',
  'vacation',
  'leisure',
  'subscriptions',
  'subscription',
  'ott',
  'streaming',
  'hobbies',
  'hobby',
  'gaming',
  'personal care',
  'salon',
  'spa',
  'gifts',
  'gift',
  'luxury',
  'bars',
  'pubs',
  'nightlife',
]);

function calculateBudgetRecommendationsFromMetrics({ summary, categoryAnalysis }) {
  const verifiedIncome = summary?.totalIncome || 0;
  const totalExpenses = summary?.totalExpenses || 0;
  const categories = categoryAnalysis?.categories || [];

  // 50% Needs, 30% Wants, 20% Savings
  const needsTarget = Math.round(verifiedIncome * 0.50 * 100) / 100;
  const wantsTarget = Math.round(verifiedIncome * 0.30 * 100) / 100;
  const savingsTarget = Math.round(verifiedIncome * 0.20 * 100) / 100;

  let actualNeeds = 0;
  let actualWants = 0;
  let unclassifiedSpending = 0;

  const needsBreakdown = [];
  const wantsBreakdown = [];
  const unclassifiedCategories = [];

  for (const cat of categories) {
    const rawName = (cat.category || '').trim();
    const normalized = rawName.toLowerCase();
    const amount = Number(cat.amount) || 0;
    const count = cat.count || 0;

    if (NEEDS_CATEGORIES.has(normalized)) {
      actualNeeds += amount;
      needsBreakdown.push({ category: rawName, amount, count });
    } else if (WANTS_CATEGORIES.has(normalized)) {
      actualWants += amount;
      wantsBreakdown.push({ category: rawName, amount, count });
    } else {
      unclassifiedSpending += amount;
      unclassifiedCategories.push({ category: rawName, amount, count });
    }
  }

  actualNeeds = Math.round(actualNeeds * 100) / 100;
  actualWants = Math.round(actualWants * 100) / 100;
  unclassifiedSpending = Math.round(unclassifiedSpending * 100) / 100;

  const actualSavings = Math.round((verifiedIncome - totalExpenses) * 100) / 100;

  const needsVariance = Math.round((actualNeeds - needsTarget) * 100) / 100;
  const wantsVariance = Math.round((actualWants - wantsTarget) * 100) / 100;
  const savingsVariance = Math.round((actualSavings - savingsTarget) * 100) / 100;

  const totalClassified = Math.round((actualNeeds + actualWants) * 100) / 100;
  const classificationCoveragePct = totalExpenses > 0
    ? Math.round(((totalClassified / totalExpenses) * 100) * 10) / 10
    : 100;

  // Advisory recommendations
  const recommendations = [];

  if (verifiedIncome === 0) {
    recommendations.push(
      'Zero income recorded in this period. The 50/30/20 guideline requires verified income to establish target allocations.'
    );
  } else {
    if (actualNeeds > needsTarget) {
      recommendations.push(
        `Essential expenses (₹${actualNeeds.toLocaleString('en-IN')}) exceed the 50% target (₹${needsTarget.toLocaleString('en-IN')}) by ₹${needsVariance.toLocaleString('en-IN')}. Look for potential optimizations in fixed recurring utilities or groceries.`
      );
    } else {
      recommendations.push(
        `Essential needs spending (₹${actualNeeds.toLocaleString('en-IN')}) is within the 50% target (₹${needsTarget.toLocaleString('en-IN')}).`
      );
    }

    if (actualWants > wantsTarget) {
      recommendations.push(
        `Discretionary spending (₹${actualWants.toLocaleString('en-IN')}) exceeds the 30% target by ₹${wantsVariance.toLocaleString('en-IN')}. Review non-essential dining, shopping, or entertainment.`
      );
    } else {
      recommendations.push(
        `Discretionary wants spending (₹${actualWants.toLocaleString('en-IN')}) is well-managed within the 30% target (₹${wantsTarget.toLocaleString('en-IN')}).`
      );
    }

    if (actualSavings >= savingsTarget) {
      recommendations.push(
        `Great discipline! Net savings (₹${actualSavings.toLocaleString('en-IN')}) meets or exceeds the 20% target (₹${savingsTarget.toLocaleString('en-IN')}).`
      );
    } else if (actualSavings < 0) {
      recommendations.push(
        `Deficit cash flow detected (negative savings of ₹${Math.abs(actualSavings).toLocaleString('en-IN')}). Prioritize balancing total expenditure with incoming cash flow.`
      );
    } else {
      recommendations.push(
        `Net savings (₹${actualSavings.toLocaleString('en-IN')}) is below the 20% savings target (₹${savingsTarget.toLocaleString('en-IN')}). Aim to retain at least ₹${Math.abs(savingsVariance).toLocaleString('en-IN')} more.`
      );
    }
  }

  if (unclassifiedSpending > 0) {
    recommendations.push(
      `₹${unclassifiedSpending.toLocaleString('en-IN')} across ${unclassifiedCategories.length} categories could not be classified into Needs or Wants based on standard category labels.`
    );
  }

  return {
    verifiedIncomeBasis: verifiedIncome,
    totalExpenses,
    framework: '50/30/20 Rule-Based Advisory Framework',
    allocations: {
      needs: {
        targetPercentage: 50,
        targetAmount: needsTarget,
        actualAmount: actualNeeds,
        variance: needsVariance,
        status: actualNeeds > needsTarget ? 'over_budget' : 'within_budget',
        categories: needsBreakdown,
      },
      wants: {
        targetPercentage: 30,
        targetAmount: wantsTarget,
        actualAmount: actualWants,
        variance: wantsVariance,
        status: actualWants > wantsTarget ? 'over_budget' : 'within_budget',
        categories: wantsBreakdown,
      },
      savings: {
        targetPercentage: 20,
        targetAmount: savingsTarget,
        actualAmount: actualSavings,
        variance: savingsVariance,
        status: actualSavings >= savingsTarget ? 'target_achieved' : 'below_target',
      },
    },
    unclassified: {
      amount: unclassifiedSpending,
      categories: unclassifiedCategories,
      explanation:
        'Categories not matching verified Needs or Wants dictionaries are preserved as unclassified. STS Fintech does not guess unverified classifications.',
    },
    classificationCoverage: {
      classifiedAmount: totalClassified,
      totalExpenses,
      coveragePercentage: classificationCoveragePct,
    },
    recommendations,
    disclaimer:
      'The 50/30/20 framework is an informational budgeting guideline and may not suit every financial situation. STS Fintech does not automatically modify user budgets or transfer funds.',
    generatedAt: new Date().toISOString(),
  };
}

async function getBudgetRecommendations(userId, period = '30d') {
  const overview = await getFinancialOverview(userId, { period });
  return overview.budgetRecommendations;
}

const { detectRecurringExpenses } = require('./recurringExpense.service');

module.exports = {
  getIncomeSummary,
  getExpenseSummary,
  getSavingsSummary,
  getDailySpending,
  getSpendingByCategory,
  getTopSpendingCategories,
  getMonthlyComparison,
  getMonthlyHistory,
  getYearlyComparison,
  getSpendingInsights: generateStatisticalInsights,
  getFinancialOverview,
  getFinancialHealthScore,
  getMonthEndProjection,
  getBudgetRecommendations,
  getRecurringExpenses: detectRecurringExpenses,
  calculateHealthScoreFromMetrics,
  calculateBudgetRecommendationsFromMetrics,
};
