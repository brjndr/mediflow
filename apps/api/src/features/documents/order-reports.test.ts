import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addMembership,
  as,
  asTenantSql,
  buildTestApp,
  createTenant,
  createUser,
  deleteTenants,
  deleteUsers,
  grantRoleDefaults,
  resolveTestSession,
  type TestTenant,
  type TestUser,
} from '../../../test/helpers.js';

/**
 * An outside report linked to the order it answers (#1251) through the real app and database:
 * who may link one, which orders take one, the list beside the order (also after a merge), the
 * hospital boundary and the database's own rules.
 */

let app: FastifyInstance;
let pool: pg.Pool;
let hospital: TestTenant;
let clinic: TestTenant;
/** The clinical module switched off. */
let bare: TestTenant;
let admin: TestUser;
let doctor: TestUser;
let receptionist: TestUser;
let technician: TestUser;
let clinicDoctor: TestUser;
const services = new Map<string, string>();
const drugs = new Map<string, string>();

interface Options {
  tenant?: TestTenant;
  user?: TestUser;
}
interface Order {
  id: string;
  encounterId: string;
  patientId: string;
  version: number;
  obtainedOutside?: { id: string };
}
interface Doc {
  id: string;
  patientId: string;
  encounterId?: string;
  orderId?: string;
}
type Reply = { statusCode: number; body: string; json: <T = { error: { code: string } }>() => T };

const headers = ({ tenant = hospital, user = doctor }: Options = {}) => as(tenant.id, user.id);
const get = (url: string, options: Options = {}) => app.inject({ url, headers: headers(options) });
const post = (url: string, body?: object, options: Options = {}) =>
  app.inject({
    method: 'POST',
    url,
    headers: { ...headers(options), 'idempotency-key': randomUUID() },
    ...(body === undefined ? {} : { payload: body }),
  });
const errorOf = (reply: Reply) => [reply.statusCode, reply.json().error.code];

async function ok<T>(response: Promise<Reply> | Reply, status = 200): Promise<T> {
  const reply = await response;
  if (reply.statusCode !== status) {
    throw new Error(`expected ${status}, got ${reply.statusCode} ${reply.body}`);
  }
  return reply.json<T>();
}

let mrn = 0;
async function patient(tenant = hospital, createdBy = 'test') {
  mrn += 1;
  const { rows } = await pool.query<{ id: string }>(
    `insert into patients (tenant_id, mrn, first_name, last_name, dob, gender, phone, created_by)
     values ($1, $2, 'Asha', 'Test', '1980-05-01', 'female', '+91 9800000000', $3) returning id`,
    [tenant.id, `OR-${String(mrn).padStart(7, '0')}`, createdBy],
  );
  return rows[0]!.id;
}

async function order(tenant = hospital, body?: object, patientId?: string) {
  const id = patientId ?? (await patient(tenant));
  const user = tenant === clinic ? clinicDoctor : doctor;
  const visit = await ok<{ id: string; version: number }>(
    post('/encounters', { patientId: id }, { tenant, user }),
    201,
  );
  const placed = await ok<Order>(
    post(
      `/encounters/${visit.id}/orders`,
      body ?? { type: 'procedure', serviceId: services.get(tenant.id) },
      { tenant, user },
    ),
    201,
  );
  return { ...placed, visit };
}

async function marked(tenant = hospital, patientId?: string) {
  const placed = await order(tenant, undefined, patientId);
  const user = tenant === clinic ? clinicDoctor : doctor;
  const done = await ok<Order>(
    post(`/orders/${placed.id}/outside`, { reason: 'cost' }, { tenant, user }),
  );
  return { ...placed, markId: done.obtainedOutside!.id };
}

const attach = (patientId: string, body: object, options: Options = {}) =>
  post(
    `/patients/${patientId}/documents`,
    {
      category: 'outside_report',
      title: 'Outside report',
      fileName: 'report.pdf',
      contentType: 'application/pdf',
      size: 10,
      ...body,
    },
    options,
  );

const reports = (patientId: string, orderId: string, options: Options = {}) =>
  get(`/patients/${patientId}/documents?orderId=${orderId}`, options);
const reportIds = async (patientId: string, orderId: string) =>
  (await ok<{ items: Doc[] }>(reports(patientId, orderId))).items.map((item) => item.id);

