import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * A migration that raises a role commits before the deploy judges the open invitations, so it
 * withdraws those into the roles it raises itself, under each hospital's role-change lock (#1241,
 * `features/staff/CLAUDE.md`).
 */
const FIRST = 180;
const folder = new URL('../../migrations/', import.meta.url);
const GRANTS = /(insert\s+into|update)\s+(public\.)?role_permissions\b/i;
const WITHDRAWS = /update\s+(public\.)?invites\s+(\w+\s+)?set\s+revoked_at/i;
const LOCKS = /pg_advisory_xact_lock\(\s*hashtextextended\(\s*'roles:'/i;
const code = (sql: string) => sql.replace(/--.*$/gm, '');

describe('migrations that grant permissions', () => {
  it('lock the hospital and withdraw the open invitations into the roles they raise', () => {
    const unguarded = readdirSync(folder)
      .filter((name) => name.endsWith('.sql') && Number.parseInt(name, 10) >= FIRST)
      .filter((name) => {
        const sql = code(readFileSync(new URL(name, folder), 'utf8'));
        return GRANTS.test(sql) && !(WITHDRAWS.test(sql) && LOCKS.test(sql));
      });
    expect(unguarded).toEqual([]);
  });

  it('tells a grant from a withdrawal', () => {
    expect(GRANTS.test('INSERT INTO role_permissions (tenant_id) SELECT 1')).toBe(true);
    expect(GRANTS.test('GRANT SELECT ON role_permissions TO mediflow_app')).toBe(false);
    expect(WITHDRAWS.test('UPDATE invites i SET revoked_at = now()')).toBe(true);
    const lock = "PERFORM pg_advisory_xact_lock(hashtextextended('roles:' || t.id::text, 0));";
    expect(LOCKS.test(lock)).toBe(true);
  });
});
