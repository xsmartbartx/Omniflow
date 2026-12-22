import { createHmac, timingSafeEqual } from 'node:crypto';
import { AuthenticationError, type Logger, nullLogger, ValidationError } from '../core/index.ts';
import type { State } from '../state/index.ts';
import { isPlanId, type PlanId } from './catalog.ts';

/**
 * NEXORA Core tells OmniFlow which plan each NEXORA organisation has. Core owns billing for every NEXORA product
 * (checkout, customer portal and the Stripe webhook live there; see NEXORA's ADR-0021). Two paths, both signed with
 * the shared NEXORA_SYNC_SECRET (Core's OMNIFLOW_SYNC_SECRET), keep OmniFlow in step:
 *
 * - push: Core calls POST /api/internal/org-plan when a subscription changes, signed as
 *   hex(HMAC-SHA256(secret, "<unix-seconds>.<body>")) in X-Nexora-Signature, with X-Nexora-Timestamp.
 * - pull: on a schedule OmniFlow reads GET /v1/internal/entitlements/omniflow, signed over
 *   "<unix-seconds>.GET <path>". An organisation Core does not list is on Free. This heals a missed push.
 *
 * Plans are stored per organisation id, so one bought before the organisation first signs in applies when it does.
 * An update older (as_of) than the one already applied is ignored.
 */
export const PULL_PATH = '/v1/internal/entitlements/omniflow';
const MAX_SKEW_SECONDS = 300;
const ORG_ID = /^org_[A-Za-z0-9]{10,64}$/;

const hmac = (secret: string, message: string): string => createHmac('sha256', secret).update(message).digest('hex');

export const signPull = (secret: string, timestamp: number): string => hmac(secret, `${timestamp}.GET ${PULL_PATH}`);

export function verifyPush(
  secret: string,
  input: { timestamp: string | undefined; signature: string | undefined; body: string },
  now: number = Date.now(),
): boolean {
  const { timestamp, signature, body } = input;
  if (!timestamp || !signature || !/^\d{1,12}$/.test(timestamp)) return false;
  if (Math.abs(now / 1000 - Number(timestamp)) > MAX_SKEW_SECONDS) return false;
  const expected = Buffer.from(hmac(secret, `${timestamp}.${body}`), 'hex');
  const given = Buffer.from(signature, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

interface PlanUpdate {
  orgId: string;
  plan: PlanId;
  asOf: number;
  currentPeriodEnd: number | null;
  complimentary: boolean;
}

const isSeconds = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) < 1e11;

/** A well-formed update, or undefined. Accepts both the pushed (`clerk_org_id`) and the listed (`org_id`) shape. */
function parseUpdate(raw: unknown, asOf: unknown): PlanUpdate | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  const orgId = r.clerk_org_id ?? r.org_id;
  const end = r.current_period_end ?? null;
  const complimentary = r.complimentary ?? false;
  if (typeof orgId !== 'string' || !ORG_ID.test(orgId) || !isPlanId(r.plan_id) || !isSeconds(asOf)) return undefined;
  if (r.product !== undefined && r.product !== 'omniflow') return undefined;
  if ((end !== null && !isSeconds(end)) || typeof complimentary !== 'boolean') return undefined;
  return { orgId, plan: r.plan_id, asOf, currentPeriodEnd: end, complimentary };
}

export type ApplyStatus = 'applied' | 'pending' | 'stale';
export interface PullCounts {
  applied: number;
  pending: number;
  stale: number;
  freed: number;
  skipped: number;
}

export class CorePlans {
  private readonly st: State;
  private readonly secret: string;
  private readonly apiUrl: string;
  private readonly log: Logger;
  private readonly fetchImpl: typeof fetch;
  private timers: NodeJS.Timeout[] = [];

  constructor(state: State, opts: { secret: string; apiUrl: string; log?: Logger; fetch?: typeof fetch }) {
    this.st = state;
    this.secret = opts.secret;
    this.apiUrl = opts.apiUrl.replace(/\/+$/, '');
    this.log = opts.log ?? nullLogger;
    this.fetchImpl = opts.fetch ?? fetch;
  }

