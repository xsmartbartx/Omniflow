import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createLogger, OmniflowError, randomToken } from '../../core/index.ts';
import { Authenticator } from '../../gateway/auth.ts';
import type { Principal, Role } from '../../schemas/index.ts';
import { ROLES } from '../../schemas/index.ts';
import { createKeyring, decryptSecret, SecretBroker } from '../../security/secret-broker/index.ts';
import { loadConfig, storageRoots } from '../../server/config.ts';
import { openState, type State, stateOptionsFor } from '../../state/index.ts';
import { flag, flagAll, has, UsageError } from '../args.ts';
import { type CliContext, emit } from '../context.ts';
import { table } from '../format.ts';
import { deleteWorkspace } from './delete-workspace.ts';
import { assertSeparateFrom, backupFiles, restoreFiles } from './stored-files.ts';

/**
 * Operator commands that act directly on a data directory (`OMNIFLOW_DATA_DIR`) — the break-glass
 * path for when there is no API key yet (first install) or the server is down (backup, integrity
 * check). They run on the machine that holds the data; SQLite's WAL makes them safe alongside a
 * running server.
 */

const SYSTEM: Principal = {
  id: 'system:cli',
  type: 'system',
  name: 'omniflow-cli',
  tenant: 'default',
  roles: ['admin'],
};

function open(ctx: CliContext) {
  const dataDir = resolve(ctx.cwd, flag(ctx.args, 'data-dir') ?? ctx.env.OMNIFLOW_DATA_DIR ?? './data');
  if (!existsSync(join(dataDir, 'omniflow.db'))) {
    throw new UsageError(
      `No OmniFlow database in ${dataDir}. Set OMNIFLOW_DATA_DIR (or --data-dir) to the directory the server uses.`,
    );
  }
  const config = loadConfig(
    { ...ctx.env, OMNIFLOW_DATA_DIR: dataDir, OMNIFLOW_LOG_LEVEL: 'silent' },
    { cwd: ctx.cwd, persistMasterKey: false },
  );
  const state = openState(stateOptionsFor(dataDir));
  const auth = new Authenticator(state, {
    sessionTtlHours: config.sessionTtlHours,
    storage: config.adapters.storage,
    log: createLogger({ level: 'silent' }),
  });
  return { config, state, auth, dataDir };
}

function rolesOf(ctx: CliContext, dflt: Role): Role[] {
  const given = flagAll(ctx.args, 'role');
  const roles = (given.length ? given : [dflt]).flatMap((r) => r.split(',')) as Role[];
  for (const r of roles)
    if (!(ROLES as readonly string[]).includes(r))
      throw new UsageError(`Unknown role '${r}'. Roles: ${ROLES.join(', ')}`);
  return roles;
}

export async function adminCommand(ctx: CliContext): Promise<number> {
  const sub = ctx.args.positionals[1];
  if (!sub)
    throw new UsageError(
      'Usage: omniflow admin <create-user|reset-password|create-api-key|list-users|verify-audit|backup|restore|prune|delete-workspace|doctor|rotate-master-key>',
    );

  // Restore may target a fresh, empty data directory, so it cannot require an existing database.
  if (sub === 'restore') return restore(ctx);

  const env = open(ctx);
  try {
    switch (sub) {
      case 'create-user':
        return await createUser(ctx, env);
      case 'reset-password':
        return await resetPassword(ctx, env);
      case 'create-api-key':
        return createApiKey(ctx, env);
      case 'list-users':
        return listUsers(ctx, env);
      case 'verify-audit':
        return verifyAudit(ctx, env);
      case 'backup':
        return backupDb(ctx, env);
      case 'prune':
        return prune(ctx, env);
      case 'delete-workspace':
        return await deleteWorkspace(ctx, env.state, env.config.adapters.storage);
      case 'doctor':
        return doctor(ctx, env);
      case 'rotate-master-key':
        return rotateMasterKey(ctx, env);
      default:
        throw new UsageError(`Unknown admin subcommand '${sub}'`);
    }
  } catch (e) {
    if (e instanceof OmniflowError && !(e instanceof UsageError)) {
      ctx.err(`${ctx.style.red('error')}: ${e.message}\n`);
      return 1;
    }
    throw e;
  } finally {
    env.state.close();
  }
}

type AdminEnv = ReturnType<typeof open>;

