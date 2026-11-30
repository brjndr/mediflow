import { randomUUID } from 'node:crypto';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { generate } from 'otplib';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addMembership,
  asTenantSql,
  buildTestApp,
  createTenant,
  createUser,
  deleteTenants,
  deleteUsers,
  grantRoleDefaults,
  testConfig,
  type TestTenant,
  type TestUser,
} from '../../../test/helpers.js';

/** A role that requires an authenticator of its members, without the hospital requiring it (#1193). */

const COOKIE = 'mediflow_session';
const ORIGIN = testConfig().APP_BASE_URL;

let app: FastifyInstance;
let pool: pg.Pool;
const tenants: TestTenant[] = [];
const users: TestUser[] = [];

beforeAll(async () => {
  app = await buildTestApp({ config: { AUTH_RATE_LIMIT_PER_MINUTE: 10_000 } });
  pool = app.database.pool;
});

afterAll(async () => {
  await deleteUsers(pool, users);
  await deleteTenants(pool, tenants);
  await app.close();
});

async function newHospital(features: Record<string, boolean>) {
  const tenant = await createTenant(pool, 'Role Rule', { features });
  tenants.push(tenant);
  await grantRoleDefaults(app, tenant);
  return tenant;
}

async function member(roleId: string, ...at: TestTenant[]) {
  const user = await createUser(pool, `Rule ${roleId}`);
  users.push(user);
  for (const tenant of at) await addMembership(pool, user, tenant, roleId);
  return user;
}

async function signIn(user: TestUser): Promise<string> {
  const login = await app.inject({
    method: 'POST',
    url: '/auth/login',
    headers: { origin: ORIGIN },
    payload: { email: user.email, password: user.password },
  });
  if (login.statusCode !== 200) throw new Error('sign-in failed in test setup');
  return login.cookies.find((cookie) => cookie.name === COOKIE)?.value ?? '';
}

const get = (url: string, session: string) => app.inject({ url, cookies: { [COOKIE]: session } });

const send = (method: 'POST' | 'PUT', url: string, session: string, payload: object) =>
  app.inject({
    method,
    url,
    cookies: { [COOKIE]: session },
    headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
    payload,
  });

interface Role {
  version: number;
  mfaRequired: boolean;
}

/** Sets the rule from the version the role has now. */
async function setRule(session: string, roleId: string, mfaRequired: boolean) {
  const { version } = (await get(`/roles/${roleId}`, session)).json<Role>();
  return send('PUT', `/roles/${roleId}`, session, { expectedVersion: version, mfaRequired });
}

const errorOf = (response: LightMyRequestResponse) =>
  [response.statusCode, response.json().error.code] as const;

const requirementOf = async (session: string) =>
  (await get('/auth/mfa/requirement', session)).json<{ required: boolean }>().required;

async function enroll(user: TestUser, session: string) {
  const started = await send('POST', '/auth/mfa/enroll', session, { password: user.password });
  const { secret } = started.json<{ secret: string }>();
  const confirmed = await send('POST', '/auth/mfa/confirm', session, {
    code: await generate({ secret }),
  });
  expect(confirmed.statusCode).toBe(200);
  return secret;
}

