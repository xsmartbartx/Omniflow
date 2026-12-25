import { createHash } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import type { CapabilityDeclaration } from '../../../schemas/index.ts';
import { type CapabilityAdapter, CapabilityError } from '../../contract/types.ts';
import type { AdapterConfig } from '../config.ts';

type StorageConfig = AdapterConfig['storage'];
const OPERATOR_WORKSPACE = 'default';

const base = {
  version: '1.0.0',
  family: 'storage',
  egress: { mode: 'none' as const },
  costModel: { unitsPerInvocation: 0, latencyClass: 'fast' as const },
  dataClassification: 'confidential' as const,
};

const failureModes = [
  {
    code: 'PATH_ESCAPES_ROOT',
    class: 'authorisation' as const,
    retryable: false,
    description: 'The path resolves outside the storage root',
  },
  { code: 'FILE_NOT_FOUND', class: 'business' as const, retryable: false },
  { code: 'FILE_EXISTS', class: 'business' as const, retryable: false },
  { code: 'FILE_TOO_LARGE', class: 'contract' as const, retryable: false },
];

function denied(path: string): CapabilityError {
  return new CapabilityError('PATH_ESCAPES_ROOT', `Path '${path}' is outside the storage root`, {
    errorClass: 'authorisation',
    retryable: false,
  });
}

/**
 * The directory a workspace's `file-*` steps are confined to. It depends only on the workspace the server runs the
 * step for, never on the step's input. The hash keeps two ids apart that read the same once made safe for a file name.
 */
function workspaceDir(storage: StorageConfig, tenant: string): string {
  if (!tenant) throw new Error('File storage needs the workspace of the run');
  if (tenant === OPERATOR_WORKSPACE) return resolve(storage.root);
  const readable = tenant.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
  const hash = createHash('sha256').update(tenant).digest('hex').slice(0, 16);
  return join(resolve(storage.workspacesRoot), `${readable}-${hash}`);
}

/** Whether a workspace has a directory of files on disk, whatever the database says. */
export function hasWorkspaceFiles(storage: StorageConfig, tenant: string): boolean {
  return existsSync(workspaceDir(storage, tenant));
}

/** Destroy every file the `file-*` steps of a deleted workspace wrote. The operator's own workspace is never deleted. */
export function eraseWorkspaceFiles(storage: StorageConfig, tenant: string): void {
  if (tenant === OPERATOR_WORKSPACE) throw new Error("The files of the 'default' workspace are not erased");
  rmSync(workspaceDir(storage, tenant), { recursive: true, force: true });
}

/**
 * File operations confined to one directory per workspace. Paths are resolved against it and re-checked
 * after resolving symlinks, so neither `../` nor a planted symlink can reach outside it.
 */