async function createUser(ctx: CliContext, env: AdminEnv): Promise<number> {
  const { auth } = env;
  const s = ctx.style;
  const email = flag(ctx.args, 'email');
  if (!email)
    throw new UsageError('Usage: omniflow admin create-user --email <email> [--name <name>] [--role admin|operator|…]');
  const generated = `${randomToken(12)}Aa1`;
  const password = ctx.env.OMNIFLOW_NEW_PASSWORD ?? generated;
  const user = await auth.createUser(SYSTEM, {
    email,
    ...(flag(ctx.args, 'name') ? { name: flag(ctx.args, 'name')! } : {}),
    password,
    roles: rolesOf(ctx, 'operator'),
    mustChangePassword: password === generated,
  });
  emit(
    ctx,
    { id: user.id, email: user.email, roles: user.roles, ...(password === generated ? { password } : {}) },
    () => {
      const temporary =
        password === generated
          ? `\n  temporary password: ${s.bold(password)}\n  it must be changed at first sign-in`
          : '';
      return `${s.green('✓')} created ${user.email} (${user.roles.join(', ')})${temporary}`;
    },
  );
  return 0;
}

async function resetPassword(ctx: CliContext, env: AdminEnv): Promise<number> {
  const { state, auth } = env;
  const s = ctx.style;
  const email = flag(ctx.args, 'email');
  if (!email) throw new UsageError('Usage: omniflow admin reset-password --email <email>');
  const user = state.identity.findUsersByEmail(email)[0];
  if (!user) throw new UsageError(`No user with email ${email}`);
  const password = `${randomToken(12)}Aa1`;
  await auth.resetPassword(SYSTEM, user.id, password);
  emit(
    ctx,
    { email, password },
    () =>
      `${s.green('✓')} password reset for ${email}\n  temporary password: ${s.bold(password)}\n  it must be changed at first sign-in`,
  );
  return 0;
}

/**
 * Retention for the data that is safe to drop: the bytes of old runs' artifacts (the rows stay, marked
 * erased) and delivery bookkeeping that is already settled. The audit log and run records are never touched.
 */
function prune(ctx: CliContext, env: AdminEnv): number {
  const { state } = env;
  const s = ctx.style;
  const raw = flag(ctx.args, 'older-than-days');
  const days = raw === undefined ? Number.NaN : Number(raw);
  if (!Number.isInteger(days) || days < 1)
    throw new UsageError('Usage: omniflow admin prune --older-than-days <n> [--dry-run]   (n is a whole number ≥ 1)');
  const dryRun = has(ctx.args, 'dry-run');
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();

  const artifacts = state.artifacts.expired(cutoff);
  let erased = 0;
  if (!dryRun)
    for (const a of artifacts)
      if (state.artifacts.tombstone(a.tenant, a.ref, `retention: older than ${days} days`)) erased++;
  const stale = state.identity.staleUnconfirmedTenants(cutoff);
  if (!dryRun) for (const tenant of stale) state.identity.removeTenant(tenant);
  const outbox = dryRun ? undefined : state.nexora.pruneSent(cutoff);
  const deliveries = dryRun ? undefined : state.webhooks.pruneFinished(cutoff);

  const result = {
    cutoff,
    dryRun,
    artifacts: dryRun ? artifacts.length : erased,
    unconfirmedAccounts: stale.length,
    nexoraOutbox: outbox ?? null,
    webhookDeliveries: deliveries ?? null,
  };
  emit(
    ctx,
    result,
    () =>
      `${s.green('✓')} ${dryRun ? 'would erase' : 'erased'} ${result.artifacts} artifact(s) from runs finished before ${cutoff}` +
      `\n  ${dryRun ? 'would remove' : 'removed'} ${stale.length} sign-up(s) that never confirmed their email` +
      (dryRun
        ? ''
        : `\n  removed ${outbox} settled NEXORA outbox row(s) and ${deliveries} settled webhook delivery row(s)`) +
      '\n  the audit log and run records were not touched',
  );
  return 0;
}

