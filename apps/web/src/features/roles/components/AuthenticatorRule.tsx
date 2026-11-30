import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { Switch } from '@/shared/ui/switch';

interface Props {
  /** The switch as edited. */
  required: boolean;
  /** The rule as saved. */
  saved: boolean;
  /** The hospital offers the authenticator (`mfa`); without it the rule does nothing. */
  offered: boolean;
  /** The hospital already requires one of all its staff (`mfa_required`). */
  everyone: boolean;
  /** The caller is in this role and has no authenticator. */
  warnSelf: boolean;
  readOnly: boolean;
  onChange: (required: boolean) => void;
}

/** Whether people in the role must have an authenticator. Saved with the permissions. */
export function AuthenticatorRule(props: Props) {
  const { required, saved, offered, everyone, warnSelf, readOnly, onChange } = props;
  const { t } = useTranslation('roles');
  const id = useId();
  const note = !offered
    ? t('matrix.mfa.notOffered')
    : everyone
      ? t('matrix.mfa.everyone')
      : warnSelf && required && !saved
        ? t('matrix.mfa.self')
        : null;

  return (
    <div className="flex items-start justify-between gap-4 rounded-lg border p-4">
      <div className="space-y-1">
        <label htmlFor={id} className="font-medium">
          {t('matrix.mfa.label')}
        </label>
        <p id={`${id}-hint`} className="text-sm text-muted-foreground">
          {t('matrix.mfa.hint')}
        </p>
        {/* Always on the page, so a note that appears with the switch is announced. */}
        <p id={`${id}-note`} aria-live="polite" className="text-sm empty:hidden">
          {note}
        </p>
      </div>
      <Switch
        id={id}
        checked={required}
        onCheckedChange={onChange}
        aria-disabled={readOnly || undefined}
        aria-describedby={`${id}-hint ${id}-note`}
      />
    </div>
  );
}