export function createStorageCapabilities(config: AdapterConfig): CapabilityAdapter[] {
  const maxBytes = config.storage.maxFileBytes;

  /** The workspace's directory, created on first use, with symlinks above it resolved. */
  async function realRootOf(tenant: string): Promise<string> {
    const dir = workspaceDir(config.storage, tenant);
    await mkdir(dir, { recursive: true });
    const real = await realpath(dir);
    // the operator may point their own root elsewhere with a link; a customer's directory is never one
    if (tenant !== OPERATOR_WORKSPACE && real !== join(await realpath(dirname(dir)), basename(dir))) throw denied('.');
    return real;
  }

  async function safePath(tenant: string, path: string, opts: { mustExist?: boolean } = {}): Promise<string> {
    if (path.includes('\0')) throw denied(path);
    const realRoot = await realRootOf(tenant);
    const target = resolve(realRoot, path.replace(/^\/+/, ''));
    if (!isInside(target, realRoot)) throw denied(path);
    await assertNoSymlinkEscape(target, realRoot, path);
    if (opts.mustExist) {
      try {
        await stat(target);
      } catch {
        throw new CapabilityError('FILE_NOT_FOUND', `'${path}' does not exist`, {
          errorClass: 'business',
          retryable: false,
        });
      }
    }
    return target;
  }

  const isInside = (p: string, realRoot: string) => p === realRoot || p.startsWith(realRoot + sep);

  /** Resolve the deepest existing ancestor so a symlink anywhere on the path cannot escape the root. */
  async function assertNoSymlinkEscape(target: string, realRoot: string, path: string): Promise<void> {
    let probe = target;
    for (;;) {
      try {
        if (!isInside(await realpath(probe), realRoot)) throw denied(path);
        return;
      } catch (e) {
        if (e instanceof CapabilityError) throw e;
        const parent = dirname(probe);
        if (parent === probe) return;
        probe = parent;
      }
    }
  }

  const decode = (content: string, encoding: string) => Buffer.from(content, encoding === 'base64' ? 'base64' : 'utf8');

  const read: CapabilityAdapter = {
    declaration: {
      ...base,
      name: 'file-read',
      description: 'Read a file from the storage root.',
      inputSchema: {
        type: 'object',
        required: ['path'],
        additionalProperties: false,
        properties: {
          path: { type: 'string', minLength: 1, maxLength: 1024 },
          encoding: { enum: ['utf8', 'base64'], default: 'utf8' },
        },
      },
      outputSchema: {
        type: 'object',
        required: ['content', 'size', 'encoding', 'sha256'],
        properties: {
          content: { type: 'string' },
          size: { type: 'integer' },
          encoding: { type: 'string' },
          sha256: { type: 'string' },
        },
        additionalProperties: false,
      },
      effect: 'idempotent',
      scopes: ['storage:read'],
      failureModes,
      dryRun: 'execute',
    } as CapabilityDeclaration,
    async execute(ctx, input: { path: string; encoding?: string }) {
      const file = await safePath(ctx.tenant, input.path, { mustExist: true });
      const info = await stat(file);
      if (info.size > maxBytes)
        throw new CapabilityError('FILE_TOO_LARGE', `File is ${info.size} bytes; the limit is ${maxBytes}`, {
          errorClass: 'contract',
          retryable: false,
        });
      const buf = await readFile(file);
      const encoding = input.encoding ?? 'utf8';
      return {
        content: buf.toString(encoding === 'base64' ? 'base64' : 'utf8'),
        size: buf.length,
        encoding,
        sha256: createHash('sha256').update(buf).digest('hex'),
      };
    },
  };

  const list: CapabilityAdapter = {
    declaration: {
      ...base,
      name: 'file-list',
      description: 'List files under a directory of the storage root.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', maxLength: 1024, default: '.' },
          recursive: { type: 'boolean', default: false },
          maxEntries: { type: 'integer', minimum: 1, maximum: 10000, default: 1000 },
        },
      },
      outputSchema: {
        type: 'object',
        required: ['entries', 'truncated'],
        properties: {
          entries: {
            type: 'array',
            items: {
              type: 'object',
              required: ['path', 'type', 'size'],
              properties: {
                path: { type: 'string' },
                type: { enum: ['file', 'directory'] },
                size: { type: 'integer' },
              },
            },
          },
          truncated: { type: 'boolean' },
        },
        additionalProperties: false,
      },
      effect: 'idempotent',
      scopes: ['storage:read'],
      failureModes,
      dryRun: 'execute',
    } as CapabilityDeclaration,
    async execute(ctx, input: { path?: string; recursive?: boolean; maxEntries?: number }) {
      const dir = await safePath(ctx.tenant, input.path ?? '.', { mustExist: true });
      const realRoot = await realRootOf(ctx.tenant);
      const limit = input.maxEntries ?? 1000;
      const entries: Array<{ path: string; type: 'file' | 'directory'; size: number }> = [];
      let truncated = false;
      const walk = async (d: string): Promise<void> => {
        for (const e of (await readdir(d, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
          if (entries.length >= limit) {
            truncated = true;
            return;
          }
          const full = join(d, e.name);
          if (e.isSymbolicLink()) continue; // never follow links
          const st = await stat(full);
          entries.push({
            path: relative(realRoot, full),
            type: e.isDirectory() ? 'directory' : 'file',
            size: e.isDirectory() ? 0 : st.size,
          });
          if (e.isDirectory() && input.recursive) await walk(full);
        }
      };
      await walk(dir);
      return { entries, truncated };
    },
  };

  const write: CapabilityAdapter = {
    declaration: {
      ...base,
      name: 'file-write',
      description: 'Write a file into the storage root, atomically. Writing identical content again is a no-op.',
      inputSchema: {
        type: 'object',
        required: ['path', 'content'],
        additionalProperties: false,
        properties: {
          path: { type: 'string', minLength: 1, maxLength: 1024 },
          content: { type: 'string' },
          encoding: { enum: ['utf8', 'base64'], default: 'utf8' },
          overwrite: { type: 'boolean', default: true },
        },
      },
      outputSchema: {
        type: 'object',
        required: ['path', 'size', 'sha256', 'created'],
        properties: {
          path: { type: 'string' },
          size: { type: 'integer' },
          sha256: { type: 'string' },
          created: { type: 'boolean' },
        },
        additionalProperties: false,
      },
      effect: 'effectful',
      scopes: ['storage:write'],
      failureModes,
      dryRun: 'simulate',
    } as CapabilityDeclaration,
    simulate: (_ctx, input: { path: string; content: string; encoding?: string }) => {
      const buf = decode(input.content, input.encoding ?? 'utf8');
      return {
        path: input.path,
        size: buf.length,
        sha256: createHash('sha256').update(buf).digest('hex'),
        created: false,
      };
    },
    async execute(ctx, input: { path: string; content: string; encoding?: string; overwrite?: boolean }) {
      const buf = decode(input.content, input.encoding ?? 'utf8');
      if (buf.length > maxBytes)
        throw new CapabilityError('FILE_TOO_LARGE', `Content is ${buf.length} bytes; the limit is ${maxBytes}`, {
          errorClass: 'contract',
          retryable: false,
        });
      const file = await safePath(ctx.tenant, input.path);
      const sha256 = createHash('sha256').update(buf).digest('hex');
      let existing: Buffer | undefined;
      try {
        existing = await readFile(file);
      } catch {
        existing = undefined;
      }
      if (existing) {
        if (existing.equals(buf)) return { path: input.path, size: buf.length, sha256, created: false };
        if (input.overwrite === false)
          throw new CapabilityError('FILE_EXISTS', `'${input.path}' already exists`, {
            errorClass: 'business',
            retryable: false,
          });
      }
      await mkdir(dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(tmp, buf, { mode: 0o640 });
      await rename(tmp, file);
      return { path: input.path, size: buf.length, sha256, created: existing === undefined };
    },
  };

  const del: CapabilityAdapter = {
    declaration: {
      ...base,
      name: 'file-delete',
      description: 'Delete a file from the storage root. Deleting a missing file succeeds.',
      inputSchema: {
        type: 'object',
        required: ['path'],
        additionalProperties: false,
        properties: { path: { type: 'string', minLength: 1, maxLength: 1024 } },
      },
      outputSchema: {
        type: 'object',
        required: ['deleted'],
        properties: { deleted: { type: 'boolean' } },
        additionalProperties: false,
      },
      effect: 'effectful',
      scopes: ['storage:write'],
      failureModes,
      dryRun: 'simulate',
    } as CapabilityDeclaration,
    simulate: () => ({ deleted: false }),
    async execute(ctx, input: { path: string }) {
      const file = await safePath(ctx.tenant, input.path);
      try {
        const st = await stat(file);
        if (st.isDirectory())
          throw new CapabilityError('NOT_A_FILE', 'Only files can be deleted', {
            errorClass: 'contract',
            retryable: false,
          });
        await rm(file);
        return { deleted: true };
      } catch (e) {
        if (e instanceof CapabilityError) throw e;
        return { deleted: false };
      }
    },
  };

  return [read, list, write, del];
}
