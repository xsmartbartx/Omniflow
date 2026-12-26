import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStorageCapabilities, hasWorkspaceFiles } from '../../capabilities/index.ts';
import { runCli } from '../../cli/main.ts';
import { ArtifactStore } from '../../state/artifact-store.ts';
import { IdentityStore } from '../../state/identity-store.ts';
import { type Api, echoStep, makeApi, until, yamlWf } from '../helpers/api.ts';
import { makeCtx } from '../helpers/ctx.ts';
import { writeFileStep } from '../helpers/files.ts';
import { NEXORA_ENV, nexoraUser, ORG, pushPlan } from '../helpers/nexora.ts';

const TENANT = `nx_${ORG}`;
const OTHER_ORG = 'org_3SomewhereElse000';
const PASSWORD = 'a-long-enough-passphrase';

let api: Api;
afterEach(async () => {
  vi.restoreAllMocks();
  await api.stop();
  api.app.state.close();
});
/** A server at work on a real data directory; the command runs beside it on a connection of its own. */
async function serve() {
  api = await makeApi({ onDisk: true, env: { ...NEXORA_ENV, OMNIFLOW_SIGNUP: 'true' } });
}
async function del(...args: string[]) {
  let out = '';
  let err = '';
  const code = await runCli(
    ['admin', 'delete-workspace', ...args],
    { out: (t) => (out += t), err: (t) => (err += t), readStdin: async () => '' },
    { OMNIFLOW_DATA_DIR: api.dir, OMNIFLOW_LOG_LEVEL: 'silent' },
    api.dir,
  );
  return { code, out, err };
}
type Call = Awaited<ReturnType<typeof nexoraUser>>;

/** Publish a workflow, run it to the end and store a file. */
async function work(call: Call, tenant: string) {
  const manifest = yamlWf('daily-flow', [echoStep('a', 'x')]);
  expect((await call('POST', '/v1/workflows', { manifest })).status).toBeLessThan(300);
  const run = await call('POST', '/v1/workflows/daily-flow/run', {});
  expect(run.status, run.text).toBeLessThan(300);
  await until(() => api.app.state.runs.getRun(run.body.run.id)?.status === 'succeeded');
  api.app.state.artifacts.put(tenant, 'private bytes');
}
const stored = (tenant: string) => join(api.dir, 'artifacts', tenant);
/** Every row in the database, so "nothing changed" means nothing. */
function snapshot() {
  const db = api.app.state.db;
  const tables = db.all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  );
  return Object.fromEntries(tables.map(({ name }) => [name, db.all(`SELECT * FROM ${name}`)]));
}
const hasFiles = (tenant: string) => hasWorkspaceFiles(api.app.config.adapters.storage, tenant);
const deletions = () => api.app.state.events.list({ types: ['auth.workspace-deleted'] });

