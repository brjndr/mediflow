import { http, HttpResponse } from 'msw';
import {
  currentPolicy,
  currentSession,
  MOCK_PASSWORD,
  mockMfaEnabledFor,
  onMockReset,
  setMockLanguage,
  setMockMfa,
  setTenantFeature,
  TENANT_IDS,
} from '../db';
import { error, unauthenticated } from '../respond';
import { mockRoleRequiresMfa } from './roles';

/** The only code the mock accepts, from an authenticator or as a recovery code. */
export const MOCK_MFA_CODE = '123456';
export const MOCK_SECRET = 'JBSWY3DPEHPK3PXP';
export const MOCK_RECOVERY_CODES = ['mock-aaaa-1111', 'mock-bbbb-2222', 'mock-cccc-3333'];

/** What regenerating the recovery codes hands out in the mock. */
export const MOCK_NEW_RECOVERY_CODES = ['mock-dddd-4444', 'mock-eeee-5555', 'mock-ffff-6666'];

const invalidCode400 = () => error(400, 'invalid_mfa_code', 'That code is not valid');

async function manageBody(request: Request): Promise<{ password?: unknown; code?: unknown }> {
  const body: unknown = await request.json().catch(() => null);
  return typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
}

let enrolling = false;

/** Offers the authenticator at a hospital, as its `mfa` switch does. Off for every mock hospital. */
export function setMockMfaAvailable(value: boolean, tenantId: string = TENANT_IDS.hospital): void {
  setTenantFeature(tenantId, 'mfa', value);
}

/** Makes a hospital require an authenticator: both of its switches, as on the server. */
export function setMockMfaRequired(value: boolean, tenantId: string = TENANT_IDS.hospital): void {
  if (value) setTenantFeature(tenantId, 'mfa', true);
  setTenantFeature(tenantId, 'mfa_required', value);
}

/** The rule of the active hospital for the signed-in user, as the server works it out. */
function requiredHere(): boolean {
  const tenant = currentSession()?.activeTenant;
  const roleId = currentPolicy()?.roleId;
  if (tenant?.features.mfa !== true) return false;
  return tenant.features.mfa_required === true || mockRoleRequiresMfa(tenant.id, roleId ?? '');
}

onMockReset(() => {
  enrolling = false;
});

const invalidCode = () => error(401, 'invalid_mfa_code', 'That code is not valid');

/**
 * Sign-in for an account with an authenticator. Placed ahead of the plain sign-in handler: once
 * the password is right it asks for a code, then lets the plain handler finish. A wrong password
 * is left to that handler, so it gets the one answer every wrong password gets.
 */
export const mfaLoginHandlers = [
  http.post('*/api/auth/login', async ({ request }) => {
    const body: unknown = await request
      .clone()
      .json()
      .catch(() => null);
    const { email, password, code } =
      typeof body === 'object' && body !== null
        ? (body as { email?: unknown; password?: unknown; code?: unknown })
        : {};
    if (typeof email !== 'string' || password !== MOCK_PASSWORD) return undefined;
    if (!mockMfaEnabledFor(email)) return undefined;
    if (code === undefined) return error(401, 'mfa_required', 'A code is required');
    if (code !== MOCK_MFA_CODE && !MOCK_RECOVERY_CODES.includes(String(code))) return invalidCode();
    return undefined;
  }),
];

export const mfaHandlers = [
  http.get('*/api/auth/mfa/requirement', () => {
    const session = currentSession();
    if (!session) return unauthenticated();
    if (!session.activeTenant) return error(409, 'no_active_tenant', 'Pick a hospital first');
    return HttpResponse.json({ required: requiredHere() });
  }),

  http.post('*/api/auth/mfa/enroll', async ({ request }) => {
    const session = currentSession();
    if (!session) return unauthenticated();
    const body: unknown = await request.json().catch(() => null);
    const password =
      typeof body === 'object' && body !== null ? (body as { password?: unknown }).password : null;
    if (password !== MOCK_PASSWORD) {
      return error(403, 'invalid_password', 'The password is not correct');
    }
    if (session.user.mfaEnabled) {
      return error(409, 'mfa_already_enabled', 'An authenticator is already set up');
    }
    enrolling = true;
    return HttpResponse.json({
      secret: MOCK_SECRET,
      otpauthUri: `otpauth://totp/Mediflow:${session.user.email}?secret=${MOCK_SECRET}&issuer=Mediflow`,
    });
  }),

  http.post('*/api/auth/mfa/confirm', async ({ request }) => {
    const session = currentSession();
    if (!session) return unauthenticated();
    const body: unknown = await request.json().catch(() => null);
    const code =
      typeof body === 'object' && body !== null ? (body as { code?: unknown }).code : undefined;
    if (!enrolling || code !== MOCK_MFA_CODE) {
      return error(400, 'invalid_mfa_code', 'That code is not valid');
    }
    enrolling = false;
    setMockMfa(session.user.id, true);
    return HttpResponse.json({ recoveryCodes: MOCK_RECOVERY_CODES });
  }),

  http.post('*/api/auth/mfa/recovery-codes', async ({ request }) => {
    const session = currentSession();
    if (!session) return unauthenticated();
    const { password, code } = await manageBody(request);
    if (password !== MOCK_PASSWORD) {
      return error(403, 'invalid_password', 'The password is not correct');
    }
    // An authenticator code only: a recovery code does not count here.
    if (!session.user.mfaEnabled || code !== MOCK_MFA_CODE) return invalidCode400();
    return HttpResponse.json({ recoveryCodes: MOCK_NEW_RECOVERY_CODES });
  }),

  http.post('*/api/auth/mfa/disable', async ({ request }) => {
    const session = currentSession();
    if (!session) return unauthenticated();
    const { password, code } = await manageBody(request);
    if (password !== MOCK_PASSWORD) {
      return error(403, 'invalid_password', 'The password is not correct');
    }
    if (requiredHere()) {
      return error(409, 'mfa_required_here', 'A hospital you work at requires an authenticator');
    }
    if (!session.user.mfaEnabled || code !== MOCK_MFA_CODE) return invalidCode400();
    setMockMfa(session.user.id, false);
    return new HttpResponse(null, { status: 204 });
  }),

  http.put('*/api/auth/language', async ({ request }) => {
    const session = currentSession();
    if (!session) return unauthenticated();
    const body: unknown = await request.json().catch(() => null);
    const language =
      body && typeof body === 'object' ? (body as { language?: unknown }).language : undefined;
    if (language !== 'en' && language !== 'hi' && language !== null) {
      return error(400, 'validation_failed', 'Not a language');
    }
    setMockLanguage(session.user.id, language);
    return new HttpResponse(null, { status: 204 });
  }),
];
