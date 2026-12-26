/**
 * Canonical STS FINTECH subscription plan pricing and tier configuration.
 * Matches frontend SubscriptionPlansView.jsx:
 *   - Student Plan: ₹59 / month
 *   - Single Plan (Man / Woman): ₹149 / month
 *   - Family Plan: ₹239 / month (popular / default tier)
 */

const SUBSCRIPTION_PLANS = Object.freeze({
  student: Object.freeze({
    id: 'student',
    name: 'Student Plan',
    badgeLabel: 'STUDENT PLAN',
    subtitle: 'For verified students & learners',
    priceInr: 59,
    priceDisplay: '₹59',
    billingCycle: 'monthly',
    periodLabel: '/ month',
    popular: false,
  }),
  single: Object.freeze({
    id: 'single',
    name: 'Single Plan (Man / Woman)',
    badgeLabel: 'SINGLE PLAN',
    subtitle: 'For individual users, single men & women',
    priceInr: 149,
    priceDisplay: '₹149',
    billingCycle: 'monthly',
    periodLabel: '/ month',
    popular: false,
  }),
  family: Object.freeze({
    id: 'family',
    name: 'Family Plan',
    badgeLabel: 'FAMILY PLAN',
    subtitle: 'For households, couples & joint family accounts',
    priceInr: 239,
    priceDisplay: '₹239',
    billingCycle: 'monthly',
    periodLabel: '/ month',
    popular: true,
  }),
});

const SUBSCRIPTION_PLAN_PRICES = Object.freeze({
  student: 59,
  single: 149,
  family: 239,
});

function normalizeSubscriptionPlanId(rawPlan) {
  const s = String(rawPlan || '').trim().toLowerCase();
  if (!s) return 'family';
  if (s.includes('student') || s.includes('silver')) return 'student';
  if (s.includes('family') || s.includes('elite')) return 'family';
  if (s.includes('single') || s.includes('gold')) return 'single';
  return null;
}

function isValidSubscriptionPlan(rawPlan) {
  return normalizeSubscriptionPlanId(rawPlan) !== null;
}

function getSubscriptionPlan(rawPlan) {
  const id = normalizeSubscriptionPlanId(rawPlan);
  return id ? SUBSCRIPTION_PLANS[id] : null;
}

module.exports = {
  SUBSCRIPTION_PLANS,
  SUBSCRIPTION_PLAN_PRICES,
  normalizeSubscriptionPlanId,
  isValidSubscriptionPlan,
  getSubscriptionPlan,
};
