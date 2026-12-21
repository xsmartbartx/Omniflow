import { type Clock, EntitlementError, systemClock } from '../core/index.ts';
import type { State } from '../state/index.ts';
import { BILLING_PLANS, isPlanId, type PlanId } from './catalog.ts';

export interface BillingConfig {
  /** Enforce plan quotas. On when NEXORA_SYNC_SECRET is set or OMNIFLOW_BILLING_ENABLED=true. */
  enabled: boolean;
  /** Shared with NEXORA Core (its OMNIFLOW_SYNC_SECRET). Without it no plan arrives and everyone is on Free. */
  syncSecret?: string;
  /** NEXORA Core's API, for the scheduled pull. */
  coreUrl: string;
  /** NEXORA Console, where plans are bought, changed and cancelled. */
  consoleUrl: string;
  syncMinutes: number;
}

/**
 * Plan quotas for customer workspaces. NEXORA Core decides the plan (see core-plans.ts); OmniFlow counts runs and
 * enforces the limit. A workspace that is not a NEXORA organisation's is on Free; there is no other way to pay.
 */
export class BillingService {
  private readonly state: State;
  private readonly config: BillingConfig;
  private readonly clock: Clock;

  constructor(state: State, config: BillingConfig, clock: Clock = systemClock) {
    this.state = state;
    this.config = config;
    this.clock = clock;
  }

  /** AdmissionGate contract consumed by RunService. Dry runs never pass through it. */
  readonly gate = {
    check: (tenant: string): void => {
      // The operator's own workspace is not a customer; only tenants made by sign-up or NEXORA sign-in are on a plan.
      if (tenant === 'default') return;
      const view = this.snapshot(tenant);
      if (view.usage.used >= view.usage.limit) {
        throw new EntitlementError(
          'ENTITLEMENT_EXCEEDED',
          `The ${view.plan.name} plan has used its ${view.usage.limit} workflow runs for this calendar month. Upgrade in the NEXORA Console to continue.`,
          { plan: view.plan.id, limit: view.usage.limit, used: view.usage.used, resetsAt: view.usage.period.end },
        );
      }
    },
    admitted: (_run: unknown): void => {
      // Usage is derived from the durable runs table, so there is no second counter to drift.
    },
  };

  /** Current plan and calendar-month usage, always scoped to the authenticated tenant. */
  snapshot(tenant: string) {
    const org = this.state.nexora.getOrgByTenant(tenant);
    const stored = org ? this.state.nexora.getCorePlan(org.orgId) : undefined;
    const planId: PlanId = isPlanId(stored?.plan) ? stored.plan : 'free';
    const plan = BILLING_PLANS[planId];
    const now = this.clock.now();
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    const used = this.state.nexora.runsInMonth(tenant, now);
    return {
      enabled: this.config.enabled,
      /** False for the operator's own workspace, which has no quota. */
      metered: this.config.enabled && tenant !== 'default',
      /** Whether this workspace belongs to a NEXORA organisation, the only kind that can be on a paid plan. */
      linked: org !== undefined,
      plan: { ...plan },
      complimentary: stored?.complimentary ?? false,
      currentPeriodEnd: stored?.currentPeriodEnd ? new Date(stored.currentPeriodEnd * 1000).toISOString() : null,
      manageUrl: `${this.config.consoleUrl}/billing`,
      usage: {
        used,
        limit: plan.monthlyRunLimit,
        remaining: Math.max(0, plan.monthlyRunLimit - used),
        period: { start: start.toISOString(), end: end.toISOString() },
      },
      plans: Object.values(BILLING_PLANS).map((p) => ({ ...p, current: p.id === planId })),
    };
  }
}
