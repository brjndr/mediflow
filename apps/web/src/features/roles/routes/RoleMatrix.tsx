import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useParams } from 'react-router';
import { useAccessPolicy, useFeatureFlag, usePermission } from '@/access';
import { useSession } from '@/app/session';
import { errorMessageKey, isApiError } from '@/shared/api';
import type { PermissionScope } from '@/shared/types';
import { Button, secondaryLink } from '@/shared/ui/button';
import { DesktopOnly } from '@/shared/ui/desktop-only';
import { PageSkeleton } from '@/shared/ui/page-skeleton';
import { SystemPage } from '@/shared/ui/system-page';
import { AuthenticatorRule } from '../components/AuthenticatorRule';
import { PermissionMatrix, type Reason } from '../components/PermissionMatrix';
import { RolePreview } from '../components/RolePreview';
import {
  differences,
  OWN_ACCESS,
  rebase,
  toGrants,
  toList,
  withinHeld,
  type Grants,
} from '../matrix';
import {
  isVersionConflict,
  useLatestRole,
  usePermissionCatalog,
  useRole,
  useSaveAccess,
  useStillThisHospital,
} from '../hooks/use-roles';
import type { PermissionCatalog, RoleDetail } from '../types';

const REFUSALS: Record<string, string> = {
  last_admin: 'matrix.errors.lastAdmin',
  cannot_remove_own_access: 'matrix.errors.ownAccess',
  role_not_allowed: 'errors.notAllowed',
  role_not_found: 'errors.notFound',
  mfa_not_available: 'matrix.errors.mfaUnavailable',
  unknown_permission: 'matrix.errors.unknown',
};

