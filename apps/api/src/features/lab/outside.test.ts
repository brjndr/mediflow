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
 * Orders got outside the hospital (#1263) through the real app and database: who may mark and undo
 * from the consultation and from the laboratory, what is refused while a mark stands, the worklist,
 * the hospital boundary, audit, events and the database's own rules.
 */

let app: FastifyInstance;
let pool: pg.Pool;
let hospital: TestTenant;
let clinic: TestTenant;
/** The laboratory switched off. */
let closed: TestTenant;
/** Radiology and the pharmacy switched on. */
let full: TestTenant;
let doctor: TestUser;
let nurse: TestUser;
let tech: TestUser;
let receptionist: TestUser;
let clinicTech: TestUser;
const tests = new Map<string, string>();
const patients = new Map<string, string>();
const services = new Map<string, { imaging: string; procedure: string }>();
const drugs = new Map<string, string>();

interface Mark {
  id: string;
  reason: string;
  markedByName: string;
}
interface Order {
  id: string;
  encounterId: string;
  status: string;
  version: number;
  obtainedOutside?: Mark;
}
interface WorkItem {
  orderId: string;
  stage: string;
  rejectedSamples: number;
  obtainedOutside?: Mark;
}
interface Options {
  tenant?: TestTenant;
  user?: TestUser;
  key?: string;
}
type Reply = {
  statusCode: number;
  body: string;
  json: <T = { error: { code: string } }>() => T;
};

const get = (url: string, options: Options = {}) =>
  app.inject({ url, headers: as((options.tenant ?? hospital).id, (options.user ?? doctor).id) });
const post = (url: string, body?: object, options: Options = {}) => {
  const { tenant = hospital, user = doctor, key = randomUUID() } = options;
  return app.inject({
    method: 'POST',
    url,
    headers: { ...as(tenant.id, user.id), 'idempotency-key': key },
    ...(body === undefined ? {} : { payload: body }),
  });
};
const errorOf = (response: Reply) => [response.statusCode, response.json().error.code];

async function ok<T>(response: Promise<Reply> | Reply, status = 200): Promise<T> {
  const reply = await response;
  if (reply.statusCode !== status) {
    throw new Error(`expected ${status}, got ${reply.statusCode} ${reply.body}`);
  }
  return reply.json<T>();
}

async function openEncounter(tenant = hospital) {
  return ok<{ id: string; version: number }>(
    post('/encounters', { patientId: patients.get(tenant.id) }, { tenant }),
    201,
  );
}

async function place(body: object, tenant = hospital, encounterId?: string) {
  const id = encounterId ?? (await openEncounter(tenant)).id;
  return ok<Order>(post(`/encounters/${id}/orders`, body, { tenant }), 201);
}

const labOrder = (tenant = hospital) =>
  place({ type: 'lab', labTestId: tests.get(tenant.id) }, tenant);

const mark = (orderId: string, options: Options = {}, reason = 'cost') =>
  post(`/orders/${orderId}/outside`, { reason }, options);
const undo = (orderId: string, markId: string, options: Options = {}) =>
  post(`/orders/${orderId}/outside/undo`, { markId }, options);
const labMark = (orderId: string, options: Options = {}, reason = 'not_offered') =>
  post(`/lab/orders/${orderId}/outside`, { reason }, { user: tech, ...options });
const labUndo = (orderId: string, markId: string, options: Options = {}) =>
  post(`/lab/orders/${orderId}/outside/undo`, { markId }, { user: tech, ...options });
const collect = (orderId: string, options: Options = {}) =>
  post(`/lab/orders/${orderId}/samples`, undefined, { user: tech, ...options });
const read = (orderId: string, options: Options = {}) =>
  ok<Order>(get(`/orders/${orderId}`, options));

const worklist = async (stage: string, options: Options = {}) =>
  (
    await ok<{ items: WorkItem[]; total?: number }>(
      get(`/lab/worklist?stage=${stage}&limit=100`, { user: tech, ...options }),
    )
  ).items;
const onList = async (stage: string, orderId: string) =>
  (await worklist(stage)).find((item) => item.orderId === orderId);

const audited = async (entity: string, entityId: string) =>
  (
    await pool.query<{ action: string }>(
      `select action from audit_log
       where tenant_id = $1 and entity = $2 and entity_id = $3 order by at`,
      [hospital.id, entity, entityId],
    )
  ).rows.map((row) => row.action);

const events = async (orderId: string) =>
  (
    await pool.query<{ event: string; payload: Record<string, unknown> }>(
      'select event, payload from outbox where tenant_id = $1 and entity_id = $2 order by occurred_at',
      [hospital.id, orderId],
    )
  ).rows;

const tenants = () => [hospital.id, clinic.id, closed.id, full.id];

const insertOne = async (sql: string, values: unknown[]) => {
  const { rows } = await pool.query<{ id: string }>(`${sql} returning id`, values);
  return rows[0]?.id ?? '';
};

async function seed(tenant: TestTenant, suffix: number) {
  patients.set(
    tenant.id,
    await insertOne(
      `insert into patients (tenant_id, mrn, first_name, last_name, dob, gender, phone, created_by)
       values ($1, $2, 'Asha', 'Test', '1980-05-01', 'female', '+91 9800000000', 'test')`,
      [tenant.id, `OB-${String(suffix).padStart(7, '0')}`],
    ),
  );
  const department = await insertOne('insert into departments (tenant_id, name) values ($1, $2)', [
    tenant.id,
    'General',
  ]);
  await pool.query(
    `insert into doctors (tenant_id, user_id, department_id, specialization, consultation_minutes)
     values ($1, $2, $3, 'General', 15)`,
    [tenant.id, doctor.id, department],
  );
  tests.set(
    tenant.id,
    await insertOne(
      `insert into lab_tests (tenant_id, code, name, department, kind, result_type, unit,
                              sample_type, container, turnaround_hours)
       values ($1, 'HB', 'Haemoglobin', 'haematology', 'test', 'numeric', 'g/dL', 'blood',
               'EDTA tube', 4)`,
      [tenant.id],
    ),
  );
  const service = (category: string, code: string) =>
    insertOne(
      `insert into services (tenant_id, code, name, category, tax_class)
       values ($1, $2, $2, $3, 'exempt')`,
      [tenant.id, code, category],
    );
  services.set(tenant.id, {
    imaging: await service('imaging', 'XR'),
    procedure: await service('procedure', 'DR'),
  });
  drugs.set(
    tenant.id,
    await insertOne(
      `insert into drugs (tenant_id, type, generic_name, form, strength, unit, schedule, tax_class)
       values ($1, 'medicine', 'Paracetamol', 'tablet', '500 mg', 'tablet', 'none', 'exempt')`,
      [tenant.id],
    ),
  );
}

beforeAll(async () => {
  app = await buildTestApp({ resolveSession: resolveTestSession });
  pool = app.database.pool;
  const features = {
    clinical: true,
    patients: true,
    lab_tests: true,
    laboratory: true,
    radiology: false,
    pharmacy: false,
  };
  hospital = await createTenant(pool, 'Outside Hospital', { features });
  clinic = await createTenant(pool, 'Outside Clinic', { features });
  closed = await createTenant(pool, 'Outside Closed', {
    features: { ...features, laboratory: false },
  });
  full = await createTenant(pool, 'Outside Full', {
    features: { ...features, radiology: true, pharmacy: true },
  });
  for (const tenant of [hospital, clinic, closed, full]) await grantRoleDefaults(app, tenant);
  const user = (name: string) => createUser(pool, name, { withPassword: false });
  doctor = await user('Outside Doctor');
  nurse = await user('Outside Nurse');
  tech = await user('Outside Technician');
  receptionist = await user('Outside Desk');
  clinicTech = await user('Outside Clinic Technician');
  for (const tenant of [hospital, clinic, closed, full]) {
    await addMembership(pool, doctor, tenant, 'doctor');
  }
  await addMembership(pool, nurse, hospital, 'nurse');
  await addMembership(pool, tech, hospital, 'lab_technician');
  await addMembership(pool, tech, closed, 'lab_technician');
  await addMembership(pool, receptionist, hospital, 'receptionist');
  await addMembership(pool, clinicTech, clinic, 'lab_technician');
  for (const [index, tenant] of [hospital, clinic, closed, full].entries()) {
    await seed(tenant, index + 1);
  }
});

afterAll(async () => {
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query('set local session_replication_role = replica');
    for (const table of [
      'order_outside_marks',
      'lab_samples',
      'lab_accession_counters',
      'orders',
      'prescriptions',
      'encounters',
      'outbox',
      'lab_tests',
      'services',
      'drugs',
      'doctors',
      'departments',
      'patients',
    ]) {
      await client.query(`delete from ${table} where tenant_id = any($1)`, [tenants()]);
    }
    await client.query('commit');
  } finally {
    client.release();
  }
  await deleteUsers(pool, [doctor, nurse, tech, receptionist, clinicTech]);
  await deleteTenants(pool, [hospital, clinic, closed, full]);
  await app.close();
});

