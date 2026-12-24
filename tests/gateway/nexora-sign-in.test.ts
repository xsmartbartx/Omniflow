import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, type Api, makeApi } from '../helpers/api.ts';
import {
  finishSignIn,
  NEXORA_ENV,
  nexoraUser,
  now,
  ORG,
  openLink,
  setCookies,
  ssoToken,
  startSignIn,
} from '../helpers/nexora.ts';

type Link = (state: string) => string;
const linkWith =
  (claims: Record<string, unknown> = {}, ...rest: [secret?: string, header?: object]): Link =>
  (state) =>
    ssoToken({ state, ...claims }, ...rest);
const CLEARED = /^__Host-omf_nexora_state=; Path=\/; HttpOnly; SameSite=Lax; Max-Age=0; Secure$/;

let api: Api;
beforeAll(async () => {
  api = await makeApi({ env: { ...NEXORA_ENV, OMNIFLOW_PUBLIC_URL: 'https://omniflow.example.com' } });
});
afterAll(() => api.stop());

describe('Continue with NEXORA', () => {
  it("opens the organisation's own workspace, shared by its members, with their NEXORA role", async () => {
    expect((await api.anon.get('/v1/info')).body.nexoraSignInUrl).toBe('https://account.onenexora.com/sso/omniflow');
    const res = await openLink(api, linkWith());
    expect(res.status).toBe(303);
    expect(setCookies(res)).toEqual([
      expect.stringMatching(CLEARED),
      expect.stringMatching(/^omf_session=.*HttpOnly; SameSite=Strict; .*Secure/),
    ]);
    const ann = (await (await nexoraUser(api))('GET', '/v1/auth/me')).body;
    expect(ann.principal).toMatchObject({ tenant: `nx_${ORG}`, roles: ['admin', 'approver'] });
    expect(ann.user).toMatchObject({ email: 'ann@example.com', name: 'Ann', hasPassword: false });
    expect(api.app.state.identity.getTenant(`nx_${ORG}`)?.name).toBe('Acme');

    const bob = await nexoraUser(api, { sub: 'user_2', email: 'bob@example.com', role: 'viewer' });
    expect((await bob('GET', '/v1/auth/me')).body.principal).toMatchObject({ tenant: `nx_${ORG}`, roles: ['viewer'] });
    const elsewhere = await nexoraUser(api, { org: 'org_3SomewhereElse000' });
    expect((await elsewhere('GET', '/v1/auth/me')).body.principal.tenant).toBe('nx_org_3SomewhereElse000');
  });

  it('keeps roles granted in OmniFlow until the NEXORA role changes', async () => {
    const claims = { sub: 'user_3', email: 'cy@example.com', role: 'viewer' };
    const id = (await (await nexoraUser(api, claims))('GET', '/v1/auth/me')).body.user.id;
    api.app.state.identity.updateUser(id, { roles: ['author'] });
    const roles = async (role: string) =>
      (await (await nexoraUser(api, { ...claims, role }))('GET', '/v1/auth/me')).body.principal.roles;
    expect(await roles('viewer')).toEqual(['author']);
    expect(await roles('admin')).toEqual(['admin', 'approver']);
    expect(await roles('viewer')).toEqual(['viewer']);
  });

  it('never joins a password account with the same email, and leaves its password sign-in working', async () => {
    const me = (await (await nexoraUser(api, { sub: 'user_owner', email: ADMIN.email }))('GET', '/v1/auth/me')).body;
    expect(me.principal.tenant).toBe(`nx_${ORG}`);
    const local = await api.login();
    expect((await local.get('/v1/auth/me')).body.principal.tenant).toBe('default');
  });

  it('refuses a forged, foreign, expired, too long-lived or malformed link, and one already used', async () => {
    const error = async (token: Link) => {
      const res = await openLink(api, token);
      expect(setCookies(res)).toEqual([expect.stringMatching(CLEARED)]);
      return res.headers.location;
    };
    const bad: Link[] = [
      () => 'x.y.z',
      () => 'nothing',
      linkWith({}, 'another-secret-that-is-long-enough-1'),
      linkWith({}, undefined, { alg: 'none' }),
      linkWith({ aud: 'prism' }),
      linkWith({ exp: now() - 1 }),
      linkWith({ exp: now() + 3600 }),
      linkWith({ iat: now() + 600 }),
      linkWith({ email: 'not-an-email' }),
      linkWith({ org: 'default' }),
      linkWith({ org: undefined }),
      linkWith({ jti: undefined }),
      linkWith({ sub: '' }),
    ];
    for (const token of bad) expect(await error(token)).toBe('/#/login?nexora_error=link');
    const once = linkWith({ jti: 'used-only-once' });
    expect((await openLink(api, once)).headers.location).toBe('/#/dashboard');
    expect(await error(once)).toBe('/#/login?nexora_error=used');
  });

  it('only starts a sign-in when no state comes along, and does not use the token', async () => {
    const res = await api.anon.get(`/v1/auth/nexora?token=${ssoToken()}`);
    expect(res.status).toBe(303);
    expect(res.headers.location).toMatch(/^https:\/\/account\.onenexora\.com\/sso\/omniflow\?state=[A-Za-z0-9_-]{43}$/);
    expect(setCookies(res)).toEqual([
      expect.stringMatching(
        /^__Host-omf_nexora_state=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600; Secure$/,
      ),
    ]);
    // the address is ours alone: nothing else in the request is accepted
    expect((await api.anon.get('/v1/auth/nexora?next=https://evil.example.com')).status).toBe(400);
  });

  it('completes only in the browser that started it, and clears the state every time', async () => {
    const refused = async (token: string, state: string, cookie?: string) => {
      const res = await finishSignIn(api, token, state, cookie);
      expect(res.headers.location).toBe('/#/login?nexora_error=link');
      expect(setCookies(res)).toEqual([expect.stringMatching(CLEARED)]);
    };
    const { state, cookie } = await startSignIn(api);
    const other = 'x'.repeat(43);
    await refused(ssoToken({ state: other }), other, cookie); // another browser's state
    await refused(ssoToken({ state }), state); // no cookie
    await refused(ssoToken(), state, cookie); // a token without the claim
    await refused(ssoToken({ state: other }), state, cookie); // a token for another state
    await refused(ssoToken({ state: '' }), '', cookie);
    await refused(ssoToken({ state }), 'x'.repeat(200), cookie); // too long
    await refused('x'.repeat(5000), state, cookie);
    await refused(ssoToken({ state }), state, '__Host-omf_nexora_state=50%'); // an unreadable cookie is no cookie
    await refused(ssoToken({ state: '' }), '', '__Host-omf_nexora_state=');
    expect((await finishSignIn(api, ssoToken({ state }), state, cookie)).headers.location).toBe('/#/dashboard');
  });

  it('ignores an unreadable cookie from something else', async () => {
    const { state, cookie } = await startSignIn(api);
    const res = await finishSignIn(api, ssoToken({ state }), state, `other=50%; ${cookie}`);
    expect(res.headers.location).toBe('/#/dashboard');
    const session = setCookies(res)
      .find((c) => c.startsWith('omf_session='))!
      .split(';')[0]!;
    const me = (sent: string) => api.anon.request('GET', '/v1/auth/me', { headers: { cookie: sent } });
    expect((await me(session)).status).toBe(200);
    expect((await me(`other=50%; ${session}`)).status).toBe(200);
    expect((await me('omf_session=50%')).status).toBe(401);
  });

  it('works over plain http in development', async () => {
    const dev = await makeApi({ env: { ...NEXORA_ENV, OMNIFLOW_PUBLIC_URL: 'http://localhost:8080' } });
    try {
      const { res } = await startSignIn(dev);
      expect(setCookies(res)[0]).toMatch(/^omf_nexora_state=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600$/);
      expect((await openLink(dev, linkWith())).headers.location).toBe('/#/dashboard');
    } finally {
      await dev.stop();
    }
  });

  it('refuses a disabled person, and a second NEXORA account with an email already in the workspace', async () => {
    await nexoraUser(api, { sub: 'user_8', email: 'eve@example.com' });
    const second = linkWith({ sub: 'user_9', email: 'eve@example.com' });
    expect((await openLink(api, second)).headers.location).toBe('/#/login?nexora_error=conflict');
    const claims = { sub: 'user_4', email: 'dee@example.com' };
    const id = (await (await nexoraUser(api, claims))('GET', '/v1/auth/me')).body.user.id;
    api.app.state.identity.updateUser(id, { disabled: true });
    expect((await openLink(api, linkWith(claims))).headers.location).toBe('/#/login?nexora_error=disabled');
  });

  it('is off without the secret, and a short secret or http address stops the server', async () => {
    const off = await makeApi();
    try {
      expect((await off.anon.get('/v1/auth/nexora')).status).toBe(404);
      expect((await off.anon.get('/v1/info')).body.nexoraSignInUrl).toBeUndefined();
    } finally {
      await off.stop();
    }
    await expect(makeApi({ env: { OMNIFLOW_NEXORA_SSO_SECRET: 'short' } })).rejects.toThrow(/at least 32/);
    await expect(makeApi({ env: { NEXORA_SYNC_SECRET: 'short' } })).rejects.toThrow(/at least 32/);
    await expect(makeApi({ env: { NEXORA_API_URL: 'http://api.example.com' } })).rejects.toThrow(/NEXORA_API_URL/);
  });
});
