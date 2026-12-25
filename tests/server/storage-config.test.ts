import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../server/config.ts';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'omniflow-storage-')));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const storage = (env: Record<string, string> = {}) =>
  loadConfig({ OMNIFLOW_DATA_DIR: join(dir, 'data'), ...env }, { cwd: dir, persistMasterKey: false }).adapters.storage;

describe('where file steps keep their files', () => {
  it('uses two directories side by side in the data directory unless told otherwise', () => {
    expect(storage()).toMatchObject({
      root: join(dir, 'data', 'files'),
      workspacesRoot: join(dir, 'data', 'workspace-files'),
    });
    expect(storage({ OMNIFLOW_STORAGE_DIR: 'own', OMNIFLOW_WORKSPACE_STORAGE_DIR: 'own-2' })).toMatchObject({
      root: join(dir, 'own'),
      workspacesRoot: join(dir, 'own-2'),
    });
  });

  it('refuses one inside the other, also through a link', () => {
    mkdirSync(join(dir, 'real'), { recursive: true });
    symlinkSync(join(dir, 'real'), join(dir, 'link'));
    for (const [own, others] of [
      ['a', 'a'],
      ['a', 'a/b'],
      ['a/b', 'a'],
      ['link', 'real/customers'],
      ['/', 'a'],
    ] as const)
      expect(
        () => storage({ OMNIFLOW_STORAGE_DIR: own, OMNIFLOW_WORKSPACE_STORAGE_DIR: others }),
        `${own} ${others}`,
      ).toThrow(/separate directories/);
    expect(() => storage({ OMNIFLOW_STORAGE_DIR: join(dir, 'data') })).toThrow(/separate directories/);
  });
});
