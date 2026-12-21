/** Plan ladder as shown and enforced here. Prices are sold by NEXORA Core; these labels mirror its catalog. */
export const BILLING_PLANS = {
  free: {
    id: 'free',
    name: 'Free',
    monthlyUsd: 0,
    monthlyRunLimit: 25,
    priceLabel: '$0',
    summary: 'Evaluate OmniFlow with a small production-like workload.',
    features: ['25 workflow runs per calendar month', 'Core workflow engine', 'Audit trail'],
  },
  pro: {
    id: 'pro',
    name: 'Pro',
    monthlyUsd: 19,
    monthlyRunLimit: 500,
    priceLabel: '$19 / month',
    summary: 'For an individual or small team running workflows regularly.',
    features: [
      '500 workflow runs per calendar month',
      'All workflow authoring features',
      'Billing in the NEXORA Console',
    ],
  },
  team: {
    id: 'team',
    name: 'Team',
    monthlyUsd: 49,
    monthlyRunLimit: 2500,
    priceLabel: '$49 / month',
    summary: 'Higher usage limits for teams with active automation workloads.',
    features: ['2,500 workflow runs per calendar month', 'All Pro features', 'Higher shared workspace capacity'],
  },
} as const;

export type PlanId = keyof typeof BILLING_PLANS;

export function isPlanId(value: unknown): value is PlanId {
  return typeof value === 'string' && Object.hasOwn(BILLING_PLANS, value);
}