beforeAll(async () => {
  app = await buildTestApp({ resolveSession: resolveTestSession });
  pool = app.database.pool;
  const features = { clinical: true, patients: true, documents: true };
  hospital = await createTenant(pool, 'Report Hospital', { features });
  clinic = await createTenant(pool, 'Report Clinic', { features });
  bare = await createTenant(pool, 'Report Bare', { features: { ...features, clinical: false } });
  for (const tenant of [hospital, clinic, bare]) await grantRoleDefaults(app, tenant);
  const user = (name: string) => createUser(pool, name, { withPassword: false });
  admin = await user('Report Admin');
  doctor = await user('Report Doctor');
  receptionist = await user('Report Desk');
  technician = await user('Report Technician');
  clinicDoctor = await user('Report Clinic Doctor');
  for (const tenant of [hospital, bare]) await addMembership(pool, doctor, tenant, 'doctor');
  await addMembership(pool, admin, hospital, 'admin');
  await addMembership(pool, receptionist, hospital, 'receptionist');
  await addMembership(pool, technician, hospital, 'lab_technician');
  await addMembership(pool, clinicDoctor, clinic, 'doctor');
  for (const tenant of [hospital, clinic]) {
    const department = await pool.query<{ id: string }>(
      `insert into departments (tenant_id, name) values ($1, 'General') returning id`,
      [tenant.id],
    );
    await pool.query(
      `insert into doctors (tenant_id, user_id, department_id, specialization, consultation_minutes)
       values ($1, $2, $3, 'General', 15)`,
      [tenant.id, tenant === clinic ? clinicDoctor.id : doctor.id, department.rows[0]!.id],
    );
    const service = await pool.query<{ id: string }>(
      `insert into services (tenant_id, code, name, category, tax_class)
       values ($1, 'DR', 'Dressing', 'procedure', 'exempt') returning id`,
      [tenant.id],
    );
    services.set(tenant.id, service.rows[0]!.id);
    const drug = await pool.query<{ id: string }>(
      `insert into drugs (tenant_id, type, generic_name, form, strength, unit, schedule, tax_class)
       values ($1, 'medicine', 'Paracetamol', 'tablet', '500 mg', 'tablet', 'none', 'exempt')
       returning id`,
      [tenant.id],
    );
    drugs.set(tenant.id, drug.rows[0]!.id);
  }
}, 60_000);

afterAll(async () => {
  const tenants = [hospital.id, clinic.id, bare.id];
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query('set local session_replication_role = replica');
    for (const table of [
      'document_legal_holds',
      'patient_documents',
      'patient_merges',
      'order_outside_marks',
      'orders',
      'encounters',
      'outbox',
      'services',
      'drugs',
      'doctors',
      'departments',
      'patients',
    ]) {
      await client.query(`delete from ${table} where tenant_id = any($1)`, [tenants]);
    }
    await client.query('commit');
  } finally {
    client.release();
  }
  await deleteUsers(pool, [admin, doctor, receptionist, technician, clinicDoctor]);
  await deleteTenants(pool, [hospital, clinic, bare]);
  await app.close();
});