describe('admin delete-workspace', () => {
  it('shows what it would erase and changes nothing without a confirmation that repeats the id', async () => {
    await serve();
    await work(await nexoraUser(api), TENANT);
    api.app.triggers.stop();
    api.app.alerts.stop();
    const before = snapshot();
    const dry = await del(TENANT);
    expect(dry.code, dry.err).toBe(0);
    for (const text of ['Acme', ORG, 'free plan', 'users', 'runs', 'terms_acceptances', `--confirm ${TENANT}`])
      expect(dry.out).toContain(text);
    expect(JSON.parse((await del(TENANT, '--json')).out)).toMatchObject({
      deleted: false,
      refused: null,
      rows: { users: 1, runs: 1, nexora_identities: 1 },
    });
    expect((await del(TENANT, '--confirm', TENANT, '--dry-run')).code).toBe(0);
    expect((await del(TENANT, '--confirm', `nx_${OTHER_ORG}`)).code).toBe(2);
    expect((await del(TENANT, '--confirm')).code).toBe(2);
    expect(snapshot()).toEqual(before);
    expect(existsSync(stored(TENANT))).toBe(true);
  });

  it('erases a NEXORA workspace beside the running server, and nothing of another one', async () => {
    await serve();
    const { state } = api.app;
    const ann = await nexoraUser(api);
    const other = await nexoraUser(api, { sub: 'user_2', email: 'bob@example.com', org: OTHER_ORG });
    await work(ann, TENANT);
    await work(other, `nx_${OTHER_ORG}`);
    await pushPlan(api, { plan_id: 'free' });
    await pushPlan(api, { clerk_org_id: OTHER_ORG });
    const key = await api.key(['admin'], TENANT);
    expect((await key.get('/v1/workflows')).status).toBe(200);
    const kept = state.identity.ownedRows(`nx_${OTHER_ORG}`);
    const events = state.events.count(TENANT);

    const res = await del(TENANT, '--confirm', TENANT);
    expect(res.code, res.err).toBe(0);

    expect(state.identity.ownedRows(TENANT)).toEqual({});
    expect(state.identity.getTenant(TENANT)).toBeUndefined();
    expect(state.nexora.getOrg(ORG)).toBeUndefined();
    expect(state.nexora.getIdentity(ORG, 'user_1')).toBeUndefined();
    expect(state.nexora.getCorePlan(ORG)).toBeUndefined();
    expect(existsSync(stored(TENANT))).toBe(false);
    expect((await ann('GET', '/v1/auth/me')).status).toBe(401);
    expect((await key.get('/v1/workflows')).status).toBe(401);

    expect(state.identity.ownedRows(`nx_${OTHER_ORG}`)).toEqual(kept);
    expect(state.nexora.getCorePlan(OTHER_ORG)?.plan).toBe('pro');
    expect(existsSync(stored(`nx_${OTHER_ORG}`))).toBe(true);
    expect((await other('GET', '/v1/workflows')).body.items).toHaveLength(1);

    // one event, in the operator's log; every chain still verifies, the deleted workspace's included
    expect(deletions().map((e) => [e.tenant, e.data])).toEqual([
      ['default', { workspace: TENANT, plan: 'free', people: 1, workflows: 1, runs: 1 }],
    ]);
    expect(state.events.count(TENANT)).toBe(events);
    for (const tenant of ['default', TENANT, `nx_${OTHER_ORG}`]) expect(state.events.verify(tenant).ok).toBe(true);

    // the organisation may come back, to an empty workspace and the terms
    const back = await nexoraUser(api, {}, { acceptTerms: false });
    expect((await back('GET', '/v1/auth/me')).body.termsToAccept).toBeDefined();
    await back('POST', '/v1/auth/logout');
    expect(state.runs.countRuns({ tenant: TENANT })).toBe(0);
  });

  it('erases the files its steps wrote, and says beforehand whether there are any', async () => {
    await serve();
    await nexoraUser(api);
    await nexoraUser(api, { sub: 'user_2', email: 'bob@example.com', org: OTHER_ORG });
    expect((await del(TENANT)).out).toContain('file-* steps wrote (none)');
    await writeFileStep(api, TENANT, 'report.txt', 'a');
    await writeFileStep(api, `nx_${OTHER_ORG}`, 'report.txt', 'b');
    await writeFileStep(api, 'default', 'report.txt', 'own');
    expect((await del(TENANT)).out).toContain('file-* steps wrote (there are some)');
    expect(JSON.parse((await del(TENANT, '--json')).out)).toMatchObject({ files: true });
    expect(hasFiles(TENANT)).toBe(true);

    expect((await del(TENANT, '--confirm', TENANT)).code).toBe(0);
    expect([TENANT, `nx_${OTHER_ORG}`, 'default'].map(hasFiles)).toEqual([false, true, true]);
  });

  it('erases a workspace made by sign-up', async () => {
    await serve();
    const res = await api.anon.post('/v1/auth/signup', { email: 'own@example.com', password: PASSWORD });
    const tenant = res.body.principal.tenant as string;
    const client = await api.login('own@example.com', PASSWORD);
    expect((await del(tenant, '--confirm', tenant)).code).toBe(0);
    expect(api.app.state.identity.ownedRows(tenant)).toEqual({});
    expect((await client.get('/v1/auth/me')).status).toBe(401);
  });

  it('never deletes the default workspace, one it does not know, or one the operator made', async () => {
    await serve();
    api.app.state.identity.createTenant('acme', 'Acme');
    for (const id of ['default', '_', 'nx_org_nobody', 'acme']) {
      const res = await del(id, '--confirm', id, '--allow-paid-plan');
      expect(res.code, id).toBe(2);
    }
    expect((await del()).code).toBe(2);
    expect(api.app.state.identity.listTenants().map((t) => t.id)).toEqual(['default', 'acme']);
    expect(deletions()).toEqual([]);
  });

  it('refuses a workspace on a paid plan unless told otherwise', async () => {
    await serve();
    await nexoraUser(api);
    await pushPlan(api);
    expect((await del(TENANT)).out).toContain('paid pro plan');
    const refused = await del(TENANT, '--confirm', TENANT);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('does not cancel the subscription');
    expect(api.app.state.identity.getTenant(TENANT)).toBeDefined();
    expect(deletions()).toEqual([]);

    expect((await del(TENANT, '--allow-paid-plan', '--confirm', TENANT)).code).toBe(0);
    expect(api.app.state.identity.getTenant(TENANT)).toBeUndefined();
    expect(deletions()[0]?.data.plan).toBe('pro');
  });

  it('refuses while a run is unfinished, and works once it is cancelled', async () => {
    await serve();
    const call = await nexoraUser(api);
    const manifest = yamlWf('slow-flow', [{ id: 'pause', type: 'wait', duration: '1h' }]);
    const published = await call('POST', '/v1/workflows', { manifest });
    expect(published.status, published.text).toBeLessThan(300);
    const run = (await call('POST', '/v1/workflows/slow-flow/run', {})).body.run.id;
    const refused = await del(TENANT, '--confirm', TENANT);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('1 unfinished run');
    expect(api.app.state.runs.getRun(run)).toBeDefined();

    expect((await call('POST', `/v1/runs/${run}/cancel`, {})).status).toBeLessThan(300);
    await until(() => api.app.state.runs.getRun(run)?.status === 'cancelled');
    expect((await del(TENANT, '--confirm', TENANT)).code).toBe(0);
  });

  it('removes what a request in progress wrote just after, and finishes an interrupted deletion', async () => {
    await serve();
    await nexoraUser(api);
    const { state } = api.app;
    const [write] = createStorageCapabilities(api.app.config.adapters).filter(
      (c) => c.declaration.name === 'file-write',
    );
    const lateFile = () => write!.execute(makeCtx({ tenant: TENANT }), { path: 'late.txt', content: 'x' });
    const late = () => {
      state.kv.set(TENANT, 'late', 'x');
      state.artifacts.put(TENANT, 'late bytes');
      return lateFile();
    };
    const running = del(TENANT, '--confirm', TENANT);
    await until(() => state.identity.getTenant(TENANT) === undefined);
    await late();
    expect((await running).code).toBe(0);
    expect(state.identity.ownedRows(TENANT)).toEqual({});
    expect(existsSync(stored(TENANT))).toBe(false);

    expect(hasFiles(TENANT)).toBe(false);
    await late();
    const left = await del(TENANT);
    expect(left.code).toBe(0);
    expect(left.out).toContain('was deleted before');
    expect(state.identity.ownedRows(TENANT)).not.toEqual({});
    expect((await del(TENANT, '--confirm', TENANT)).code).toBe(0);
    expect(state.identity.ownedRows(TENANT)).toEqual({});
    expect(existsSync(stored(TENANT))).toBe(false);
    expect(hasFiles(TENANT)).toBe(false);
    expect(deletions()).toHaveLength(1);
    expect((await del(TENANT)).code).toBe(2);

    // files alone count as something left
    await lateFile();
    expect((await del(TENANT)).out).toContain('stored files');
    expect((await del(TENANT, '--confirm', TENANT)).code).toBe(0);
    expect(hasFiles(TENANT)).toBe(false);
  });

  it('erases files while nobody can sign in to a new workspace with the same id', async () => {
    await serve();
    await nexoraUser(api);
    const locked: boolean[] = [];
    const erase = ArtifactStore.prototype.eraseTenantFiles;
    vi.spyOn(ArtifactStore.prototype, 'eraseTenantFiles').mockImplementation(function (this: ArtifactStore, id) {
      const other = new DatabaseSync(join(api.dir, 'omniflow.db'), { timeout: 0 });
      try {
        other.exec('BEGIN IMMEDIATE');
        other.exec('ROLLBACK');
        locked.push(false);
      } catch {
        locked.push(true);
      } finally {
        other.close();
      }
      erase.call(this, id);
    });
    expect((await del(TENANT, '--confirm', TENANT)).code).toBe(0);
    expect(locked).toEqual([true, true]); // the deletion itself, and the pass after it
  });

  it('keeps the deletion when files cannot be erased, says so, and finishes when run again', async () => {
    await serve();
    const { state } = api.app;
    await work(await nexoraUser(api), TENANT);
    await writeFileStep(api, TENANT, 'report.txt', 'x');
    const fail = vi.spyOn(ArtifactStore.prototype, 'eraseTenantFiles').mockImplementation(() => {
      throw new Error('EACCES: permission denied');
    });
    const first = await del(TENANT, '--confirm', TENANT);
    expect(first.code).toBe(1);
    expect(first.err).toMatch(
      /was deleted, but some of its files could not be erased: EACCES.*Run the same command again/,
    );
    expect(first.out).toBe('');
    // the deletion and its record stand, and the other files went
    expect(state.identity.ownedRows(TENANT)).toEqual({});
    expect(deletions()).toHaveLength(1);
    expect(hasFiles(TENANT)).toBe(false);
    expect(existsSync(stored(TENANT))).toBe(true);
    expect((await del(TENANT, '--confirm', TENANT)).code).toBe(1); // still failing: still said

    fail.mockRestore();
    expect((await del(TENANT, '--confirm', TENANT)).code).toBe(0);
    expect(existsSync(stored(TENANT))).toBe(false);
    expect(deletions()).toHaveLength(1);
  });

  it('is content when the second pass erases what the first could not', async () => {
    await serve();
    await work(await nexoraUser(api), TENANT);
    vi.spyOn(ArtifactStore.prototype, 'eraseTenantFiles').mockImplementationOnce(() => {
      throw new Error('EBUSY');
    });
    expect((await del(TENANT, '--confirm', TENANT)).code).toBe(0);
    expect(existsSync(stored(TENANT))).toBe(false);
  });

  it('warns about old files when they could not be erased and the workspace came back', async () => {
    await serve();
    await work(await nexoraUser(api), TENANT);
    vi.spyOn(ArtifactStore.prototype, 'eraseTenantFiles').mockImplementationOnce(() => {
      throw new Error('EBUSY');
    });
    const running = del(TENANT, '--confirm', TENANT);
    await until(() => api.app.state.identity.getTenant(TENANT) === undefined);
    await nexoraUser(api);
    const res = await running;
    expect(res.code).toBe(1);
    expect(res.err).toContain('remove the old files by hand');
    expect(api.app.state.identity.getTenant(TENANT)).toBeDefined();
  });

  it('erases nothing, and says so, when the workspace came back before the second attempt', async () => {
    await serve();
    await nexoraUser(api);
    await writeFileStep(api, TENANT, 'new.txt', 'new');
    api.app.triggers.stop();
    api.app.alerts.stop();
    const before = snapshot();
    // the command looks once before the organisation signs in again, and once after
    vi.spyOn(IdentityStore.prototype, 'getTenant').mockReturnValueOnce(undefined);
    const res = await del(TENANT, '--confirm', TENANT);
    expect(res.code).toBe(1);
    expect(res.err).toContain('exists again');
    expect(res.out).not.toContain('erased');
    expect(snapshot()).toEqual(before);
    expect(hasFiles(TENANT)).toBe(true);
  });

  it('lets verify-audit notice tampering in the log of a deleted workspace', async () => {
    await serve();
    await nexoraUser(api);
    await del(TENANT, '--confirm', TENANT);
    const verify = () =>
      runCli(
        ['admin', 'verify-audit'],
        { out: () => {}, err: () => {}, readStdin: async () => '' },
        { OMNIFLOW_DATA_DIR: api.dir, OMNIFLOW_LOG_LEVEL: 'silent' },
      );
    expect(await verify()).toBe(0);
    api.app.state.db.exec('DROP TRIGGER events_no_update');
    api.app.state.db.run(`UPDATE events SET data = '{}' WHERE tenant_id = ?`, [TENANT]);
    expect(await verify()).toBe(1);
  });
});
