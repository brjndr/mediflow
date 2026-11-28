import type pg from 'pg';
import { grantsWithin } from '../access/policy.js';
import type { PermissionDefinition } from '../access/registry.js';
import { syncRoleDefaults } from '../access/sync.js';
import { insertAuditEntries } from '../audit/plugin.js';
import { APP_ROLE } from '../tenancy/plugin.js';
import { withTenantTransaction } from '../tenancy/transaction.js';

/** What a sender must still hold for any invitation of theirs to stand. */
const INVITE = 'staff:invite';

type Grants = { permission: string; scope: string }[];

/** A role's grants as JSON, for the role named by a column of the query below. */
const grantsOfRole = (roleColumn: 'i.role_id' | 'm.role_id') =>
  `coalesce((select json_agg(json_build_object('permission', p.permission, 'scope', p.scope))
             from role_permissions p
             where p.tenant_id = i.tenant_id and p.role_id = ${roleColumn}), '[]'::json)`;

/**
 * Withdraws the open invitations whose sender could no longer send them: no staff:invite, or an
 * invited role holding more than the sender does (#1224). `roleId` limits it to invitations into
 * that role. An invitation whose sender is no member of the hospital (as a platform
 * admin is not, or the sender's account is gone) is left alone. Runs in the hospital's transaction
 * with its role-change lock held, after the change of permissions. The caller audits the ids returned.
 */
export async function withdrawInvitesBeyondSender(
  client: pg.ClientBase,
  roleId: string | null = null,
): Promise<string[]> {
  const { rows } = await client.query<{ id: string; wanted: Grants; held: Grants }>(
    `select i.id, ${grantsOfRole('i.role_id')} as wanted,
            case when m.status = 'active' then ${grantsOfRole('m.role_id')}
                 else '[]'::json end as held
     from invites i
     join memberships m on m.tenant_id = i.tenant_id and m.user_id = i.invited_by
     where i.accepted_at is null and i.revoked_at is null and i.expires_at > now()
       and ($1::text is null or i.role_id = $1)
     order by i.id
     for update of i`,
    [roleId],
  );
  const beyond = rows
    .filter(
      ({ wanted, held }) =>
        !held.some((grant) => grant.permission === INVITE) || !grantsWithin(wanted, held),
    )
    .map((row) => row.id);
  if (beyond.length > 0) {
    await client.query('update invites set revoked_at = now() where id = any($1::uuid[])', [
      beyond,
    ]);
  }
  return beyond;
}

/**
 * The deploy step, at every hospital: gives the built-in roles the default grants they have not
 * been offered yet, then withdraws the open invitations whose sender could no longer send them.
 * One transaction per hospital holds both, with its role-change lock (#1241), so no invitation is
 * accepted into a raised role before it has been judged, and a hospital a failed run did not reach
 * has neither. It judges what is there now, so a run again makes a failed one good. Grants are
 * written on the owner connection's own role; the judging runs under the app role and row-level
 * security. Each withdrawal is audited with no actor.
 */
export async function deployRoleDefaults(
  db: pg.Pool,
  definitions: readonly PermissionDefinition[],
): Promise<{ granted: number; withdrawn: number }> {
  // A login that row-level security hides the hospitals from would do nothing and report success.
  const login = await db.query<{ sees: boolean }>(
    `select r.rolsuper or r.rolbypassrls
       or pg_has_role(current_user, 'mediflow_platform', 'USAGE') as sees
     from pg_roles r where r.rolname = current_user`,
  );
  if (login.rows[0]?.sees !== true) {
    throw new Error('The migrate login cannot see the hospitals: role defaults were not applied');
  }
  const { rows } = await db.query<{ id: string }>('select id from tenants order by id');
  const total = { granted: 0, withdrawn: 0 };
  for (const { id } of rows) {
    const done = await withTenantTransaction(db, id, async (client) => {
      // The key the roles and staff features take before changing who may do what.
      await client.query(
        "select pg_advisory_xact_lock(hashtextextended('roles:' || app_tenant_id()::text, 0))",
      );
      // The connection's own role, which may write grants.
      await client.query('reset role');
      const granted = await syncRoleDefaults(client, definitions, id);
      await client.query(`set local role ${APP_ROLE}`);
      const ids = await withdrawInvitesBeyondSender(client);
      await insertAuditEntries(
        client,
        null,
        'deploy.role-defaults',
        ids.map((inviteId) => ({ action: 'withdraw', entity: 'invite', entityId: inviteId })),
      );
      return { granted, withdrawn: ids.length };
    });
    total.granted += done.granted;
    total.withdrawn += done.withdrawn;
  }
  return total;
}