function Editor({ role, catalog }: { role: RoleDetail; catalog: PermissionCatalog['items'] }) {
  const { t } = useTranslation('roles');
  const { t: tCommon } = useTranslation();
  const policy = useAccessPolicy();
  const canManage = usePermission('role:manage');
  const session = useSession();
  const mfaOffered = useFeatureFlag('mfa');
  const everyoneRequired = useFeatureFlag('mfa_required');
  const save = useSaveAccess(role.id);
  const latestRole = useLatestRole(role.id);
  const stillHere = useStillThisHospital();

  // The role as it was when the editor opened, and the edit made over it. A read in the
  // background never changes what is being edited.
  const [base, setBase] = useState<Grants>(() => toGrants(role.permissions));
  const [draft, setDraft] = useState<Grants>(base);
  const [version, setVersion] = useState(role.version);
  // Whether the role requires an authenticator: the same snapshot, and the switch as this person
  // moved it (null while they have not).
  const [mfaBase, setMfaBase] = useState(role.mfaRequired);
  const [mfaEdit, setMfaEdit] = useState<boolean | null>(null);
  const [done, setDone] = useState<string | null>(null);
  // Covers the read and the second try after a conflict, not only the request itself.
  const [saving, setSaving] = useState(false);
  // After a conflict: what the other person saved for permissions this person changed too.
  const [theirs, setTheirs] = useState<ReadonlyMap<string, PermissionScope | null>>(new Map());
  const [conflicted, setConflicted] = useState(false);

  const held = new Map<string, PermissionScope>(
    (policy?.permissions ?? []).map((g) => [g.permission, g.scope ?? 'all']),
  );
  const isOwnRole = policy?.roleId === role.id;
  // A role that holds more than the caller does is not theirs to change (the server says 403).
  const above = [...base].some(([permission, scope]) => !withinHeld(held.get(permission), scope));
  const readOnly = !canManage || above;

  const changed = differences(base, draft);
  const mfa = mfaEdit ?? mfaBase;
  const mfaChanged = mfa !== mfaBase;
  const edits = changed.length + (mfaChanged ? 1 : 0);
  const busy = save.isPending || saving;

  const blocked = (permission: string): Reason | null => {
    if (permission === OWN_ACCESS && isOwnRole) return 'ownAccess';
    // A permission the caller lacks cannot be given, and one already held can stay as it is.
    if (!held.has(permission) && !base.has(permission)) return 'notHeld';
    return null;
  };

  const allowedScopes = (permission: string, scopes: readonly PermissionScope[]) => {
    const own = held.get(permission);
    return scopes.filter((scope) => withinHeld(own, scope));
  };

  const change = (next: Grants) => {
    setDone(null);
    setConflicted(false);
    save.reset();
    setDraft(next);
  };

  const onToggle = (permission: string, on: boolean, scopes: readonly PermissionScope[]) => {
    const next = new Map(draft);
    if (!on) next.delete(permission);
    else next.set(permission, scopes.includes('all') ? 'all' : (scopes[0] ?? 'all'));
    change(next);
  };

  const onScope = (permission: string, scope: PermissionScope) =>
    change(new Map(draft).set(permission, scope));

  const onMfa = (required: boolean) => {
    setDone(null);
    setConflicted(false);
    save.reset();
    setMfaEdit(required === mfaBase ? null : required);
  };

  const onSave = async () => {
    if (busy || edits === 0) return;
    setDone(null);
    save.reset();
    setSaving(true);
    try {
      await send(version, true);
    } finally {
      setSaving(false);
    }
  };

  const send = async (from: number, again: boolean): Promise<void> => {
    try {
      const saved = await save.mutateAsync({
        // Only what was edited, so the rest stays as it is saved.
        change: {
          ...(changed.length > 0 && { permissions: toList(draft) }),
          ...(mfaChanged && { mfaRequired: mfa }),
        },
        version: from,
      });
      const next = toGrants(saved.permissions);
      setBase(next);
      setDraft(next);
      setVersion(saved.version);
      setMfaBase(saved.mfaRequired);
      setMfaEdit(null);
      setTheirs(new Map());
      setConflicted(false);
      setDone(t('matrix.saved', { name: saved.name }));
    } catch (error) {
      // Any other refusal is shown above the matrix.
      if (!isVersionConflict(error)) return;
      // Someone else saved first. When the read fails the refusal stays on screen, and the next
      // Save is refused and read again.
      const latest = await latestRole().catch(() => undefined);
      if (!latest || !stillHere()) return;
      const grants = toGrants(latest.permissions);
      setVersion(latest.version);
      // A switch this person moved keeps their value, any other shows the saved one.
      setMfaBase(latest.mfaRequired);
      // Their change was not to the permissions (a rename, or the authenticator rule): nothing to
      // review.
      if (differences(grants, base).length === 0) {
        if (again) await send(latest.version, false);
        return;
      }
      const seen = new Map<string, PermissionScope | null>();
      for (const permission of changed) {
        if (grants.get(permission) !== base.get(permission)) {
          seen.set(permission, grants.get(permission) ?? null);
        }
      }
      save.reset();
      setTheirs(seen);
      setBase(grants);
      // The edit as it is now: a box switched while the save was on its way is kept too.
      setDraft((current) => rebase(grants, current, differences(base, current)));
      setConflicted(true);
    }
  };

  const discard = () => {
    setDraft(base);
    setMfaEdit(null);
    setTheirs(new Map());
    setConflicted(false);
    setDone(null);
    save.reset();
  };

  const refusal =
    isApiError(save.error) && save.error.serverCode
      ? (REFUSALS[save.error.serverCode] ?? null)
      : null;
  const errorText =
    save.isError && !saving ? (refusal ? t(refusal) : tCommon(errorMessageKey(save.error))) : null;

  const status = conflicted
    ? theirs.size === 0
      ? t('matrix.conflictNone')
      : t('matrix.conflict', { count: theirs.size })
    : (done ?? (edits > 0 ? t('matrix.unsaved', { count: edits }) : t('matrix.noChanges')));

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-4 px-4 py-6">
      <Link to="/roles" className={secondaryLink}>
        {t('matrix.back')}
      </Link>
      <div className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight">
          {t('matrix.heading', { name: role.name })}
        </h1>
        <p className="text-muted-foreground">{t('matrix.description')}</p>
      </div>

      {!canManage && <p className="text-sm">{t('matrix.viewOnly')}</p>}
      {canManage && above && <p className="text-sm">{t('matrix.above')}</p>}
      {canManage && isOwnRole && <p className="text-sm">{t('matrix.ownRole')}</p>}
      {errorText && (
        <p role="alert" className="text-sm text-destructive">
          {errorText}
        </p>
      )}
      <p role="status" className="text-sm text-muted-foreground">
        {status}
      </p>

      {/* With the authenticator off there is nothing to require, only a rule to take away. */}
      {(mfaOffered || mfaBase || mfa) && (
        <AuthenticatorRule
          required={mfa}
          saved={mfaBase}
          offered={mfaOffered}
          everyone={everyoneRequired}
          warnSelf={isOwnRole && session?.user.mfaEnabled === false}
          readOnly={readOnly}
          onChange={onMfa}
        />
      )}

      <PermissionMatrix
        catalog={catalog}
        grants={draft}
        readOnly={readOnly}
        blocked={blocked}
        allowedScopes={allowedScopes}
        saved={theirs}
        onToggle={onToggle}
        onScope={onScope}
      />

      <RolePreview
        roleName={role.name}
        saved={base}
        unsaved={draft}
        descriptions={new Map(catalog.map((item) => [item.permission, item.description]))}
      />

      {!readOnly && (
        <div className="sticky bottom-0 flex flex-wrap gap-3 border-t bg-background py-3">
          <Button aria-disabled={busy || edits === 0 || undefined} onClick={() => void onSave()}>
            {t('matrix.save')}
          </Button>
          <Button
            variant="outline"
            aria-disabled={busy || edits === 0 || undefined}
            onClick={discard}
          >
            {t('matrix.discard')}
          </Button>
        </div>
      )}
    </div>
  );
}

function Matrix() {
  const { t } = useTranslation('roles');
  const { t: tCommon } = useTranslation();
  const { roleId = '' } = useParams();
  const role = useRole(roleId);
  const catalog = usePermissionCatalog();

  if (role.isPending || catalog.isPending) return <PageSkeleton label={t('matrix.loading')} />;
  // A later read that fails (after a conflict) keeps the editor and what was typed into it.
  if (!role.data || !catalog.data) {
    const error = role.error ?? catalog.error;
    const missing = isApiError(error) && error.serverCode === 'role_not_found';
    return (
      <SystemPage
        alert={!missing}
        title={missing ? t('matrix.missingTitle') : t('matrix.errorTitle')}
        description={missing ? t('errors.notFound') : tCommon(errorMessageKey(error))}
        actions={
          <Link to="/roles" className={secondaryLink}>
            {t('matrix.back')}
          </Link>
        }
      />
    );
  }
  return <Editor key={role.data.id} role={role.data} catalog={catalog.data.items} />;
}

// Default export: route modules are loaded by the manifest with a dynamic import.
export default function RoleMatrixPage() {
  return (
    <DesktopOnly>
      <Matrix />
    </DesktopOnly>
  );
}
