import { ConflictError, ValidationError } from '../core/index.ts';
import type { NexoraOrg, State, UserRecord } from '../state/index.ts';
import { omniflowRoles } from './roles.ts';
import type { VerifiedIdentity } from './types.ts';

const ORG_ID = /^[A-Za-z0-9_-]{1,100}$/;

/** The organisation's own workspace (tenant), created on its first sign-in. */
export function provisionOrg(st: State, orgId: string, name = `NEXORA organisation ${orgId}`): NexoraOrg {
  if (!ORG_ID.test(orgId)) {
    throw new ValidationError('Invalid organisation id', [
      { path: 'orgId', code: 'INVALID_ORG', message: 'Organisation ids may only use letters, digits, - and _' },
    ]);
  }
  return st.db.transaction(() => {
    const existing = st.nexora.getOrg(orgId);
    if (existing) return existing;
    const tenant = `nx_${orgId}`;
    st.identity.ensureTenant(tenant, name);
    const org = st.nexora.insertOrg(orgId, tenant, 'free');
    st.events.append({ tenant, type: 'system.started', data: { nexoraOrg: orgId, provisioned: true } });
    return org;
  });
}

/**
 * The person's user in that workspace, created on their first sign-in. NEXORA's role is applied on every sign-in, or
 * with `onRoleChange` only when it changed there, so roles an administrator granted in OmniFlow survive.
 */
export function provisionUser(
  st: State,
  org: NexoraOrg,
  id: VerifiedIdentity,
  opts: { onRoleChange?: boolean } = {},
): UserRecord {
  const roles = omniflowRoles(id.role);
  return st.db.transaction(() => {
    const link = st.nexora.getIdentity(org.orgId, id.userId);
    if (link) {
      if (!opts.onRoleChange || link.role !== id.role) st.identity.updateUser(link.userId, { roles });
      st.nexora.upsertIdentity({ ...link, role: id.role });
      return st.identity.getUser(link.userId)!;
    }
    if (st.identity.getUserByEmail(org.tenant, id.email)) {
      throw new ConflictError('A different NEXORA user already uses this email in this organisation');
    }
    const user = st.identity.createUser({ tenant: org.tenant, email: id.email, name: id.name, roles });
    st.nexora.upsertIdentity({
      orgId: org.orgId,
      externalUserId: id.userId,
      tenant: org.tenant,
      userId: user.id,
      role: id.role,
    });
    return user;
  });
}
