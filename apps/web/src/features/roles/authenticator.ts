export type AuthenticatorState = 'required' | 'everyone' | 'turnedOff' | 'notRequired';

/**
 * Whether people in a role must have an authenticator. A saved rule does nothing while the
 * hospital's `mfa` switch is off, and a hospital that requires one of all its staff
 * (`mfa_required`) requires it of every role.
 */
export function authenticatorState(
  required: boolean,
  offered: boolean,
  everyone: boolean,
): AuthenticatorState {
  if (offered && everyone) return 'everyone';
  if (!required) return 'notRequired';
  return offered ? 'required' : 'turnedOff';
}