function createApiKey(ctx: CliContext, env: AdminEnv): number {
  const { state, auth } = env;
  const s = ctx.style;
  const name = flag(ctx.args, 'name');
  if (!name)
    throw new UsageError('Usage: omniflow admin create-api-key --name <label> [--role operator] [--tenant default]');
  const tenant = flag(ctx.args, 'tenant') ?? 'default';
  if (!state.identity.getTenant(tenant)) throw new UsageError(`No such tenant '${tenant}'`);
  const { key, record } = auth.createApiKey({ ...SYSTEM, tenant }, { name, roles: rolesOf(ctx, 'operator') });
  emit(
    ctx,
    { id: record.id, key, roles: record.roles },
    () =>
      `${s.green('✓')} API key created (${record.roles.join(', ')})\n  ${s.bold(key)}\n  Store it now — it cannot be shown again.\n  export OMNIFLOW_API_KEY=${key}`,
  );
  return 0;
}

function listUsers(ctx: CliContext, env: AdminEnv): number {
  const { state } = env;
  const s = ctx.style;
  const users = state.identity.listUsers(flag(ctx.args, 'tenant') ?? 'default');
  emit(
    ctx,
    users.map(({ passwordHash: _p, ...u }: any) => u),
    () =>
      table(
        users.map((u) => [
          u.email,
          u.name ?? '',
          u.roles.join(','),
          u.disabled ? s.red('disabled') : s.green('active'),
        ]),
        ['EMAIL', 'NAME', 'ROLES', 'STATE'],
        s,
      ),
  );
  return 0;
}

function verifyAudit(ctx: CliContext, env: AdminEnv): number {
  const { state } = env;
  const s = ctx.style;
  const bad: Array<{ tenant: string; brokenAtSeq?: number; reason?: string }> = [];
  let checked = 0;
  for (const tenant of state.events.tenants()) {
    const r = state.events.verify(tenant);
    checked += r.checked;
    if (!r.ok)
      bad.push({
        tenant,
        ...(r.brokenAtSeq !== undefined ? { brokenAtSeq: r.brokenAtSeq } : {}),
        ...(r.reason ? { reason: r.reason } : {}),
      });
  }
  emit(ctx, { ok: bad.length === 0, checked, problems: bad }, () =>
    bad.length === 0
      ? `${s.green('✓')} audit log intact — ${checked} events verified`
      : bad
          .map((b) => `${s.red('✗')} tenant ${b.tenant}: tampering detected at event ${b.brokenAtSeq} (${b.reason})`)
          .join('\n'),
  );
  return bad.length === 0 ? 0 : 1;
}

function backupDb(ctx: CliContext, env: AdminEnv): number {
  const { state, dataDir } = env;
  const { storage } = env.config.adapters;
  const s = ctx.style;
  const dest = ctx.args.positionals[2];
  if (!dest) throw new UsageError('Usage: omniflow admin backup <destination-file>');
  const abs = resolve(ctx.cwd, dest);
  if (existsSync(abs)) throw new UsageError(`${dest} already exists; refusing to overwrite a backup`);
  mkdirSync(dirname(abs), { recursive: true });
  assertSeparateFrom(storage, dataDir, abs);
  const artifactsCopy = `${abs}.artifacts`;
  const filesCopy = `${abs}.files`;
  for (const copy of [artifactsCopy, filesCopy])
    if (existsSync(copy)) throw new UsageError(`${copy} already exists; refusing to mix two backups`);
  let files: number;
  try {
    state.db.backupTo(abs);
    // Large step outputs live in a content-addressed directory: copy it beside the database snapshot.
    const artifacts = join(dataDir, 'artifacts');
    if (existsSync(artifacts) && readdirSync(artifacts).length > 0)
      cpSync(artifacts, artifactsCopy, { recursive: true });
    files = backupFiles(storage, filesCopy);
  } catch (e) {
    // half a backup must not pass for a whole one
    for (const made of [abs, artifactsCopy, filesCopy]) rmSync(made, { recursive: true, force: true });
    throw e;
  }
  const bytes = statSync(abs).size;
  emit(
    ctx,
    { ok: true, file: abs, bytes, files },
    () =>
      `${s.green('✓')} backed up ${dataDir} to ${abs} (${(bytes / 1024).toFixed(0)} KiB, and ${files} file${plural(files)} that file-* steps wrote)\n  ${s.dim('The master key is NOT in the backup. Keep OMNIFLOW_MASTER_KEY (or data/master.key) safely elsewhere — without it stored secrets cannot be decrypted.')}`,
  );
  return 0;
}