describe('a role that requires an authenticator', () => {
  it('holds its members at setup, and nobody else, in that hospital only', async () => {
    const hospital = await newHospital({ mfa: true });
    const clinic = await newHospital({ mfa: true });
    const admin = await signIn(await member('admin', hospital));
    const nurse = await member('nurse', hospital);
    const nurseSession = await signIn(nurse);
    const doctorSession = await signIn(await member('doctor', hospital));
    const elsewhere = await signIn(await member('nurse', clinic));
    expect((await get('/tenant', nurseSession)).statusCode).toBe(200);
    const before = (await get('/session/policy', nurseSession)).json<{ version: string }>().version;

    const changed = await setRule(admin, 'nurse', true);

    expect(changed.statusCode).toBe(200);
    expect(changed.json<Role>().mfaRequired).toBe(true);
    const listed = (await get('/roles', admin)).json<{
      items: { id: string; mfaRequired: boolean }[];
    }>().items;
    expect(listed.filter((role) => role.mfaRequired).map((role) => role.id)).toEqual(['nurse']);

    // From the next request, in a session opened before the change.
    expect(errorOf(await get('/tenant', nurseSession))).toEqual([403, 'mfa_required']);
    expect(await requirementOf(nurseSession)).toBe(true);
    const policy = await get('/session/policy', nurseSession);
    expect(policy.statusCode).toBe(200);
    expect(policy.json<{ version: string }>().version).not.toBe(before);
    // Other roles, and the same role of another hospital, are not touched.
    expect((await get('/tenant', doctorSession)).statusCode).toBe(200);
    expect(await requirementOf(doctorSession)).toBe(false);
    expect((await get('/tenant', elsewhere)).statusCode).toBe(200);
    expect(await requirementOf(elsewhere)).toBe(false);

    await enroll(nurse, nurseSession);
    expect((await get('/tenant', nurseSession)).statusCode).toBe(200);

    const audited = await pool.query(
      "select 1 from audit_log where tenant_id = $1 and entity = 'role' and entity_id = 'nurse' and action = 'update'",
      [hospital.id],
    );
    expect(audited.rowCount).toBe(1);
  });

  it('stops holding them when it is turned off, and with the hospital switch off', async () => {
    const hospital = await newHospital({ mfa: true });
    const admin = await signIn(await member('admin', hospital));
    const nurseSession = await signIn(await member('nurse', hospital));
    await setRule(admin, 'nurse', true);
    expect((await get('/tenant', nurseSession)).statusCode).toBe(403);

    await pool.query(
      "update tenant_features set enabled = false where tenant_id = $1 and feature = 'mfa'",
      [hospital.id],
    );
    expect((await get('/tenant', nurseSession)).statusCode).toBe(200);
    expect(await requirementOf(nurseSession)).toBe(false);
    await pool.query(
      "update tenant_features set enabled = true where tenant_id = $1 and feature = 'mfa'",
      [hospital.id],
    );
    expect((await get('/tenant', nurseSession)).statusCode).toBe(403);

    expect((await setRule(admin, 'nurse', false)).json<Role>().mfaRequired).toBe(false);
    expect((await get('/tenant', nurseSession)).statusCode).toBe(200);
  });

  it('keeps the authenticator of someone whose role requires it at any of their hospitals', async () => {
    const strict = await newHospital({ mfa: true });
    const plain = await newHospital({ mfa: true });
    const admin = await signIn(await member('admin', strict));
    await setRule(admin, 'nurse', true);
    const user = await member('nurse', strict, plain);
    const session = await signIn(user);
    const secret = await enroll(user, session);

    const refused = await send('POST', '/auth/mfa/disable', session, {
      password: user.password,
      code: await generate({ secret, epoch: Math.floor(Date.now() / 1000) + 30 }),
    });

    expect(errorOf(refused)).toEqual([409, 'mfa_required_here']);
  });

  it('applies to someone moved into the role, from their next request', async () => {
    const hospital = await newHospital({ mfa: true });
    const admin = await signIn(await member('admin', hospital));
    await setRule(admin, 'nurse', true);
    const user = await member('doctor', hospital);
    const session = await signIn(user);
    expect((await get('/tenant', session)).statusCode).toBe(200);

    await pool.query(
      "update memberships set role_id = 'nurse' where tenant_id = $1 and user_id = $2",
      [hospital.id, user.id],
    );

    expect(errorOf(await get('/tenant', session))).toEqual([403, 'mfa_required']);
  });

  it('cannot be turned on while the hospital does not offer the authenticator', async () => {
    const hospital = await newHospital({});
    const admin = await signIn(await member('admin', hospital));

    expect(errorOf(await setRule(admin, 'nurse', true))).toEqual([409, 'mfa_not_available']);

    expect((await get('/roles/nurse', admin)).json<Role>().mfaRequired).toBe(false);
    // Saying what is already so changes nothing and is not refused.
    expect((await setRule(admin, 'nurse', false)).statusCode).toBe(200);
  });

  it('may be required of the caller’s own role, who is then held at setup too', async () => {
    const hospital = await newHospital({ mfa: true });
    const user = await member('admin', hospital);
    const admin = await signIn(user);

    expect((await setRule(admin, 'admin', true)).statusCode).toBe(200);

    expect(errorOf(await get('/roles', admin))).toEqual([403, 'mfa_required']);
    await enroll(user, admin);
    expect((await get('/roles', admin)).statusCode).toBe(200);
  });

  it('is changed only by someone with role:manage whose own access covers the role', async () => {
    const hospital = await newHospital({ mfa: true });
    await pool.query("insert into roles (tenant_id, id, name) values ($1, 'desk', 'Desk')", [
      hospital.id,
    ]);
    await pool.query(
      `insert into role_permissions (tenant_id, role_id, permission)
       values ($1, 'desk', 'role:read'), ($1, 'desk', 'role:manage')`,
      [hospital.id],
    );
    const desk = await signIn(await member('desk', hospital));
    const nurse = await signIn(await member('nurse', hospital));

    expect(errorOf(await setRule(desk, 'admin', true))).toEqual([403, 'role_not_allowed']);
    const refused = await send('PUT', '/roles/desk', nurse, {
      expectedVersion: 1,
      mfaRequired: true,
    });
    expect(errorOf(refused)).toEqual([403, 'permission_denied']);
  });

  it('refuses a change made from an old version', async () => {
    const hospital = await newHospital({ mfa: true });
    const admin = await signIn(await member('admin', hospital));
    const { version } = (await get('/roles/nurse', admin)).json<Role>();
    await setRule(admin, 'nurse', true);

    const stale = await send('PUT', '/roles/nurse', admin, {
      expectedVersion: version,
      mfaRequired: false,
    });

    expect(errorOf(stale)).toEqual([409, 'version_conflict']);
    expect(stale.json<{ current: Role }>().current.mfaRequired).toBe(true);
  });

  it('cannot be changed across hospitals in the database', async () => {
    const hospital = await newHospital({ mfa: true });
    const other = await newHospital({ mfa: true });

    await asTenantSql(pool, other.id, async (db) => {
      const result = await db.query('update roles set mfa_required = true where tenant_id = $1', [
        hospital.id,
      ]);
      expect(result.rowCount).toBe(0);
    });
  });
});