describe('marking from the consultation', () => {
  it('marks an order with a reason, keeps its status, audits it and emits an event', async () => {
    const order = await labOrder();
    const marked = await ok<Order>(mark(order.id, { user: nurse }, 'patient_choice'));
    expect(marked).toMatchObject({
      status: 'placed',
      version: order.version,
      obtainedOutside: { reason: 'patient_choice', markedByName: 'Outside Nurse' },
    });
    const markId = marked.obtainedOutside?.id ?? '';
    expect(await audited('order_outside_mark', markId)).toEqual(['create']);
    expect(await audited('order', order.id)).toContain('update');
    const emitted = await events(order.id);
    expect(emitted.map((e) => e.event)).toEqual(['order.placed', 'order.marked_outside']);
    expect(emitted[1]?.payload).toMatchObject({ markId, reason: 'patient_choice', type: 'lab' });
    expect(errorOf(await mark(order.id))).toEqual([409, 'already_marked']);
  });

  it('repeats a key without marking again, and takes only the reasons listed', async () => {
    const order = await labOrder();
    const key = randomUUID();
    await ok(mark(order.id, { key }));
    const again = await ok<Order>(mark(order.id, { key }));
    expect(again.obtainedOutside?.reason).toBe('cost');
    expect((await mark(order.id, {}, 'because')).statusCode).toBe(400);
    expect((await events(order.id)).length).toBe(2);
  });

  it('undoes a mark by its id, keeping it as history, also after the visit closed', async () => {
    const encounter = await openEncounter();
    const order = await place(
      { type: 'procedure', serviceId: services.get(hospital.id)?.procedure },
      hospital,
      encounter.id,
    );
    const first = (await ok<Order>(mark(order.id))).obtainedOutside?.id ?? '';
    await ok(post(`/encounters/${encounter.id}/close`, { version: encounter.version }));
    const undone = await ok<Order>(undo(order.id, first));
    expect(undone.obtainedOutside).toBeUndefined();
    expect(errorOf(await undo(order.id, first))).toEqual([409, 'not_marked']);
    // Marked again after the visit closed; the first id no longer undoes anything.
    const second = (await ok<Order>(mark(order.id))).obtainedOutside?.id;
    expect(second).not.toBe(first);
    expect(errorOf(await undo(order.id, first))).toEqual([409, 'not_marked']);
    const { rows } = await pool.query<{ undone: boolean }>(
      `select undone_at is not null as undone from order_outside_marks
       where order_id = $1 order by marked_at`,
      [order.id],
    );
    expect(rows.map((row) => row.undone)).toEqual([true, false]);
    expect(await audited('order_outside_mark', first)).toEqual(['create', 'update']);
    expect((await events(order.id)).map((e) => e.event)).toContain('order.outside_undone');
  });

  it('neither moves nor completes a marked order, and still cancels it', async () => {
    const order = await place({
      type: 'procedure',
      serviceId: services.get(hospital.id)?.procedure,
    });
    await ok(mark(order.id));
    const move = () =>
      post(`/orders/${order.id}/status`, { version: order.version, status: 'accepted' });
    expect(errorOf(await move())).toEqual([409, 'obtained_outside']);
    const cancelled = await ok<Order>(
      post(`/orders/${order.id}/cancel`, { version: order.version, reason: 'Not needed' }),
    );
    expect(cancelled.status).toBe('cancelled');
    expect((await events(order.id)).map((e) => e.event)).not.toContain('order.completed');
  });

  it('refuses a diet order, and one that has started', async () => {
    const diet = await place({ type: 'diet', instructions: 'Soft diet' });
    expect(errorOf(await mark(diet.id))).toEqual([409, 'diet_order']);
    const order = await place({
      type: 'procedure',
      serviceId: services.get(hospital.id)?.procedure,
    });
    const accepted = await ok<Order>(
      post(`/orders/${order.id}/status`, { version: order.version, status: 'accepted' }),
    );
    await ok(
      post(`/orders/${order.id}/status`, { version: accepted.version, status: 'in_progress' }),
    );
    expect(errorOf(await mark(order.id))).toEqual([409, 'invalid_transition']);
  });

  it('covers the orders of a module that is off, and waits for radiology and pharmacy', async () => {
    const imaging = (tenant: TestTenant) =>
      place({ type: 'imaging', serviceId: services.get(tenant.id)?.imaging }, tenant);
    const medicine = async (tenant: TestTenant) => {
      const encounter = await openEncounter(tenant);
      const written = await ok<{ lines: Order[] }>(
        post(
          `/encounters/${encounter.id}/prescriptions`,
          {
            lines: [{ drugId: drugs.get(tenant.id), dose: '1', route: 'oral', frequency: 'OD' }],
          },
          { tenant },
        ),
        201,
      );
      return written.lines[0] as Order;
    };
    await ok(mark((await imaging(hospital)).id));
    await ok(mark((await medicine(hospital)).id));
    await ok(mark((await labOrder(closed)).id, { tenant: closed }));
    expect(errorOf(await mark((await imaging(full)).id, { tenant: full }))).toEqual([
      409,
      'outside_not_available',
    ]);
    expect(errorOf(await mark((await medicine(full)).id, { tenant: full }))).toEqual([
      409,
      'outside_not_available',
    ]);
    // The laboratory off: its own route is closed, the consultation's covers it.
    const order = await labOrder(closed);
    expect(errorOf(await labMark(order.id, { tenant: closed }))).toEqual([403, 'feature_disabled']);
  });

  it('needs order:markOutside, and reaches the hospital’s own orders only', async () => {
    const order = await labOrder();
    expect(errorOf(await mark(order.id, { user: tech }))).toEqual([403, 'permission_denied']);
    expect(errorOf(await mark(order.id, { user: receptionist }))).toEqual([
      403,
      'permission_denied',
    ]);
    expect(errorOf(await mark(order.id, { tenant: clinic }))).toEqual([404, 'order_not_found']);
    const markId = (await ok<Order>(mark(order.id))).obtainedOutside?.id ?? '';
    expect(errorOf(await undo(order.id, markId, { tenant: clinic }))).toEqual([
      404,
      'order_not_found',
    ]);
    expect((await read(order.id)).obtainedOutside?.id).toBe(markId);
  });
});