function rotateMasterKey(ctx: CliContext, env: AdminEnv): number {
  const { config, state } = env;
  const s = ctx.style;
  if (config.masterKeySource === 'ephemeral')
    throw new UsageError(
      'No master key is available. Provide the new key in OMNIFLOW_MASTER_KEY and the old one(s) in OMNIFLOW_PREVIOUS_MASTER_KEYS.',
    );
  const keyring = createKeyring(config.masterKey, config.previousMasterKeys);
  const broker = new SecretBroker(state.secrets, keyring);
  const rewritten = broker.rotate(keyring);
  emit(
    ctx,
    { ok: true, rewritten },
    () =>
      `${s.green('✓')} ${rewritten} secret${rewritten === 1 ? '' : 's'} re-encrypted under the current master key\n  ${s.dim('Once every instance runs the new OMNIFLOW_MASTER_KEY you can drop OMNIFLOW_PREVIOUS_MASTER_KEYS.')}`,
  );
  return 0;
}

// ------------------------------------------------------------------ doctor
type Level = 'ok' | 'warn' | 'fail';

const plural = (n: number) => (n === 1 ? '' : 's');

const diskLevel = (freeMb: number): Level => {
  if (freeMb < 200) return 'fail';
  return freeMb < 1024 ? 'warn' : 'ok';
};
interface Check {
  level: Level;
  check: string;
  detail: string;
}

type Add = (level: Level, check: string, detail: string) => void;
type DoctorEnv = { config: ReturnType<typeof loadConfig>; state: State; dataDir: string };

/** A deployment health check: everything an operator would otherwise verify by hand. */
function doctor(ctx: CliContext, env: DoctorEnv): number {
  const checks: Check[] = [];
  const add: Add = (level, check, detail) => checks.push({ level, check, detail });
  const { config, state, dataDir } = env;
  checkDataDir(add, dataDir);
  checkDisk(add, dataDir);
  checkDatabase(add, state);
  checkAuditChain(add, state);
  checkSecrets(add, config, state, dataDir);
  checkMasterKeyFile(add, ctx, config, dataDir);
  checkAdministrators(add, state);
  if (config.environment === 'production') checkProduction(add, config);
  checkRiskyAdapters(add, config);
  return reportDoctor(ctx, checks);
}

function checkDataDir(add: Add, dataDir: string): void {
  try {
    accessSync(dataDir, constants.R_OK | constants.W_OK);
    const probe = join(dataDir, `.doctor-${process.pid}`);
    writeFileSync(probe, 'x');
    unlinkSync(probe);
    add('ok', 'data directory', `${dataDir} is readable and writable`);
  } catch (e) {
    add('fail', 'data directory', `${dataDir} is not writable: ${(e as Error).message}`);
  }
}

function checkDisk(add: Add, dataDir: string): void {
  try {
    const fs = statfsSync(dataDir);
    const freeMb = Math.round((fs.bavail * fs.bsize) / 1_048_576);
    add(diskLevel(freeMb), 'disk space', `${freeMb.toLocaleString('en')} MiB free`);
  } catch {
    /* not available on every platform */
  }
}

function checkDatabase(add: Add, state: State): void {
  const integrity = state.db.get<{ integrity_check: string }>('PRAGMA integrity_check')?.integrity_check;
  add(
    integrity === 'ok' ? 'ok' : 'fail',
    'database integrity',
    integrity === 'ok' ? 'SQLite integrity_check passed' : `SQLite reports: ${integrity}`,
  );
}

function checkAuditChain(add: Add, state: State): void {
  let chained = 0;
  const broken: string[] = [];
  for (const tenant of state.events.tenants()) {
    const v = state.events.verify(tenant);
    chained += v.checked;
    if (!v.ok) broken.push(`${tenant} at event ${v.brokenAtSeq}`);
  }
  add(
    broken.length ? 'fail' : 'ok',
    'audit log',
    broken.length
      ? `hash chain broken: ${broken.join('; ')}`
      : `${chained.toLocaleString('en')} events, hash chain intact`,
  );
}

