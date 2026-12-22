import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CorePlans, PULL_PATH } from '../../billing/core-plans.ts';
import { type Api, makeApi, yamlWf } from '../helpers/api.ts';
import { NEXORA_ENV, nexoraUser, now, ORG, pushPlan, SYNC_SECRET } from '../helpers/nexora.ts';

const PASSWORD = 'a-long-enough-passphrase';
const hello = (name: string) =>
  yamlWf(name, [{ id: 'a', type: 'capability', uses: 'util-echo@^1', with: { value: 'x' } }]);

async function withApi(fn: (api: Api) => Promise<void>, env: Record<string, string> = {}) {
  const api = await makeApi({ env: { ...NEXORA_ENV, OMNIFLOW_SIGNUP: 'true', ...env } });
  try {
    await fn(api);
  } finally {
    await api.stop();
  }
}
type Call = Awaited<ReturnType<typeof nexoraUser>>;
const planOf = async (call: Call) => (await call('GET', '/v1/billing')).body.plan.id as string;

/** A CorePlans whose pulls are answered by `answer`, recording what was asked. */
function puller(api: Api, answer: () => Response | Promise<Response>) {
  const asked: { url: string; headers: Record<string, string> }[] = [];
  const plans = new CorePlans(api.app.state, {
    secret: SYNC_SECRET,
    apiUrl: 'https://api.example.com/',
    fetch: (async (url: string, init: { headers: Record<string, string> }) => {
      asked.push({ url, headers: init.headers });
      return answer();
    }) as unknown as typeof fetch,
  });
  return { plans, asked };
}
const listing = (entitlements: unknown) => () => Response.json({ entitlements });

describe('plans pushed by NEXORA Core', () => {
  it("puts the organisation's workspace on the plan it bought, and back on Free when it ends", () =>
    withApi(async (api) => {
      const call = await nexoraUser(api);
      expect((await call('GET', '/v1/billing')).body).toMatchObject({
        metered: true,
        linked: true,
        plan: { id: 'free' },
      });

      const push = await pushPlan(api, { as_of: now() - 10 });
      expect(push.status, push.text).toBe(200);
      expect(push.body).toEqual({ status: 'applied' });
      expect((await call('GET', '/v1/billing')).body).toMatchObject({
        plan: { id: 'pro' },
        usage: { limit: 500 },
        currentPeriodEnd: '2030-01-01T00:00:00.000Z',
        manageUrl: 'https://console.onenexora.com/billing',
      });
      expect((await pushPlan(api, { plan_id: 'free', current_period_end: null })).body.status).toBe('applied');
      expect(await planOf(call)).toBe('free');
      const changes = api.app.state.events.list({ tenant: `nx_${ORG}`, types: ['billing.plan-changed'] });
      expect(changes.map((e) => e.data.plan).sort()).toEqual(['free', 'pro']);
    }));

  it('keeps a plan bought before the first sign-in, and applies it then', () =>
    withApi(async (api) => {
      expect((await pushPlan(api, { plan_id: 'team', complimentary: true })).body.status).toBe('pending');
      const call = await nexoraUser(api);
      expect((await call('GET', '/v1/billing')).body).toMatchObject({ plan: { id: 'team' }, complimentary: true });
    }));

  it('ignores an update older than the one already applied', () =>
    withApi(async (api) => {
      const call = await nexoraUser(api);
      await pushPlan(api, { plan_id: 'team', as_of: now() });
      expect((await pushPlan(api, { plan_id: 'free', as_of: now() - 60 })).body.status).toBe('stale');
      expect(await planOf(call)).toBe('team');
    }));

  it('refuses a wrong secret, an old timestamp, a changed body and a malformed update', () =>
    withApi(async (api) => {
      const call = await nexoraUser(api);
      expect((await pushPlan(api, {}, { secret: 'another-secret-that-is-long-enough-1' })).status).toBe(401);
      expect((await pushPlan(api, {}, { timestamp: now() - 301 })).status).toBe(401);
      expect((await pushPlan(api, {}, { tamper: '{"plan_id":"team"}' })).status).toBe(401);
      expect((await api.anon.post('/api/internal/org-plan', {})).status).toBe(401);
      for (const bad of [
        { plan_id: 'enterprise' },
        { product: 'cspm' },
        { clerk_org_id: 'nope' },
        { as_of: 'soon' },
        { as_of: null },
        { complimentary: 'yes' },
        { current_period_end: -1 },
      ])
        expect((await pushPlan(api, bad)).status, JSON.stringify(bad)).toBe(400);
      expect(await planOf(call)).toBe('free');
    }));

  it('does not exist without a sync secret, and the Stripe routes are gone', async () => {
    const api = await makeApi({ env: { OMNIFLOW_BILLING_ENABLED: 'true' } });
    try {
      expect((await pushPlan(api)).status).toBe(404);
      const admin = await api.login();
      for (const path of ['checkout', 'portal', 'webhook'])
        expect((await admin.post(`/v1/billing/${path}`, {})).status).toBe(404);
    } finally {
      await api.stop();
    }
  });
});