describe('the laboratory', () => {
  it('takes a marked order off the open stages and lists it as done outside', async () => {
    const order = await labOrder();
    expect(await onList('to_collect', order.id)).toBeDefined();
    expect((await labMark(order.id)).statusCode).toBe(204);
    expect(await onList('to_collect', order.id)).toBeUndefined();
    const item = await onList('obtained_outside', order.id);
    expect(item).toMatchObject({
      stage: 'obtained_outside',
      obtainedOutside: { reason: 'not_offered', markedByName: 'Outside Technician' },
    });
    expect(errorOf(await collect(order.id))).toEqual([409, 'obtained_outside']);
    // The consultation reads the same mark.
    expect((await read(order.id)).obtainedOutside?.id).toBe(item?.obtainedOutside?.id);

    expect((await labUndo(order.id, item?.obtainedOutside?.id ?? '')).statusCode).toBe(204);
    expect(await onList('obtained_outside', order.id)).toBeUndefined();
    expect(await onList('to_collect', order.id)).toBeDefined();
    expect((await collect(order.id)).statusCode).toBe(201);
  });

  it('refuses an order with a standing sample until the sample is rejected', async () => {
    const order = await labOrder();
    const sample = await ok<{ id: string; version: number }>(collect(order.id), 201);
    expect(errorOf(await labMark(order.id))).toEqual([409, 'already_collected']);
    expect(errorOf(await mark(order.id))).toEqual([409, 'already_collected']);
    await ok(
      post(
        `/lab/samples/${sample.id}/reject`,
        { version: sample.version, reason: 'clotted' },
        { user: tech },
      ),
    );
    expect((await labMark(order.id)).statusCode).toBe(204);
    expect(await onList('obtained_outside', order.id)).toMatchObject({ rejectedSamples: 1 });
  });

  it('needs labSample:markOutside, and reaches lab orders of the hospital only', async () => {
    const order = await labOrder();
    expect(errorOf(await labMark(order.id, { user: nurse }))).toEqual([403, 'permission_denied']);
    expect(errorOf(await labMark(order.id, { user: doctor }))).toEqual([403, 'permission_denied']);
    expect(errorOf(await labMark(order.id, { tenant: clinic, user: clinicTech }))).toEqual([
      404,
      'order_not_found',
    ]);
    const procedure = await place({
      type: 'procedure',
      serviceId: services.get(hospital.id)?.procedure,
    });
    expect(errorOf(await labMark(procedure.id))).toEqual([404, 'order_not_found']);
  });
});

