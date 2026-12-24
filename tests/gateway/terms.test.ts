import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TERMS_VERSION } from '../../gateway/terms.ts';
import { ADMIN, type Api, makeApi } from '../helpers/api.ts';
import { NEXORA_ENV, nexoraUser, ORG } from '../helpers/nexora.ts';

const TENANT = `nx_${ORG}`;
const PAGES = {
  termsUrl: 'https://www.omniflow.onenexora.com/terms.html',
  privacyUrl: 'https://www.omniflow.onenexora.com/privacy.html',
};
const ACCEPT = { acceptTerms: true, version: TERMS_VERSION };

let api: Api;
beforeAll(async () => {
  api = await makeApi({ env: { ...NEXORA_ENV, OMNIFLOW_SIGNUP: 'true' } });
});
afterAll(() => api.stop());

let n = 0;
/** Someone new who has just come back from NEXORA. */
const newcomer = () => {
  n++;
  return nexoraUser(api, { sub: `user_t${n}`, email: `t${n}@example.com` }, { acceptTerms: false });
};
const accepted = (userId: string) =>
  api.app.state.events.list({ tenant: TENANT, types: ['auth.terms-accepted'] }).filter((e) => e.data.userId === userId);

describe('accepting the terms after a NEXORA sign-in', () => {
  it('until then, allows only who-am-I, accepting and signing out', async () => {
    const call = await newcomer();
    const me = await call('GET', '/v1/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.termsToAccept).toEqual({ version: TERMS_VERSION, ...PAGES });
    // every signed-in route there is, so one added later is covered too
    const open = ['GET /v1/auth/me', 'POST /v1/auth/accept-terms', 'POST /v1/auth/logout'];
    const spec = (await api.anon.get('/v1/openapi.json')).body.paths as Record<
      string,
      Record<string, { security?: unknown[]; requestBody?: { required: boolean } }>
    >;
    let refused = 0;
    for (const [path, methods] of Object.entries(spec))
      for (const [method, op] of Object.entries(methods)) {
        const route = `${method.toUpperCase()} ${path}`;
        // without a valid body a request is turned away before anyone looks at who sent it
        if (op.security || op.requestBody?.required || open.includes(route)) continue;
        const res = await call(method.toUpperCase(), path.replaceAll(/\{\w+\}/g, 'some-name'));
        if (res.status === 400) continue;
        expect(res.status, route).toBe(403);
        expect(res.body.error, route).toMatchObject({
          code: 'TERMS_NOT_ACCEPTED',
          details: { version: TERMS_VERSION },
        });
        refused++;
      }
    expect(refused).toBeGreaterThan(40);
    const write = await call('POST', '/v1/api-keys', { name: 'around-the-gate', roles: ['admin'] });
    expect(write.body.error.code).toBe('TERMS_NOT_ACCEPTED');
    expect(api.app.state.identity.listApiKeys(TENANT)).toEqual([]);

    expect((await call('POST', '/v1/auth/logout')).status).toBe(200);
    expect((await call('GET', '/v1/auth/me')).status).toBe(401);
  });

  it('opens the workspace afterwards, and records who accepted what and when, once', async () => {
    const call = await newcomer();
    const id = (await call('GET', '/v1/auth/me')).body.user.id;
    expect((await call('POST', '/v1/auth/accept-terms', ACCEPT)).status).toBe(200);
    expect((await call('GET', '/v1/workflows')).status).toBe(200);
    expect((await call('GET', '/v1/auth/me')).body.termsToAccept).toBeUndefined();

    const stored = api.app.state.identity.getTermsAcceptance(id, TERMS_VERSION);
    expect(stored).toMatchObject({ userId: id, tenant: TENANT, version: TERMS_VERSION, ...PAGES });
    expect(Math.abs(Date.now() - Date.parse(stored!.acceptedAt))).toBeLessThan(60_000);
    expect((await call('POST', '/v1/auth/accept-terms', ACCEPT)).status).toBe(200);
    expect(accepted(id).map((e) => e.data)).toEqual([{ userId: id, version: TERMS_VERSION, ...PAGES }]);
    expect(accepted(id)[0]?.actor).toMatchObject({ type: 'user', id });
    expect(api.app.state.events.verify(TENANT).ok).toBe(true);

    // the next sign-in is not asked, a colleague in the same workspace is
    const again = await nexoraUser(api, { sub: `user_t${n}`, email: `t${n}@example.com` }, { acceptTerms: false });
    expect((await again('GET', '/v1/workflows')).status).toBe(200);
    expect((await (await newcomer())('GET', '/v1/workflows')).status).toBe(403);
  });

  it('needs a real yes to the version that is current', async () => {
    const call = await newcomer();
    const no = await call('POST', '/v1/auth/accept-terms', { ...ACCEPT, acceptTerms: false });
    expect(no.status).toBe(400);
    expect(no.body.error.details.issues[0].code).toBe('TERMS_NOT_ACCEPTED');
    expect((await call('POST', '/v1/auth/accept-terms', { ...ACCEPT, version: '2020-01-01' })).status).toBe(409);
    expect((await call('POST', '/v1/auth/accept-terms', {})).status).toBe(400);
    expect((await call('GET', '/v1/workflows')).status).toBe(403);
  });

  it('asks again when a new version is published', async () => {
    const call = await newcomer();
    const id = (await call('GET', '/v1/auth/me')).body.user.id;
    // what the database holds for someone who accepted the version before this one
    api.app.state.identity.acceptTerms({ userId: id, tenant: TENANT, version: '2026-01-01', ...PAGES });
    expect((await call('GET', '/v1/workflows')).body.error.code).toBe('TERMS_NOT_ACCEPTED');
    expect((await call('POST', '/v1/auth/accept-terms', ACCEPT)).status).toBe(200);
    expect((await call('GET', '/v1/workflows')).status).toBe(200);
    expect(api.app.state.identity.getTermsAcceptance(id, '2026-01-01')).toBeDefined();
  });

  it('does not ask API keys, password accounts or the operator', async () => {
    await newcomer(); // the workspace exists, and nobody in it matters to its keys
    const key = await api.key(['admin'], TENANT);
    expect((await key.get('/v1/workflows')).status).toBe(200);
    expect((await key.post('/v1/auth/accept-terms', ACCEPT)).status).toBe(403);

    const operator = await api.login(ADMIN.email, ADMIN.password);
    expect((await operator.get('/v1/workflows')).status).toBe(200);
    expect((await operator.get('/v1/auth/me')).body.termsToAccept).toBeUndefined();
    expect((await operator.post('/v1/auth/accept-terms', ACCEPT)).status).toBe(403);

    const password = 'a-long-enough-passphrase';
    expect((await api.anon.post('/v1/auth/signup', { email: 'own@example.com', password })).status).toBe(200);
    expect((await (await api.login('own@example.com', password)).get('/v1/workflows')).status).toBe(200);
  });

  it('shows the pages sign-up is configured with, when there are any', async () => {
    const pages = { termsUrl: 'https://example.com/terms', privacyUrl: 'https://example.com/privacy' };
    const other = await makeApi({
      env: {
        ...NEXORA_ENV,
        OMNIFLOW_SIGNUP_TERMS_URL: pages.termsUrl,
        OMNIFLOW_SIGNUP_PRIVACY_URL: pages.privacyUrl,
      },
    });
    try {
      const call = await nexoraUser(other, {}, { acceptTerms: false });
      expect((await call('GET', '/v1/auth/me')).body.termsToAccept).toEqual({ version: TERMS_VERSION, ...pages });
    } finally {
      await other.stop();
    }
  });
});
