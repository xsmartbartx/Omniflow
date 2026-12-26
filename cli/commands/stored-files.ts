import {
  copyFileSync,
  cpSync,
  type Dirent,
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { AdapterConfig } from '../../capabilities/index.ts';
import { holds } from '../../server/config.ts';
import { UsageError } from '../args.ts';

/**
 * The files that `file-*` steps wrote, in a backup: `<backup>.files/default` for the `default` workspace and
 * `<backup>.files/workspaces` for the others. The directory is there even when it is empty, so a backup without it
 * is one from before it held these files.
 */
type Storage = Pick<AdapterConfig['storage'], 'root' | 'workspacesRoot'>;

const parts = (storage: Storage, copy: string): Array<[live: string, copy: string]> => [
  [storage.root, join(copy, 'default')],
  [storage.workspacesRoot, join(copy, 'workspaces')],
];
const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT';

/** The entries of a directory; none if it is not there (any more). */
function entries(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (missing(e)) return [];
    throw e;
  }
}

/** Copy files and directories, never links, which the steps do not follow either. Returns how many files. */
function copyTree(from: string, to: string): number {
  mkdirSync(to, { recursive: true, mode: 0o700 });
  let files = 0;
  for (const e of entries(from)) {
    if (e.isDirectory()) files += copyTree(join(from, e.name), join(to, e.name));
    else if (e.isFile()) {
      try {
        copyFileSync(join(from, e.name), join(to, e.name));
        files++;
      } catch (err) {
        if (!missing(err)) throw err; // a step deleted or replaced it meanwhile
      }
    }
  }
  return files;
}

/** Refuse a layout where the copy would hold itself, or the live database and the master key. */
export function assertSeparateFrom(storage: Storage, dataDir: string, destination: string): void {
  for (const dir of [storage.root, storage.workspacesRoot]) {
    if (!existsSync(dir)) continue;
    const real = realpathSync(dir);
    for (const inner of [realpathSync(dataDir), realpathSync(dirname(destination))])
      if (holds(real, inner))
        throw new UsageError(
          `${inner} is inside ${dir}, where file-* steps keep their files. Backups need the data directory and the backup outside it`,
        );
  }
}

/** Copy every workspace's files beside a backup. Safe while the server runs. */
export function backupFiles(storage: Storage, copy: string): number {
  return parts(storage, copy).reduce((n, [live, to]) => n + copyTree(live, to), 0);
}

/** Move what a directory holds, not the directory itself: it may be a mount or a link. */
function moveContents(from: string, to: string): boolean {
  const found = entries(from);
  if (found.length === 0) return false;
  mkdirSync(to, { recursive: true, mode: 0o700 });
  for (const { name } of found) {
    const [source, target] = [join(from, name), join(to, name)];
    try {
      renameSync(source, target);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e;
      cpSync(source, target, { recursive: true, verbatimSymlinks: true });
      rmSync(source, { recursive: true });
    }
  }
  return true;
}

/**
 * Put a backup's files in place of the present ones, which are kept in `aside`, laid out like a backup's. With `undoable`,
 * `aside` is there even if there were none, so that restoring it removes these files again. Undefined, and nothing
 * changed, for a backup from before it held files.
 */
export function restoreFiles(
  storage: Storage,
  copy: string,
  aside: string,
  undoable: boolean,
): { files: number; keptAside: boolean } | undefined {
  if (!existsSync(copy)) return undefined;
  if (undoable) mkdirSync(aside, { mode: 0o700 });
  const kept = parts(storage, aside).map(([live, to]) => moveContents(live, to));
  const files = parts(storage, copy).reduce((n, [live, from]) => n + copyTree(from, live), 0);
  return { files, keptAside: kept.includes(true) };
}