function checkSecrets(add: Add, config: DoctorEnv['config'], state: State, dataDir: string): void {
  const keyring = createKeyring(config.masterKey, config.previousMasterKeys);
  const secrets = config.masterKeySource === 'ephemeral' ? [] : state.secrets.all();
  if (config.masterKeySource === 'ephemeral') {
    const n = state.secrets.all().length;
    const stored = n ? `${n} stored secret(s) could not be checked` : 'no secrets are stored yet';
    add(
      n ? 'fail' : 'warn',
      'master key',
      `not available to this command (no OMNIFLOW_MASTER_KEY and no ${join(dataDir, 'master.key')}); ${stored}`,
    );
  }
  let unreadable = 0;
  let old = 0;
  for (const rec of secrets) {
    if (rec.keyId !== keyring.primaryId) old++;
    try {
      decryptSecret(keyring, rec.tenant, rec.name, rec.cipher);
    } catch {
      unreadable++;
    }
  }
  if (unreadable)
    add(
      'fail',
      'secrets',
      `${unreadable} of ${secrets.length} cannot be decrypted with the configured master key(s) — is OMNIFLOW_MASTER_KEY the one they were written with?`,
    );
  else if (old)
    add('warn', 'secrets', `${old} secret(s) still use an older master key; run 'omniflow admin rotate-master-key'`);
  else if (config.masterKeySource !== 'ephemeral')
    add('ok', 'secrets', `${secrets.length} stored, all readable with the current master key`);
}

function checkMasterKeyFile(add: Add, ctx: CliContext, config: DoctorEnv['config'], dataDir: string): void {
  const keyFile = join(dataDir, 'master.key');
  if (config.masterKeySource === 'ephemeral') {
    /* reported above */
  } else if (ctx.env.OMNIFLOW_MASTER_KEY) add('ok', 'master key', 'supplied through OMNIFLOW_MASTER_KEY');
  else if (existsSync(keyFile)) {
    const loose = (statSync(keyFile).mode & 0o077) !== 0;
    const production = config.environment === 'production';
    if (loose) add('fail', 'master key', `${keyFile} is readable by other users (chmod 600)`);
    else {
      const advice = production
        ? ' — in production, supply OMNIFLOW_MASTER_KEY from a secret manager and keep a copy off this host'
        : '';
      add(production ? 'warn' : 'ok', 'master key', `generated key in ${keyFile}${advice}`);
    }
  }
}

function checkAdministrators(add: Add, state: State): void {
  const admins = state.identity.listUsers('default').filter((u) => u.roles.includes('admin') && !u.disabled);
  if (admins.length) add('ok', 'administrators', `${admins.length} active admin${plural(admins.length)}`);
  else add('fail', 'administrators', 'no active administrator — run: omniflow admin create-user --role admin');
}

function checkProduction(add: Add, config: DoctorEnv['config']): void {
  if (!config.publicUrl.startsWith('https://'))
    add(
      'warn',
      'HTTPS',
      `OMNIFLOW_PUBLIC_URL is ${config.publicUrl}: session cookies will not be marked Secure. Put a TLS-terminating proxy in front and set an https:// URL.`,
    );
  else if (!config.trustProxy)
    add(
      'warn',
      'reverse proxy',
      "OMNIFLOW_PUBLIC_URL is https but OMNIFLOW_TRUST_PROXY is off: rate limits and audit will see the proxy's address, not the client's",
    );
  else add('ok', 'HTTPS', 'public URL is https and the proxy is trusted');
  add(
    'ok',
    'metrics',
    config.metricsToken
      ? '/metrics accepts the OMNIFLOW_METRICS_TOKEN bearer token'
      : '/metrics needs an API key with audit access (set OMNIFLOW_METRICS_TOKEN for a dedicated scrape token)',
  );
  add(
    config.alertChannels.length ? 'ok' : 'warn',
    'alerting',
    config.alertChannels.length
      ? `alerts go to: ${config.alertChannels.join(', ')}`
      : 'no OMNIFLOW_ALERT_CHANNELS: alerts are only visible in the console',
  );
}

function checkRiskyAdapters(add: Add, config: DoctorEnv['config']): void {
  if (config.adapters.shell.allowedCommands.length)
    add(
      'warn',
      'shell capability',
      `enabled for ${config.adapters.shell.allowedCommands.length} executable(s); run OmniFlow in a network-restricted container`,
    );
  if (config.adapters.allowPrivateNetworks)
    add(
      'warn',
      'private network egress',
      'OMNIFLOW_ALLOW_PRIVATE_EGRESS is on: allow-listed hosts may resolve to private addresses',
    );
}