describe('linking an outside report to an order', () => {
  it('keeps the report under the order and its visit, and lists it beside the order', async () => {
    const first = await marked();
    const other = await marked(hospital, first.patientId);
    const { document } = await ok<{ document: Doc }>(
      attach(first.patientId, { orderId: first.id }),
      201,
    );
    expect(document).toMatchObject({ orderId: first.id, encounterId: first.encounterId });
    expect(await reportIds(first.patientId, first.id)).toEqual([document.id]);
    expect(await reportIds(first.patientId, other.id)).toEqual([]);

    // Undoing the mark later takes nothing off the record.
    await ok(post(`/orders/${first.id}/outside/undo`, { markId: first.markId }));
    expect(await reportIds(first.patientId, first.id)).toEqual([document.id]);

    // A retired report leaves the list.
    await ok(
      post(
        `/documents/${document.id}/retire`,
        { reason: 'Wrong file', expectedVersion: 1 },
        { user: admin },
      ),
    );
    expect(await reportIds(first.patientId, first.id)).toEqual([]);
  });

  it('refuses another category, patient or visit, and an order that takes no report', async () => {
    const one = await marked();
    expect(errorOf(await attach(one.patientId, { orderId: one.id, category: 'consent' }))).toEqual([
      422,
      'order_report_category',
    ]);
    expect(errorOf(await attach(await patient(), { orderId: one.id }))).toEqual([
      422,
      'order_mismatch',
    ]);
    const another = await marked(hospital, one.patientId);
    expect(
      errorOf(await attach(one.patientId, { orderId: one.id, encounterId: another.encounterId })),
    ).toEqual([422, 'order_mismatch']);
    expect(errorOf(await attach(one.patientId, { orderId: randomUUID() }))).toEqual([
      422,
      'order_mismatch',
    ]);

    const unmarked = await order();
    expect(errorOf(await attach(unmarked.patientId, { orderId: unmarked.id }))).toEqual([
      409,
      'order_not_outside',
    ]);
    await ok(post(`/orders/${one.id}/cancel`, { version: one.version, reason: 'Not needed' }));
    expect(errorOf(await attach(one.patientId, { orderId: one.id }))).toEqual([
      409,
      'order_cancelled',
    ]);
    const diet = await order(hospital, { type: 'diet', instructions: 'Soft diet' });
    expect(errorOf(await attach(diet.patientId, { orderId: diet.id }))).toEqual([
      422,
      'order_not_reportable',
    ]);
  });

  it('needs document:upload and order:read, and the clinical module', async () => {
    const one = await marked();
    // A receptionist attaches documents but does not see orders; a lab technician does neither.
    expect(
      errorOf(await attach(one.patientId, { orderId: one.id }, { user: receptionist })),
    ).toEqual([403, 'forbidden']);
    expect((await attach(one.patientId, {}, { user: receptionist })).statusCode).toBe(201);
    expect(
      (await attach(one.patientId, { orderId: one.id }, { user: technician })).statusCode,
    ).toBe(403);
    const id = await patient(bare);
    expect(errorOf(await attach(id, { orderId: one.id }, { tenant: bare, user: doctor }))).toEqual([
      403,
      'feature_disabled',
    ]);
  });

  it('keeps one hospital’s orders and reports from another', async () => {
    const theirs = await marked(clinic);
    const mine = await marked();
    expect(errorOf(await attach(mine.patientId, { orderId: theirs.id }))).toEqual([
      422,
      'order_mismatch',
    ]);
    await ok(
      attach(theirs.patientId, { orderId: theirs.id }, { tenant: clinic, user: clinicDoctor }),
      201,
    );
    expect((await reports(theirs.patientId, theirs.id)).statusCode).toBe(404);
    expect(await reportIds(mine.patientId, theirs.id)).toEqual([]);
  });

  it('still lists the report beside the order after the records are merged', async () => {
    const source = await patient();
    const target = await patient();
    const one = await marked(hospital, source);
    const { document } = await ok<{ document: Doc }>(attach(source, { orderId: one.id }), 201);
    await ok(post(`/encounters/${one.encounterId}/close`, { version: one.visit.version }));
    const versions = await pool.query<{ id: string; version: number }>(
      'select id, version from patients where id = any($1)',
      [[source, target]],
    );
    const versionOf = (id: string) => versions.rows.find((row) => row.id === id)!.version;
    await ok(
      post(
        `/patients/${target}/merge`,
        {
          sourcePatientId: source,
          reason: 'Duplicate registration',
          expectedVersion: versionOf(target),
          expectedSourceVersion: versionOf(source),
        },
        { user: admin },
      ),
      201,
    );
    const listed = await ok<{ items: Doc[] }>(reports(source, one.id));
    expect(listed.items).toEqual([expect.objectContaining({ id: document.id, patientId: target })]);
  });

  async function merge(source: string, target: string) {
    const { rows } = await pool.query<{ id: string; version: number }>(
      'select id, version from patients where id = any($1)',
      [[source, target]],
    );
    const versionOf = (id: string) => rows.find((row) => row.id === id)!.version;
    await ok(
      post(
        `/patients/${target}/merge`,
        {
          sourcePatientId: source,
          reason: 'Duplicate registration',
          expectedVersion: versionOf(target),
          expectedSourceVersion: versionOf(source),
        },
        { user: admin },
      ),
      201,
    );
  }
  /** A marked order of a new record, its visit closed so the record can be merged away. */
  async function closedOrder() {
    const one = await marked();
    await ok(post(`/encounters/${one.encounterId}/close`, { version: one.visit.version }));
    return one;
  }
  const placeOf = async (documentId: string) =>
    (
      await pool.query<{ patient_id: string; original_patient_id: string | null }>(
        'select patient_id, original_patient_id from patient_documents where id = $1',
        [documentId],
      )
    ).rows[0];

  it('takes the report of a merged record’s order from the survivor, and gives it back', async () => {
    const one = await closedOrder();
    const source = one.patientId;
    const target = await patient();
    await merge(source, target);

    expect(errorOf(await attach(source, { orderId: one.id }))).toEqual([409, 'patient_merged']);
    // Only with the order named: the visit itself takes no other file from the survivor.
    expect(errorOf(await attach(target, { encounterId: one.encounterId }))).toEqual([
      422,
      'encounter_mismatch',
    ]);
    expect(errorOf(await attach(await patient(), { orderId: one.id }))).toEqual([
      422,
      'order_mismatch',
    ]);
    expect(errorOf(await attach(target, { orderId: one.id }, { user: receptionist }))).toEqual([
      403,
      'forbidden',
    ]);

    const { document } = await ok<{ document: Doc }>(attach(target, { orderId: one.id }), 201);
    expect(document).toMatchObject({
      patientId: target,
      orderId: one.id,
      encounterId: one.encounterId,
    });
    expect(await placeOf(document.id)).toEqual({
      patient_id: target,
      original_patient_id: source,
    });
    expect(await reportIds(source, one.id)).toEqual([document.id]);
    expect(await reportIds(target, one.id)).toEqual([document.id]);

    // The merge moved no document, and the report still goes back with the record.
    await ok(post(`/patients/${source}/unmerge`, { reason: 'Two people' }, { user: admin }));
    expect(await placeOf(document.id)).toEqual({ patient_id: source, original_patient_id: null });
    expect(await reportIds(source, one.id)).toEqual([document.id]);
    expect(await reportIds(target, one.id)).toEqual([]);
    expect(errorOf(await attach(target, { orderId: one.id }))).toEqual([422, 'order_mismatch']);
  });

  it('follows a chain of merges to the surviving record', async () => {
    const one = await closedOrder();
    const middle = await patient();
    const last = await patient();
    await merge(one.patientId, middle);
    await merge(middle, last);
    expect(errorOf(await attach(middle, { orderId: one.id }))).toEqual([409, 'patient_merged']);
    const { document } = await ok<{ document: Doc }>(attach(last, { orderId: one.id }), 201);
    expect(await placeOf(document.id)).toEqual({
      patient_id: last,
      original_patient_id: one.patientId,
    });
    expect(await reportIds(one.patientId, one.id)).toEqual([document.id]);
  });

  const unmerge = (source: string) =>
    ok(post(`/patients/${source}/unmerge`, { reason: 'Two people' }, { user: admin }));
  const heldOn = async (patientId: string) =>
    (
      await ok<{ items: (Doc & { held: boolean })[] }>(
        get(`/patients/${patientId}/documents`, { user: admin }),
      )
    ).items
      .map((item) => [item.id, item.held])
      .sort();

  it('gives every document back along a chain of merges, with its hold', async () => {
    const one = await closedOrder();
    const first = one.patientId;
    const middle = await patient();
    const last = await patient();
    // One document the merges move, and a hold on the whole of the first record.
    const moved = (await ok<{ document: Doc }>(attach(first, {}), 201)).document.id;
    await ok(post(`/patients/${first}/legal-hold`, { reason: 'Court case' }, { user: admin }), 201);
    await merge(first, middle);
    // Filed on the middle record before it is merged away, and on the last one after.
    const early = (await ok<{ document: Doc }>(attach(middle, { orderId: one.id }), 201)).document;
    await merge(middle, last);
    const late = (await ok<{ document: Doc }>(attach(last, { orderId: one.id }), 201)).document;
    const all = [moved, early.id, late.id];
    const held = all.map((id) => [id, true]).sort();

    await unmerge(middle);
    for (const id of all) {
      expect(await placeOf(id)).toEqual({ patient_id: middle, original_patient_id: first });
    }
    expect(await heldOn(middle)).toEqual(held);
    expect(await heldOn(last)).toEqual([]);

    await unmerge(first);
    for (const id of all) {
      expect(await placeOf(id)).toEqual({ patient_id: first, original_patient_id: null });
    }
    expect(await heldOn(first)).toEqual(held);
    expect(await heldOn(middle)).toEqual([]);
    expect((await reportIds(first, one.id)).sort()).toEqual([early.id, late.id].sort());
  });

  it('needs document:upload to reach the surviving record', async () => {
    const one = await closedOrder();
    const theirs = await patient();
    const own = await patient(hospital, doctor.id);
    await merge(one.patientId, theirs);
    const second = await closedOrder();
    await merge(second.patientId, own);
    const restrict = (scope: string) =>
      pool.query(
        `update role_permissions set scope = $2
         where tenant_id = $1 and permission = 'document:upload' and role_id = 'doctor'`,
        [hospital.id, scope],
      );
    await restrict('own');
    try {
      expect(errorOf(await attach(theirs, { orderId: one.id }))).toEqual([404, 'not_found']);
      expect((await attach(own, { orderId: second.id })).statusCode).toBe(201);
    } finally {
      await restrict('all');
    }
  });

  it('keeps a merged record’s order from another hospital', async () => {
    const one = await closedOrder();
    const target = await patient();
    await merge(one.patientId, target);
    const theirs = await patient(clinic);
    const options = { tenant: clinic, user: clinicDoctor };
    expect(errorOf(await attach(theirs, { orderId: one.id }, options))).toEqual([
      422,
      'order_mismatch',
    ]);
    expect((await attach(target, { orderId: one.id }, options)).statusCode).toBe(404);
  });

  it('holds the rules in the database too', async () => {
    const unmarked = await order();
    const run = (sql: string, values: unknown[] = []) =>
      asTenantSql(pool, hospital.id, (client) => client.query(sql, values));
    const insert = (orderId: string, encounterId: string, category = 'outside_report') =>
      run(
        `insert into patient_documents (tenant_id, patient_id, encounter_id, order_id, category,
           title, file_name, content_type, size_bytes, created_by)
         values (app_tenant_id(), $1, $2, $3, $4, 't', 'f.pdf', 'application/pdf', 1, $5)`,
        [unmarked.patientId, encounterId, orderId, category, doctor.id],
      );
    await expect(insert(unmarked.id, unmarked.encounterId)).rejects.toMatchObject({
      code: '42501',
    });
    const one = await marked(hospital, unmarked.patientId);
    await expect(insert(one.id, unmarked.encounterId)).rejects.toMatchObject({ code: '42501' });
    await expect(insert(one.id, one.encounterId, 'consent')).rejects.toMatchObject({
      code: '23514',
    });
    await expect(insert(one.id, one.encounterId)).resolves.toMatchObject({ rowCount: 1 });
    // Where a document belongs is named only for an order of a record merged into its own.
    const stranger = await patient();
    const elsewhere = (orderId: string | null) =>
      run(
        `insert into patient_documents (tenant_id, patient_id, original_patient_id, encounter_id,
           order_id, category, title, file_name, content_type, size_bytes, created_by)
         values (app_tenant_id(), $1, $2, $3, $4, 'outside_report', 't', 'f.pdf',
           'application/pdf', 1, $5)`,
        [stranger, one.patientId, one.encounterId, orderId, doctor.id],
      );
    await expect(elsewhere(one.id)).rejects.toMatchObject({ code: '42501' });
    await expect(elsewhere(null)).rejects.toMatchObject({ code: '42501' });
    // Nor on a record that was itself merged away, though the order's record is in its family.
    const early = await closedOrder();
    const between = await patient();
    await merge(early.patientId, between);
    await merge(between, await patient());
    await expect(
      run(
        `insert into patient_documents (tenant_id, patient_id, original_patient_id, encounter_id,
           order_id, category, title, file_name, content_type, size_bytes, created_by)
         values (app_tenant_id(), $1, $2, $3, $4, 'outside_report', 't', 'f.pdf',
           'application/pdf', 1, $5)`,
        [between, early.patientId, early.encounterId, early.id, doctor.id],
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(run('update patient_documents set order_id = null')).rejects.toMatchObject({
      code: '42501',
    });
  });
});