describe('plans pulled from NEXORA Core', () => {
  it('signs the request, applies the list, and frees an organisation that is no longer on it', () =>
    withApi(async (api) => {
      const call = await nexoraUser(api);
      const other = 'org_3AnotherOrganisation';
      await pushPlan(api, { clerk_org_id: other, plan_id: 'team', as_of: now() - 60 });
      const { plans, asked } = puller(api, listing([{ org_id: ORG, product: 'omniflow', plan_id: 'pro' }]));
      expect(await plans.sync()).toEqual({ applied: 1, pending: 0, stale: 0, freed: 1, skipped: 0 });
      expect(await planOf(call)).toBe('pro');
      expect(api.app.state.nexora.getCorePlan(other)?.plan).toBe('free');

      expect(asked[0]!.url).toBe(`https://api.example.com${PULL_PATH}`);
      const ts = asked[0]!.headers['x-nexora-timestamp'];
      expect(asked[0]!.headers['x-nexora-signature']).toBe(
        createHmac('sha256', SYNC_SECRET).update(`${ts}.GET ${PULL_PATH}`).digest('hex'),
      );
    }));

  it('keeps the last plan when Core is down, refuses, or answers nonsense', () =>
    withApi(async (api) => {
      const call = await nexoraUser(api);
      await pushPlan(api, { as_of: now() - 60 });
      for (const answer of [
        () => Promise.reject(new Error('down')),
        () => new Response('', { status: 404 }),
        () => new Response('<html>'),
        listing('none'),
      ])
        expect(await puller(api, answer).plans.sync()).toBeUndefined();
      expect(await planOf(call)).toBe('pro');
    }));

  it('ignores a late update older than the pull that confirmed Free', () =>
    withApi(async (api) => {
      const call = await nexoraUser(api);
      await pushPlan(api, { plan_id: 'free', as_of: now() - 120 });
      await puller(api, listing([])).plans.sync();
      await pushPlan(api, { as_of: now() - 60 });
      expect(await planOf(call)).toBe('free');
    }));

  it('frees nobody over a list with an entry it cannot identify', () =>
    withApi(async (api) => {
      const call = await nexoraUser(api);
      await pushPlan(api, { as_of: now() - 60 });
      expect(await puller(api, listing([null])).plans.sync()).toMatchObject({ skipped: 1, freed: 0 });
      expect(await planOf(call)).toBe('pro');
    }));

  it('does not free an organisation listed with a plan this version does not know', () =>
    withApi(async (api) => {
      const call = await nexoraUser(api);
      await pushPlan(api, { as_of: now() - 60 });
      const { plans } = puller(api, listing([{ org_id: ORG, plan_id: 'galaxy' }, null]));
      expect(await plans.sync()).toMatchObject({ skipped: 2, freed: 0 });
      expect(await planOf(call)).toBe('pro');
    }));
});

describe('the run quota', () => {
  it('stops customers at their limit until they upgrade, but never the operator', () =>
    withApi(async (api) => {
      const call = await nexoraUser(api);
      expect((await call('POST', '/v1/workflows', { manifest: hello('quota-flow') })).status).toBeLessThan(300);
      const at = new Date().toISOString();
      for (let i = 0; i < 25; i++)
        api.app.state.db.run(
          `INSERT INTO runs (id, tenant_id, workflow_name, workflow_version, plan_hash, status, environment, trigger_type,
             inputs, seed, context_now, requested_by, created_at)
           VALUES (?, ?, 'quota-flow', '1.0.0', 'h', 'succeeded', 'production', 'manual', '{}', 's', ?, 'u', ?)`,
          [`run_q${i}`, `nx_${ORG}`, at, at],
        );
      const blocked = await call('POST', '/v1/workflows/quota-flow/run', { inputs: {} });
      expect(blocked.status).toBe(429);
      expect(blocked.body.error.code).toBe('ENTITLEMENT_EXCEEDED');
      await pushPlan(api);
      expect((await call('POST', '/v1/workflows/quota-flow/run', { inputs: {} })).status).toBe(202);

      const admin = await api.login();
      expect((await admin.get('/v1/billing')).body.metered).toBe(false);
      expect((await admin.post('/v1/workflows', { manifest: hello('ops-flow') })).status).toBeLessThan(300);
      expect((await admin.post('/v1/workflows/ops-flow/run', { inputs: {} })).status).toBe(202);
    }));

  it('keeps an email sign-up workspace on Free and points it to NEXORA', () =>
    withApi(async (api) => {
      const res = await api.anon.post('/v1/auth/signup', { email: 'solo@example.com', password: PASSWORD });
      expect(res.status, res.text).toBe(200);
      const client = await api.login('solo@example.com', PASSWORD);
      expect((await client.get('/v1/billing')).body).toMatchObject({
        metered: true,
        linked: false,
        plan: { id: 'free' },
        signInUrl: 'https://account.onenexora.com/sso/omniflow',
      });
    }));
});
