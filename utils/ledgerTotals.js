'use strict';

/**
 * Shared SQL CTE for NET refund calculation against `segregation`.
 *
 * Rules:
 * - Only linked refunds (`flow_type = 'refund'` AND `refund_of_segregation_id` pointing
 *   to an expense/bill row belonging to the same user) reduce spending.
 * - Cumulative refunds for a given purchase are capped at the original purchase amount.
 * - Reduction applies in the month/date of the refund (`refund_date`) and in the
 *   category (`target_category`) and nature (`target_flow_nature`) of the purchase it reverses.
 * - Refunds are never counted as income and never double-counted.
 */
const LINKED_REFUNDS_CTE = `
  linked_refunds AS (
    SELECT
      r.id AS refund_id,
      r.date AS refund_date,
      COALESCE(NULLIF(TRIM(orig.category), ''), NULLIF(TRIM(r.category), ''), 'Uncategorized') AS target_category,
      COALESCE(orig.flow_nature, 'additional') AS target_flow_nature,
      LEAST(
        r.amount,
        GREATEST(
          0::numeric,
          orig.amount - COALESCE(
            SUM(r.amount) OVER (
              PARTITION BY r.refund_of_segregation_id
              ORDER BY r.date ASC, r.id ASC
              ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
            ),
            0::numeric
          )
        )
      ) AS effective_refund_amount
    FROM segregation r
    INNER JOIN segregation orig
      ON orig.id = r.refund_of_segregation_id
     AND orig.user_id = r.user_id
    WHERE r.user_id = $1
      AND r.flow_type = 'refund'
      AND COALESCE(orig.excluded_from_totals, FALSE) = FALSE
      AND COALESCE(orig.flow_type, 'expense') IN ('expense', 'bill')
      AND orig.type IN ('additional_expense', 'fixed_expense', 'bill')
  )
`;

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

module.exports = {
  LINKED_REFUNDS_CTE,
  round2,
};