  /** A signed push from Core: verified over the exact bytes received, then applied. */
  receive(body: string, headers: { timestamp: string | undefined; signature: string | undefined }): ApplyStatus {
    if (!verifyPush(this.secret, { ...headers, body })) throw new AuthenticationError('Invalid signature');
    let raw: unknown;
    try {
      raw = JSON.parse(body);
    } catch {
      raw = undefined;
    }
    const update = parseUpdate(raw, (raw as { as_of?: unknown } | null | undefined)?.as_of);
    if (!update)
      throw new ValidationError('Invalid plan update', [
        { path: 'body', code: 'INVALID_PLAN_UPDATE', message: 'Expected a plan update for an OmniFlow organisation' },
      ]);
    return this.st.db.transaction(() => this.apply(update));
  }

  private apply(u: PlanUpdate): ApplyStatus {
    const before = this.st.nexora.getCorePlan(u.orgId)?.plan ?? 'free';
    if (!this.st.nexora.putCorePlan(u)) return 'stale';
    const org = this.st.nexora.getOrg(u.orgId);
    if (!org) return 'pending';
    if (before !== u.plan)
      this.st.events.append({
        tenant: org.tenant,
        type: 'billing.plan-changed',
        actor: { type: 'system', id: 'system:nexora-core', name: 'NEXORA Core' },
        data: { plan: u.plan, from: before, complimentary: u.complimentary },
      });
    return 'applied';
  }

  /** Apply Core's full list as of `asOf`. An organisation on a stored paid plan that is no longer listed goes to Free. */
  applyList(entitlements: unknown[], asOf: number): PullCounts {
    const counts: PullCounts = { applied: 0, pending: 0, stale: 0, freed: 0, skipped: 0 };
    this.st.db.transaction(() => {
      const listed = new Set<string>();
      let unidentified = false;
      for (const raw of entitlements) {
        const orgId = (raw as { org_id?: unknown } | null)?.org_id;
        // Listed but unreadable (a plan this version does not know): keep what it has rather than drop it to Free.
        if (typeof orgId === 'string') listed.add(orgId);
        else unidentified = true;
        const update = parseUpdate(raw, asOf);
        if (update) counts[this.apply(update)]++;
        else counts.skipped++;
      }
      // Whoever an entry without an id was about would look absent, so nobody is freed over such a list.
      if (unidentified) return;
      for (const orgId of this.st.nexora.paidCorePlanOrgs()) {
        if (listed.has(orgId)) continue;
        const status = this.apply({ orgId, plan: 'free', asOf, currentPeriodEnd: null, complimentary: false });
        if (status !== 'stale') counts.freed++;
      }
      // The list also confirms who is Free, so an older update that arrives late stays ignored.
      this.st.nexora.confirmFreeCorePlans(asOf);
    });
    return counts;
  }

  /** One pull. When Core cannot be read nothing changes: an outage must not drop paid plans to Free. */
  async sync(): Promise<PullCounts | undefined> {
    const started = Math.floor(Date.now() / 1000);
    try {
      const res = await this.fetchImpl(`${this.apiUrl}${PULL_PATH}`, {
        headers: { 'x-nexora-timestamp': String(started), 'x-nexora-signature': signPull(this.secret, started) },
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      });
      if (res.status !== 200) throw new Error(`NEXORA Core answered HTTP ${res.status}`);
      const list = ((await res.json()) as { entitlements?: unknown } | null)?.entitlements;
      if (!Array.isArray(list)) throw new Error('NEXORA Core sent an unexpected body');
      const counts = this.applyList(list, started);
      this.log.info('plans pulled from NEXORA Core', { ...counts });
      return counts;
    } catch (e) {
      this.log.warn('could not pull plans from NEXORA Core; the last known plans stay in force', { error: e });
      return undefined;
    }
  }

  start(everyMs: number): void {
    const run = () => void this.sync();
    this.timers = [setTimeout(run, 5_000), setInterval(run, everyMs)];
    for (const t of this.timers) t.unref();
  }

  stop(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
  }
}
