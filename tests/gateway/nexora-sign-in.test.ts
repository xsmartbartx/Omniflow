import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, type Api, makeApi } from '../helpers/api.ts';
import { NEXORA_ENV, nexoraUser, now, ORG, openLink, ssoToken } from '../helpers/nexora.ts';

let api: Api;
beforeAll(async () => {
  api = await makeApi({ env: { ...NEXORA_ENV, OMNIFLOW_PUBLIC_URL: 'https://omniflow.example.com' } });
});
afterAll(() => api.stop());

describe('Continue with NEXORA', () => {
  it("opens the organisation's own workspace, shared by its members, with their NEXORA role", async () => {
    expect((await api.anon.get('/v1/info')).body.nexoraSignInUrl).toBe('https://account.onenexora.com/sso/omniflow');
    const res = await openLink(api, ssoToken());
    expect(res.status).toBe(303);
    expect(String(res.headers['set-cookie'])).toMatch(/HttpOnly; SameSite=Strict; .*Secure/);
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
    const error = async (token: string) => {
      const res = await openLink(api, token);
      expect(res.headers['set-cookie']).toBeUndefined();
      return res.headers.location;
    };
    const bad: string[] = [
      'x.y.z',
      'nothing',
      ssoToken({}, 'another-secret-that-is-long-enough-1'),
      ssoToken({}, undefined, { alg: 'none' }),
      ssoToken({ aud: 'prism' }),
      ssoToken({ exp: now() - 1 }),
      ssoToken({ exp: now() + 3600 }),
      ssoToken({ iat: now() + 600 }),
      ssoToken({ email: 'not-an-email' }),
      ssoToken({ org: 'default' }),
      ssoToken({ org: undefined }),
      ssoToken({ jti: undefined }),
      ssoToken({ sub: '' }),
    ];
    for (const token of bad) expect(await error(token)).toBe('/#/login?nexora_error=link');
    const once = ssoToken();
    expect((await openLink(api, once)).headers.location).toBe('/#/dashboard');
    expect(await error(once)).toBe('/#/login?nexora_error=used');
  });

  it('refuses a disabled person, and a second NEXORA account with an email already in the workspace', async () => {
    await nexoraUser(api, { sub: 'user_8', email: 'eve@example.com' });
    const second = ssoToken({ sub: 'user_9', email: 'eve@example.com' });
    expect((await openLink(api, second)).headers.location).toBe('/#/login?nexora_error=conflict');
    const claims = { sub: 'user_4', email: 'dee@example.com' };
    const id = (await (await nexoraUser(api, claims))('GET', '/v1/auth/me')).body.user.id;
    api.app.state.identity.updateUser(id, { disabled: true });
    expect((await openLink(api, ssoToken(claims))).headers.location).toBe('/#/login?nexora_error=disabled');
  });

  it('is off without the secret, and a short secret or http address stops the server', async () => {
    const off = await makeApi();
    try {
      expect((await openLink(off, ssoToken())).status).toBe(404);
      expect((await off.anon.get('/v1/info')).body.nexoraSignInUrl).toBeUndefined();
    } finally {
      await off.stop();
    }
    await expect(makeApi({ env: { OMNIFLOW_NEXORA_SSO_SECRET: 'short' } })).rejects.toThrow(/at least 32/);
    await expect(makeApi({ env: { NEXORA_SYNC_SECRET: 'short' } })).rejects.toThrow(/at least 32/);
    await expect(makeApi({ env: { NEXORA_API_URL: 'http://api.example.com' } })).rejects.toThrow(/NEXORA_API_URL/);
  });
});
