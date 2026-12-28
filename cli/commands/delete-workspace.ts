import { type AdapterConfig, eraseWorkspaceFiles, hasWorkspaceFiles } from '../../capabilities/index.ts';
import { ConflictError, OmniflowError } from '../../core/index.ts';
import { ACTIVE_RUN_STATUSES, type State } from '../../state/index.ts';
import { flag, has, UsageError } from '../args.ts';
import { type CliContext, emit } from '../context.ts';

type Storage = AdapterConfig['storage'];

const USAGE = 'Usage: omniflow admin delete-workspace <workspace-id> [--confirm <workspace-id>] [--allow-paid-plan]';
/** Long enough for a request the server was already answering to finish writing. */
const SETTLE_MS = 1_000;

interface Workspace {
  id: string;
  name: string;
  /** Absent for a workspace made by sign-up. */
  orgId?: string;
  plan: string;
  unfinishedRuns: number;
  /** Whether `file-*` steps left files. */
  files: boolean;
  /** Rows by table. */
  rows: Record<string, number>;
}

/** The workspace as it is now; undefined when there is none. */
function inspect(state: State, storage: Storage, id: string): Workspace | undefined {
  const tenant = state.identity.getTenant(id);
  if (!tenant) return undefined;
  const org = state.nexora.getOrgByTenant(id);
  if (!org && !id.startsWith('acct-'))
    throw new UsageError(`'${id}' was not made through NEXORA or by sign-up, so this command does not delete it`);
  // the plan NEXORA Core sold, or in nexora mode the one kept on the organisation
  const sold = org ? state.nexora.getCorePlan(org.orgId)?.plan : undefined;
  return {
    id,
    name: tenant.name,
    ...(org ? { orgId: org.orgId } : {}),
    plan: sold && sold !== 'free' ? sold : (org?.plan ?? 'free'),
    unfinishedRuns: state.runs.countRuns({ tenant: id, status: ['queued', ...ACTIVE_RUN_STATUSES] }),
    files: hasWorkspaceFiles(storage, id),
    rows: state.identity.ownedRows(id),
  };
}

/** Why this workspace may not be deleted now; undefined when it may. */
function refusal(w: Workspace, allowPaid: boolean): string | undefined {
  if (w.plan !== 'free' && !allowPaid)
    return `Workspace ${w.id} is on the paid ${w.plan} plan. Deleting it does not cancel the subscription: cancel that in NEXORA first, or add --allow-paid-plan`;
  if (w.unfinishedRuns > 0)
    return `Workspace ${w.id} has ${w.unfinishedRuns} unfinished run(s). Let them finish or cancel them, then try again (see docs/operations.md, Deleting a workspace)`;
  return undefined;
}

const lines = (rows: Record<string, number>) => Object.entries(rows).map(([name, n]) => `    ${name.padEnd(26)} ${n}`);

/**
 * Erase one customer's workspace on request. Safe beside a running server: the checks, the audit event and the erasure
 * are one transaction, and a second pass removes what a request already in progress wrote just after it. Running it
 * again finishes a deletion that was interrupted.
 */