function reportDoctor(ctx: CliContext, checks: Check[]): number {
  const s = ctx.style;
  const failed = checks.filter((c) => c.level === 'fail').length;
  const warned = checks.filter((c) => c.level === 'warn').length;
  const mark = (level: Level) => {
    if (level === 'ok') return s.green('✓');
    return level === 'warn' ? s.yellow('!') : s.red('✗');
  };
  const warnings = warned ? s.yellow(` — ${warned} warning${plural(warned)}`) : '';
  const summary = failed ? s.red(`${failed} problem${plural(failed)} need attention`) : s.green('Healthy') + warnings;
  emit(ctx, { ok: failed === 0, failed, warnings: warned, checks }, () =>
    [...checks.map((c) => `${mark(c.level)} ${s.bold(c.check.padEnd(22))} ${c.detail}`), '', summary].join('\n'),
  );
  return failed === 0 ? 0 : 1;
}

// ----------------------------------------------------------------- restore
/**
 * Restore a snapshot made by `admin backup`. Refuses to touch a database that a running server holds,
 * verifies the snapshot first (integrity and audit chain), and keeps the previous database and files beside it.
 */
function restore(ctx: CliContext): number {
  const s = ctx.style;
  const src = ctx.args.positionals[2];
  if (!src) throw new UsageError('Usage: omniflow admin restore <backup-file> [--yes]   (stop the server first)');
  const from = resolve(ctx.cwd, src);
  if (!existsSync(from)) throw new UsageError(`No such backup: ${src}`);
  const dataDir = resolve(ctx.cwd, flag(ctx.args, 'data-dir') ?? ctx.env.OMNIFLOW_DATA_DIR ?? './data');
  const target = join(dataDir, 'omniflow.db');
  const storage = storageRoots(ctx.env, ctx.cwd, dataDir);

  // 1. verify the snapshot on a scratch copy, so the original is never modified (opening migrates)
  const scratch = mkdtempSync(join(tmpdir(), 'omniflow-restore-'));
  try {
    const copy = join(scratch, 'snapshot.db');
    copyFileSync(from, copy);
    const state = openState({ dbPath: copy, artifactDir: join(scratch, 'artifacts') });
    try {
      const ok = state.db.get<{ integrity_check: string }>('PRAGMA integrity_check')?.integrity_check;
      if (ok !== 'ok') throw new UsageError(`The backup is damaged (integrity_check: ${ok})`);
      for (const tenant of state.events.tenants()) {
        const v = state.events.verify(tenant);
        if (!v.ok)
          throw new UsageError(
            `The backup's audit log for tenant '${tenant}' fails verification at event ${v.brokenAtSeq}: ${v.reason}. Refusing to restore it.`,
          );
      }
    } finally {
      state.close();
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  // 2. make sure nothing is using the live database
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const aside = `${target}.pre-restore-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  let previous: string | undefined;
  if (existsSync(target)) {
    if (!has(ctx.args, 'yes'))
      throw new UsageError(
        `${target} already exists. Re-run with --yes to replace it (the old database is kept as omniflow.db.pre-restore-*).`,
      );
    const live = new DatabaseSync(target);
    try {
      live.exec('BEGIN EXCLUSIVE');
      live.exec('ROLLBACK');
      live.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      live.close();
      throw new UsageError('The database is in use. Stop the OmniFlow server before restoring.');
    }
    live.close();
    previous = aside;
    renameSync(target, previous);
  }
  for (const ext of ['-wal', '-shm']) rmSync(`${target}${ext}`, { force: true });

  // 3. put the snapshot (with its artifacts and files) in place
  copyFileSync(from, target);
  chmodSync(target, 0o600);
  const artifacts = `${from}.artifacts`;
  if (existsSync(artifacts)) cpSync(artifacts, join(dataDir, 'artifacts'), { recursive: true });
  const files = restoreFiles(storage, `${from}.files`, `${aside}.files`, previous !== undefined);

  emit(ctx, { ok: true, restored: target, previous: previous ?? null, files: files?.files ?? null }, () =>
    [
      `${s.green('✓')} restored ${from} → ${target}`,
      previous ? `  previous database kept at ${previous}` : '',
      files
        ? `  ${files.files} file${plural(files.files)} of file-* steps restored`
        : '  this backup holds no files of file-* steps; those on disk were left as they are',
      files?.keptAside ? `  previous files kept in ${aside}.files` : '',
      '  Start the server, then run: omniflow admin doctor',
      s.dim('  Secrets in the snapshot can only be read with the master key they were written with.'),
    ]
      .filter(Boolean)
      .join('\n'),
  );
  return 0;
}
