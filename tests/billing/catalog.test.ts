import { describe, expect, it } from 'vitest';
import { BILLING_PLANS, isPlanId } from '../../billing/catalog.ts';

describe('billing plan ladder', () => {
  it("matches NEXORA Core's omniflow catalog: 25 free runs, 500 on Pro, 2,500 on Team", () => {
    expect(Object.values(BILLING_PLANS).map((p) => [p.id, p.monthlyUsd, p.monthlyRunLimit])).toEqual([
      ['free', 0, 25],
      ['pro', 19, 500],
      ['team', 49, 2500],
    ]);
  });

  it('knows only its own plan ids', () => {
    expect(['free', 'pro', 'team'].every(isPlanId)).toBe(true);
    expect(['enterprise', 'toString', '', null, 1].some(isPlanId)).toBe(false);
  });
});
