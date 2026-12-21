import { createHmac, randomUUID } from 'node:crypto';
import type { Api } from './api.ts';

export const SYNC_SECRET = 'sync-secret-for-tests-only-0123456789';
export const SSO_SECRET = 'sso-secret-for-tests-only-01234567890';
export const NEXORA_ENV = { NEXORA_SYNC_SECRET: SYNC_SECRET, OMNIFLOW_NEXORA_SSO_SECRET: SSO_SECRET };
export const ORG = 'org_3TestOrganisation01';
export const now = () => Math.floor(Date.now() / 1000);

/** A sign-in token the way account.onenexora.com makes it (NEXORA apps/account product-handoff.ts). */
export function ssoToken(claims: Record<string, unknown> = {}, secret = SSO_SECRET, header: object = { alg: 'HS256' }) {
  const part = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const body = {
    sub: 'user_1',
    email: 'ann@example.com',
    name: 'Ann',
    org: ORG,
    orgName: 'Acme',
    role: 'admin',
    aud: 'omniflow',
    iss: 'https://account.onenexora.com',
    jti: randomUUID(),
    iat: now(),
    exp: now() + 120,
    ...claims,
  };
  const signed = `${part(header)}.${part(body)}`;
  return `${signed}.${createHmac('sha256', secret).update(signed).digest('base64url')}`;
}
export const openLink = (api: Api, token: string) => api.anon.get(`/v1/auth/nexora?token=${encodeURIComponent(token)}`);

/** Sign in through NEXORA and return calls made with that session. */
export async function nexoraUser(api: Api, claims: Record<string, unknown> = {}) {
  const res = await openLink(api, ssoToken(claims));
  if (res.headers.location !== '/#/dashboard') throw new Error(`sign-in refused: ${res.headers.location}`);
  const cookie = String(res.headers['set-cookie']).split(';')[0]!;
  return (method: string, url: string, body?: unknown) =>
    api.anon.request(method, url, {
      headers: { cookie, ...(method !== 'GET' ? { 'x-requested-with': 'omniflow' } : {}) },
      ...(body !== undefined ? { body } : {}),
    });
}

/** A plan push the way NEXORA Core sends it (NEXORA packages/billing product-sync.ts). */
export function pushPlan(
  api: Api,
  update: Record<string, unknown> = {},
  o: { secret?: string; timestamp?: number; tamper?: string } = {},
) {
  const body = JSON.stringify({
    clerk_org_id: ORG,
    product: 'omniflow',
    plan_id: 'pro',
    as_of: now(),
    current_period_end: 1893456000,
    complimentary: false,
    ...update,
  });
  const ts = o.timestamp ?? now();
  return api.anon.request('POST', '/api/internal/org-plan', {
    raw: o.tamper ?? body,
    headers: {
      'x-nexora-timestamp': String(ts),
      'x-nexora-signature': createHmac('sha256', o.secret ?? SYNC_SECRET)
        .update(`${ts}.${body}`)
        .digest('hex'),
    },
  });
}
