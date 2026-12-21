import { NotFoundError } from '../../core/index.ts';
import type { RouteDef } from '../http.ts';

const one = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);

/** Where NEXORA Core delivers plan changes. The body reaches the handler as raw text: the signature covers its bytes. */
export const ORG_PLAN_URL = '/api/internal/org-plan';

/** The plan and usage view, and the receiver for plans from NEXORA Core. Nothing is sold here. */
export function billingRoutes(): RouteDef[] {
  return [
    {
      method: 'GET',
      url: '/v1/billing',
      summary: 'Current plan, monthly workflow usage, and where to change the plan',
      tag: 'Billing',
      handler: ({ app, principal }) => ({
        ...app.billing.snapshot(principal.tenant),
        ...(app.config.nexoraSignIn ? { signInUrl: app.config.nexoraSignIn.url } : {}),
      }),
    },
    {
      method: 'POST',
      url: ORG_PLAN_URL,
      summary: "Signed delivery of an organisation's plan from NEXORA Core",
      tag: 'Billing',
      public: true,
      limit: 'webhook',
      handler: ({ app, req, body }) => {
        if (!app.corePlans) throw new NotFoundError('Not found');
        const status = app.corePlans.receive(typeof body === 'string' ? body : '', {
          timestamp: one(req.headers['x-nexora-timestamp']),
          signature: one(req.headers['x-nexora-signature']),
        });
        return { status };
      },
    },
  ];
}