describe('a narrowed scope', () => {
  const setScope = (role: string, permission: string, scope: string) =>
    pool.query(
      `update role_permissions set scope = $4
       where tenant_id = $1 and role_id = $2 and permission = $3`,
      [hospital.id, role, permission, scope],
    );

  it('reaches the consultation’s own orders only, and nothing from the laboratory', async () => {
    const order = await labOrder();
    await setScope('nurse', 'order:markOutside', 'own');
    await setScope('lab_technician', 'labSample:markOutside', 'own');
    try {
      expect(errorOf(await mark(order.id, { user: nurse }))).toEqual([404, 'order_not_found']);
      expect(errorOf(await labMark(order.id))).toEqual([404, 'order_not_found']);
      expect((await read(order.id)).obtainedOutside).toBeUndefined();
    } finally {
      await setScope('nurse', 'order:markOutside', 'all');
      await setScope('lab_technician', 'labSample:markOutside', 'all');
    }
  });

  it('refuses a repeat from someone who no longer reaches the order', async () => {
    const order = await labOrder();
    const key = randomUUID();
    expect((await labMark(order.id, { key })).statusCode).toBe(204);
    expect((await labMark(order.id, { key })).statusCode).toBe(204);
    await setScope('lab_technician', 'labSample:markOutside', 'own');
    try {
      expect(errorOf(await labMark(order.id, { key }))).toEqual([404, 'order_not_found']);
    } finally {
      await setScope('lab_technician', 'labSample:markOutside', 'all');
    }
  });
});