export async function deleteWorkspace(ctx: CliContext, state: State, storage: Storage): Promise<number> {
  const s = ctx.style;
  const id = ctx.args.positionals[2];
  if (!id) throw new UsageError(USAGE);
  if (id === 'default') throw new UsageError("The operator's own 'default' workspace cannot be deleted");
  const confirm = flag(ctx.args, 'confirm');
  if (confirm !== undefined && confirm !== id)
    throw new UsageError(`--confirm must repeat the workspace id (${id}). Nothing was changed`);
  const erase = confirm !== undefined && !has(ctx.args, 'dry-run');
  const allowPaid = has(ctx.args, 'allow-paid-plan');

  const found = inspect(state, storage, id);
  if (!found) return leftovers(ctx, state, storage, id, erase);
  const refused = refusal(found, allowPaid);
  if (!erase) {
    const madeBy = found.orgId ? `NEXORA organisation ${found.orgId}` : 'made by sign-up';
    const command = `omniflow admin delete-workspace ${id} --confirm ${id}${allowPaid ? ' --allow-paid-plan' : ''}`;
    emit(ctx, { deleted: false, ...found, refused: refused ?? null }, () =>
      [
        `${s.bold(found.id)} (${found.name}), ${madeBy}, ${found.plan} plan`,
        `  would erase these rows, the stored files of its runs, and the files its file-* steps wrote (${found.files ? 'there are some' : 'none'}):`,
        ...lines(found.rows),
        '  the audit log keeps its events, including email addresses',
        refused ? s.yellow(`  ${refused}`) : `  Nothing was changed. To erase it for good:\n  ${command}`,
      ].join('\n'),
    );
    return 0;
  }

  const gone = state.db.transaction(() => {
    const now = inspect(state, storage, id); // again, under the write lock: a run may have started meanwhile
    if (!now) throw new ConflictError(`Workspace ${id} was deleted meanwhile`);
    const why = refusal(now, allowPaid);
    if (why) throw new ConflictError(why);
    // in the operator's own log, where they can find and export it; the workspace's chain stays as it was
    state.events.append({
      tenant: 'default',
      type: 'auth.workspace-deleted',
      actor: { type: 'system', id: 'system:cli', name: 'omniflow-cli' },
      data: {
        workspace: id,
        plan: now.plan,
        people: now.rows.users ?? 0,
        workflows: now.rows.workflow_settings ?? 0,
        runs: now.rows.runs ?? 0,
      },
    });
    state.identity.removeTenant(id);
    if (now.orgId) state.nexora.deleteCorePlan(now.orgId);
    return { ...now, problem: eraseFiles(state, storage, id) };
  });
  await ctx.sleep(SETTLE_MS);
  const swept = sweep(state, storage, id);
  const problem = swept.erased ? swept.problem : gone.problem;
  if (problem) throw notErased(id, problem, !swept.erased);

  const { problem: _, ...shown } = gone;
  emit(ctx, { deleted: true, ...shown }, () =>
    [
      `${s.green('✓')} deleted workspace ${id} (${gone.name})`,
      ...lines(gone.rows),
      '  the audit log keeps its events; the deletion is recorded in the default workspace',
      '  Backups made before now still hold it.',
    ].join('\n'),
  );
  return 0;
}

/**
 * Every byte on disk: the stored files of its runs, and those its `file-*` steps wrote. Called last under the write lock,
 * so nobody can sign in to a new workspace with the same id before the files of the old one are gone. Returns why some
 * are left instead of throwing: that would bring the workspace back in the database without the files already erased.
 */
function eraseFiles(state: State, storage: Storage, id: string): string | undefined {
  let problem: string | undefined;
  for (const erase of [() => state.artifacts.eraseTenantFiles(id), () => eraseWorkspaceFiles(storage, id)]) {
    try {
      erase();
    } catch (e) {
      problem ??= (e as Error).message;
    }
  }
  return problem;
}

/** The workspace is deleted, but not all of its files. */
function notErased(id: string, problem: string, existsAgain: boolean): OmniflowError {
  const next = existsAgain
    ? 'Someone has signed in to a new workspace with this id, so remove the old files by hand (see docs/operations.md, Files of each workspace)'
    : 'Run the same command again to remove what is left';
  return new OmniflowError(
    'FILES_NOT_ERASED',
    `Workspace ${id} was deleted, but some of its files could not be erased: ${problem}. ${next}`,
    { errorClass: 'systemic' },
  );
}

/** Erase what is left of a workspace that no longer exists. Nothing is erased if it exists again. */
function sweep(state: State, storage: Storage, id: string): { erased: boolean; problem?: string | undefined } {
  return state.db.transaction(() => {
    if (state.identity.getTenant(id)) return { erased: false };
    state.identity.removeTenant(id);
    return { erased: true, problem: eraseFiles(state, storage, id) };
  });
}

/** The workspace is gone. Something may remain if an earlier deletion was interrupted. */
function leftovers(ctx: CliContext, state: State, storage: Storage, id: string, erase: boolean): number {
  const s = ctx.style;
  const rows = state.identity.ownedRows(id);
  const files = state.artifacts.hasTenantFiles(id) || hasWorkspaceFiles(storage, id);
  // '_' holds platform-wide settings, so only ids of customers' workspaces count
  if (!/^(nx_|acct-)/.test(id) || (Object.keys(rows).length === 0 && !files))
    throw new UsageError(`No such workspace: ${id}`);
  if (erase) {
    const swept = sweep(state, storage, id);
    if (!swept.erased)
      throw new ConflictError(`Workspace ${id} exists again: someone signed in to it meanwhile. Nothing was erased`);
    if (swept.problem) throw notErased(id, swept.problem, false);
  }
  emit(ctx, { deleted: erase, id, leftovers: { rows, files } }, () =>
    [
      `${erase ? s.green('✓') : s.yellow('!')} ${id} was deleted before; ${erase ? 'erased what was left' : 'this is left'}:`,
      ...lines(rows),
      ...(files ? ['    stored files'] : []),
      ...(erase ? [] : [`  To erase it: omniflow admin delete-workspace ${id} --confirm ${id}`]),
    ].join('\n'),
  );
  return 0;
}
