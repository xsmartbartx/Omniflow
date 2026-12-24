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
export const setCookies = (res: { headers: Record<string, unknown> }) =>
  [res.headers['set-cookie'] ?? []].flat().map(String);

/** A browser starts a sign-in: the state it was given, and the cookie it now holds. */
export async function startSignIn(api: Api) {
  const res = await api.anon.get('/v1/auth/nexora');
  const state = new URL(String(res.headers.location)).searchParams.get('state')!;
  return { res, state, cookie: setCookies(res)[0]!.split(';')[0]! };
}
export const finishSignIn = (api: Api, token: string, state: string, cookie?: string) =>
  api.anon.request('GET', `/v1/auth/nexora?token=${encodeURIComponent(token)}&state=${encodeURIComponent(state)}`, {
    headers: cookie ? { cookie } : {},
  });

/** The whole way: start here, come back from NEXORA with a link that carries the same state. */
export async function openLink(api: Api, link: string | ((state: string) => string)) {
  const { state, cookie } = await startSignIn(api);
  return finishSignIn(api, typeof link === 'string' ? link : link(state), state, cookie);
}

/**
 * Sign in through NEXORA and return calls made with that session. Accepts the terms like anyone who goes on to use the
 * workspace, unless `acceptTerms` is false.
 */
export async function nexoraUser(api: Api, claims: Record<string, unknown> = {}, { acceptTerms = true } = {}) {
  const res = await openLink(api, (state) => ssoToken({ state, ...claims }));
  if (res.headers.location !== '/#/dashboard') throw new Error(`sign-in refused: ${res.headers.location}`);
  const cookie = setCookies(res)
    .find((c) => c.startsWith('omf_session='))!
    .split(';')[0]!;
  const call = (method: string, url: string, body?: unknown) =>
    api.anon.request(method, url, {
      headers: { cookie, ...(method !== 'GET' ? { 'x-requested-with': 'omniflow' } : {}) },
      ...(body !== undefined ? { body } : {}),
    });
  if (acceptTerms) {
    const terms = (await call('GET', '/v1/auth/me')).body.termsToAccept;
    if (terms) {
      const ok = await call('POST', '/v1/auth/accept-terms', { acceptTerms: true, version: terms.version });
      if (ok.status !== 200) throw new Error(`accepting the terms failed: ${ok.status} ${ok.text}`);
    }
  }
  return call;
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