describe('the database', () => {
  const markSql = `insert into order_outside_marks (tenant_id, order_id, reason, marked_by)
    values (app_tenant_id(), $1, 'cost', $2)`;

  it('moves a marked order nowhere but to cancelled, and collects no sample for it', async () => {
    const order = await labOrder();
    await ok(mark(order.id));
    await expect(
      asTenantSql(pool, hospital.id, (sql) =>
        sql.query(`update orders set status = 'accepted', status_changed_by = $2 where id = $1`, [
          order.id,
          tech.id,
        ]),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      asTenantSql(pool, hospital.id, (sql) =>
        sql.query(
          `insert into lab_samples (tenant_id, order_id, encounter_id, patient_id, lab_test_id,
             accession_id, sample_type, collected_by)
           select tenant_id, id, encounter_id, patient_id, lab_test_id, '000000-0001', 'blood', $2
           from orders where id = $1`,
          [order.id, tech.id],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('marks no diet order, and none with a standing sample', async () => {
    const diet = await place({ type: 'diet', instructions: 'Soft diet' });
    await expect(
      asTenantSql(pool, hospital.id, (sql) => sql.query(markSql, [diet.id, tech.id])),
    ).rejects.toMatchObject({ code: '42501' });
    const order = await labOrder();
    await ok(collect(order.id), 201);
    await expect(
      asTenantSql(pool, hospital.id, (sql) => sql.query(markSql, [order.id, tech.id])),
    ).rejects.toMatchObject({ constraint: 'order_outside_marks_sample_stands' });
  });

  it('counts a part of a medicine only', async () => {
    const order = await labOrder();
    await expect(
      asTenantSql(pool, hospital.id, (sql) =>
        sql.query(
          `insert into order_outside_marks (tenant_id, order_id, reason, quantity, marked_by)
           values (app_tenant_id(), $1, 'cost', 2, $2)`,
          [order.id, tech.id],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('keeps a mark: never removed or rewritten, and hidden from another hospital', async () => {
    const order = await labOrder();
    await ok(mark(order.id));
    for (const statement of [
      "update order_outside_marks set reason = 'cost'",
      'delete from order_outside_marks',
    ]) {
      await expect(
        asTenantSql(pool, hospital.id, (sql) => sql.query(statement)),
      ).rejects.toMatchObject({ code: '42501' });
    }
    const seen = await asTenantSql(pool, clinic.id, async (sql) => ({
      read: (await sql.query('select 1 from order_outside_marks')).rowCount,
      undone: (
        await sql.query('update order_outside_marks set undone_at = now(), undone_by = $1', [
          tech.id,
        ])
      ).rowCount,
    }));
    expect(seen).toEqual({ read: 0, undone: 0 });
    await expect(
      asTenantSql(pool, clinic.id, (sql) => sql.query(markSql, [order.id, tech.id])),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('lets one of a collection and a mark made at the same moment through', async () => {
    const order = await labOrder();
    const [collected, marked] = await Promise.all([collect(order.id), labMark(order.id)]);
    expect([collected.statusCode < 300, marked.statusCode < 300].filter(Boolean)).toHaveLength(1);
    expect([collected.statusCode, marked.statusCode]).toContain(409);
  });
});
