import { ShieldCheck, ShieldOff } from 'lucide-react';
import { StatusBadge } from '@/shared/ui/status-badge';
import type { AuthenticatorState } from '../authenticator';

/** The state as an icon and a word; a role that requires nothing is plain text. */
export function AuthenticatorBadge({ state, label }: { state: AuthenticatorState; label: string }) {
  if (state === 'notRequired') return label;
  const off = state === 'turnedOff';
  return (
    <StatusBadge
      tone={off ? 'neutral' : 'info'}
      icon={off ? ShieldOff : ShieldCheck}
      label={label}
    />
  );
}
