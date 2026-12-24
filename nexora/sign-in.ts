import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { ConflictError } from '../core/index.ts';
import type { State, UserRecord } from '../state/index.ts';
import { provisionOrg, provisionUser } from './provision.ts';

/**
 * "Continue with NEXORA" for a standalone install. account.onenexora.com/sso/omniflow sends a signed-in NEXORA user
 * here with a two-minute, one-time HS256 token naming them, their organisation and their role in it. The organisation
 * gets a workspace of its own (tenant `nx_<org>`), and that link is what puts the workspace on the plan the
 * organisation bought in NEXORA. Accounts are never matched by email: a workspace made by email sign-up stays separate.
 *
 * A sign-in completes only in the browser that started it: starting puts a random state in a short-lived cookie and
 * sends it to the account app, which signs it into the token (claim `state`) and returns it in the address. Both must
 * match the cookie.
 */
export type SignInError = 'link' | 'used' | 'conflict' | 'disabled';

export class NexoraSignInError extends Error {
  readonly reason: SignInError;
  constructor(reason: SignInError) {
    super(`NEXORA sign-in refused: ${reason}`);
    this.reason = reason;
  }
}

const AUDIENCE = 'omniflow';
/** The token lives two minutes; anything claiming much longer was not made by the hand-off. */
const MAX_TTL_SECONDS = 600;
const CLOCK_SKEW_SECONDS = 60;
/** Time to come back from the account app. */
export const SIGN_IN_STATE_TTL_SECONDS = 600;

/** A new state, and the account app's address for it. `signInUrl` comes from the configuration, never from a request. */
export function startNexoraSignIn(signInUrl: string): { state: string; location: string } {
  const state = randomBytes(32).toString('base64url');
  const location = new URL(signInUrl);
  location.searchParams.set('state', state);
  return { state, location: location.toString() };
}

const digest = (v: string) => createHash('sha256').update(v).digest();
const sameState = (v: unknown, started: string) =>
  typeof v === 'string' && started !== '' && timingSafeEqual(digest(v), digest(started));

interface Claims {
  sub: string;
  email: string;
  name?: string;
  org: string;
  orgName?: string;
  role: 'admin' | 'viewer';
  jti: string;
  exp: number;
  state?: string;
}

function decode(part: string | undefined): Record<string, unknown> | undefined {
  try {
    const v: unknown = JSON.parse(Buffer.from(part ?? '', 'base64url').toString('utf8'));
    return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}
const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;

export function verifySignInToken(token: string, secret: string, now: number = Date.now()): Claims {
  const refuse = () => new NexoraSignInError('link');
  const parts = token.split('.');
  if (parts.length !== 3 || token.length > 4096) throw refuse();
  const [head, body, sig] = parts as [string, string, string];
  const expected = createHmac('sha256', secret).update(`${head}.${body}`).digest();
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw refuse();
  const c = decode(body);
  if (decode(head)?.alg !== 'HS256' || !c || c.aud !== AUDIENCE) throw refuse();
  const seconds = now / 1000;
  if (typeof c.exp !== 'number' || c.exp <= seconds || c.exp > seconds + MAX_TTL_SECONDS) throw refuse();
  if (typeof c.iat !== 'number' || c.iat > seconds + CLOCK_SKEW_SECONDS) throw refuse();
  if (!text(c.sub, 100) || !text(c.jti, 100) || c.jti.length < 8) throw refuse();
  if (!text(c.email, 254) || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(c.email)) throw refuse();
  if (!text(c.org, 100) || !/^(org|personal)_[A-Za-z0-9_]+$/.test(c.org)) throw refuse();
  return {
    sub: c.sub,
    email: c.email,
    ...(text(c.name, 100) ? { name: c.name } : {}),
    org: c.org,
    ...(text(c.orgName, 100) ? { orgName: c.orgName } : {}),
    role: c.role === 'admin' ? 'admin' : 'viewer',
    jti: c.jti,
    exp: c.exp,
    ...(text(c.state, 128) ? { state: c.state } : {}),
  };
}

/**
 * Verify the token, use it up, and return the person's user in their organisation's workspace. `state` came back in the
 * address; `started` is what this browser's cookie holds.
 */
export function signInWithNexora(
  st: State,
  token: string,
  secret: string,
  browser: { state: string; started: string },
): UserRecord {
  const c = verifySignInToken(token, secret);
  if (!sameState(browser.state, browser.started) || !sameState(c.state, browser.started))
    throw new NexoraSignInError('link');
  if (!st.nexora.useSignInToken(c.jti, new Date(c.exp * 1000).toISOString())) throw new NexoraSignInError('used');
  const org = provisionOrg(st, c.org, c.orgName);
  let user: UserRecord;
  try {
    user = provisionUser(
      st,
      org,
      { orgId: c.org, userId: c.sub, email: c.email, name: c.name ?? c.email, role: c.role },
      { onRoleChange: true },
    );
  } catch (e) {
    if (e instanceof ConflictError) throw new NexoraSignInError('conflict');
    throw e;
  }
  if (user.disabled || org.status !== 'active' || st.identity.getTenant(org.tenant)?.disabled)
    throw new NexoraSignInError('disabled');
  return user;
}
