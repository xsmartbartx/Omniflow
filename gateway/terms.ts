import { ConflictError, ForbiddenError, OmniflowError, ValidationError } from '../core/index.ts';
import type { Principal } from '../schemas/index.ts';
import type { OmniFlow } from './context.ts';

/**
 * Terms acceptance for people who sign in with NEXORA. (Sign-up by email asks on its own form.) Until they accept the
 * current version, their session may only read who they are, accept, and sign out; `registerRoutes` enforces it.
 * API keys and password accounts are not asked.
 */

/** The date on the published Terms of Service. Change it with the pages: everyone is then asked again. */
export const TERMS_VERSION = '2026-12-24';
const TERMS_URL = 'https://www.omniflow.onenexora.com/terms.html';
const PRIVACY_URL = 'https://www.omniflow.onenexora.com/privacy.html';

export interface Terms {
  version: string;
  termsUrl: string;
  privacyUrl: string;
}

class TermsNotAcceptedError extends OmniflowError {
  constructor(terms: Terms) {
    super('TERMS_NOT_ACCEPTED', 'Accept the current Terms of Service to continue', {
      errorClass: 'authorisation',
      details: { ...terms },
    });
  }
}

const signsInWithNexora = (app: OmniFlow, principal: Principal): boolean =>
  app.config.nexoraSignIn !== undefined &&
  principal.type === 'user' &&
  app.state.nexora.getIdentityByUser(principal.id) !== undefined;

/** The terms this person still has to accept; undefined when there is nothing to ask. */
export function termsToAccept(app: OmniFlow, principal: Principal): Terms | undefined {
  if (!signsInWithNexora(app, principal)) return undefined;
  if (app.state.identity.getTermsAcceptance(principal.id, TERMS_VERSION)) return undefined;
  const { termsUrl = TERMS_URL, privacyUrl = PRIVACY_URL } = app.config.signup;
  return { version: TERMS_VERSION, termsUrl, privacyUrl };
}

/** Refuse a call from someone who still has terms to accept. */
export function requireAcceptedTerms(app: OmniFlow, principal: Principal): void {
  const terms = termsToAccept(app, principal);
  if (terms) throw new TermsNotAcceptedError(terms);
}

/** Record that this person accepted the terms they were shown. Accepting the same version again changes nothing. */
export function acceptTerms(
  app: OmniFlow,
  principal: Principal,
  given: { acceptTerms: boolean; version: string },
): void {
  if (!signsInWithNexora(app, principal))
    throw new ForbiddenError('Only people who sign in with NEXORA accept the terms here');
  if (!given.acceptTerms)
    throw new ValidationError('You must accept the terms and confirm that you have read the privacy policy', [
      { path: 'acceptTerms', code: 'TERMS_NOT_ACCEPTED', message: 'Accept the terms to continue' },
    ]);
  if (given.version !== TERMS_VERSION)
    throw new ConflictError('The terms have changed since this page was opened. Reload it to read the current ones.');
  const terms = termsToAccept(app, principal);
  if (!terms) return;
  app.state.db.transaction(() => {
    if (!app.state.identity.acceptTerms({ userId: principal.id, tenant: principal.tenant, ...terms })) return;
    app.state.events.append({
      tenant: principal.tenant,
      type: 'auth.terms-accepted',
      actor: { type: principal.type, id: principal.id, name: principal.name },
      data: { userId: principal.id, ...terms },
    });
  });
}
