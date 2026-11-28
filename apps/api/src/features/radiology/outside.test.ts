import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addMembership,
  as,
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
 * Imaging orders got done outside the hospital (#1265): marking from radiology and from the
 * consultation, the released slot, what is refused while a mark stands, the worklist, the
 * hospital boundary and the database's own rules.
 */

let app: FastifyInstance;
let pool: pg.Pool;
let hospital: TestTenant;
let clinic: TestTenant;
/** Radiology switched off. */
let closed: TestTenant;
let admin: TestUser;
let doctor: TestUser;
let radiologist: TestUser;
let clinicRadiologist: TestUser;
/** A custom role that reads the worklist and nothing more. */
let reader: TestUser;
const catalog = { chest: '', knee: '', clinicChest: '' };
const patients = { asha: '', clinic: '' };

interface Study {
  id: string;
  orderId: string;
  modality: string;
  scheduledAt?: string;
  scheduledByName?: string;
  performedAt?: string;
  performedByName?: string;
  version: number;
}
interface WorkItem {
  orderId: string;
  patientName: string;
  patientMrn: string;
  patientDob?: string;
  itemName: string;
  modality: string;
  priority: string;
  stage: string;
  orderStatus: string;
  study?: Study;
  patientSex?: string;
  reportStatus?: string;
  reportSignedByName?: string;
}
interface Page<Item> {
  items: Item[];
  nextCursor: string | null;
  total?: number;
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
  app.inject({
    url,
    headers: as((options.tenant ?? hospital).id, (options.user ?? radiologist).id),
  });
const post = (url: string, body?: object, options: Options = {}) => {
  const { tenant = hospital, user = radiologist, key = randomUUID() } = options;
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

const SLOT = 15 * 60_000;
/** The start of a slot `steps` slots after the next one. */
const slot = (steps = 0) =>
  new Date((Math.floor(Date.now() / SLOT) + 1 + steps) * SLOT).toISOString();

/** An imaging order of a new walk-in encounter, placed by the doctor. */
async function placeOrder(
  serviceId = catalog.chest,
  { tenant = hospital, priority = 'routine' }: { tenant?: TestTenant; priority?: string } = {},
) {
  const patientId = tenant === hospital ? patients.asha : patients.clinic;
  const encounter = await ok<{ id: string }>(
    post('/encounters', { patientId }, { tenant, user: doctor }),
    201,
  );
  return ok<{ id: string; version: number }>(
    post(
      `/encounters/${encounter.id}/orders`,
      { type: 'imaging', serviceId, priority },
      { tenant, user: doctor },
    ),
    201,
  );
}

const schedule = (orderId: string, body: object, options: Options = {}) =>
  post(`/radiology/orders/${orderId}/schedule`, body, options);
const scheduled = async (serviceId = catalog.chest) => {
  const order = await placeOrder(serviceId);
  const study = await ok<Study>(schedule(order.id, { scheduledAt: slot() }));
  return { order, study };
};
const perform = (study: Study, options: Options = {}) =>
  post(`/radiology/orders/${study.orderId}/perform`, { version: study.version }, options);
const unschedule = (study: Study, options: Options = {}) =>
  post(`/radiology/orders/${study.orderId}/unschedule`, { version: study.version }, options);

const worklist = (query: string, options: Options = {}) =>
  ok<Page<WorkItem>>(get(`/radiology/worklist?limit=100&${query}`, options));
const itemOf = async (orderId: string, stage: string) =>
  (await worklist(`stage=${stage}`)).items.find((each) => each.orderId === orderId);

const audited = async (entity: string, entityId: string) =>
  (
    await pool.query<{ action: string }>(
      `select action from audit_log
       where tenant_id = $1 and entity = $2 and entity_id = $3 order by at`,
      [hospital.id, entity, entityId],
    )
  ).rows.map((row) => row.action);

const events = async (entityId: string) =>
  (
    await pool.query<{ event: string; payload: Record<string, unknown> }>(
      'select event, payload from outbox where tenant_id = $1 and entity_id = $2 order by occurred_at',
      [hospital.id, entityId],
    )
  ).rows;

const tenants = () => [hospital.id, clinic.id, closed.id];

let mrn = 0;
async function addPatient(tenant: TestTenant, first: string) {
  mrn += 1;
  const { rows } = await pool.query<{ id: string }>(
    `insert into patients (tenant_id, mrn, first_name, last_name, dob, gender, phone, created_by)
     values ($1, $2, $3, 'Test', '1980-05-01', 'female', '+91 9800000000', 'test') returning id`,
    [tenant.id, `RD-${String(mrn).padStart(7, '0')}`, first],
  );
  return rows[0]?.id ?? '';
}

async function addDoctor(tenant: TestTenant, user: TestUser) {
  const { rows } = await pool.query<{ id: string }>(
    'insert into departments (tenant_id, name) values ($1, $2) returning id',
    [tenant.id, 'General'],
  );
  await pool.query(
    `insert into doctors (tenant_id, user_id, department_id, specialization, consultation_minutes)
     values ($1, $2, $3, 'General', 15)`,
    [tenant.id, user.id, rows[0]?.id],
  );
}

async function addService(tenant: TestTenant, code: string, modality: string | null) {
  const { rows } = await pool.query<{ id: string }>(
    `insert into services (tenant_id, code, name, category, tax_class, modality)
     values ($1, $2, $3, 'imaging', 'exempt', $4) returning id`,
    [tenant.id, code, `${code} study`, modality],
  );
  return rows[0]?.id ?? '';
}

beforeAll(async () => {
  app = await buildTestApp({ resolveSession: resolveTestSession });
  pool = app.database.pool;
  const features = {
    clinical: true,
    patients: true,
    services: true,
    radiology: true,
    templates: true,
  };
  hospital = await createTenant(pool, 'Radiology Hospital', { features });
  clinic = await createTenant(pool, 'Radiology Clinic', { features });
  closed = await createTenant(pool, 'Radiology Closed', {
    features: { ...features, radiology: false },
  });
  for (const tenant of [hospital, clinic, closed]) await grantRoleDefaults(app, tenant);
  const user = (name: string) => createUser(pool, name, { withPassword: false });
  admin = await user('Radiology Admin');
  doctor = await user('Radiology Doctor');
  radiologist = await user('Radiologist');
  clinicRadiologist = await user('Clinic Radiologist');
  reader = await user('Worklist Reader');
  await addMembership(pool, admin, hospital, 'admin');
  await addMembership(pool, doctor, hospital, 'doctor');
  await addMembership(pool, doctor, clinic, 'doctor');
  await addMembership(pool, doctor, closed, 'doctor');
  await addMembership(pool, radiologist, hospital, 'radiologist');
  await addMembership(pool, radiologist, closed, 'radiologist');
  await addMembership(pool, clinicRadiologist, clinic, 'radiologist');
  await pool.query(
    "insert into roles (tenant_id, id, name) values ($1, 'worklist_reader', 'Worklist reader')",
    [hospital.id],
  );
  await pool.query(
    `insert into role_permissions (tenant_id, role_id, permission)
     values ($1, 'worklist_reader', 'imagingStudy:read')`,
    [hospital.id],
  );
  await addMembership(pool, reader, hospital, 'worklist_reader');
  await addDoctor(hospital, doctor);
  await addDoctor(clinic, doctor);
  await addDoctor(closed, doctor);
  patients.asha = await addPatient(hospital, 'Asha');
  patients.clinic = await addPatient(clinic, 'Dina');
  catalog.chest = await addService(hospital, 'XR-CHEST', 'xray');
  catalog.knee = await addService(hospital, 'MR-KNEE', null);
  catalog.clinicChest = await addService(clinic, 'XR-CHEST', 'xray');
});

afterAll(async () => {
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query('set local session_replication_role = replica');
    for (const table of [
      'imaging_report_addenda',
      'imaging_reports',
      'template_versions',
      'templates',
      'imaging_studies',
      'order_outside_marks',
      'orders',
      'encounters',
      'outbox',
      'services',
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
  await deleteUsers(pool, [admin, doctor, radiologist, clinicRadiologist, reader]);
  await deleteTenants(pool, [hospital, clinic, closed]);
  await app.close();
});

interface Marked extends WorkItem {
  obtainedOutside?: { id: string; reason: string; markedByName: string };
}
const mark = (orderId: string, options: Options = {}) =>
  post(`/radiology/orders/${orderId}/outside`, { reason: 'not_offered' }, options);
const undo = (orderId: string, markId: string, options: Options = {}) =>
  post(`/radiology/orders/${orderId}/outside/undo`, { markId }, options);
const markedItem = async (orderId: string) =>
  (await itemOf(orderId, 'obtained_outside')) as Marked | undefined;
const studyRow = async (orderId: string) =>
  (
    await pool.query<{ scheduled_at: Date | null; version: number }>(
      'select scheduled_at, version from imaging_studies where order_id = $1',
      [orderId],
    )
  ).rows[0];

describe('marking from radiology', () => {
  it('releases the slot, leaves the open stages and refuses all work until undone', async () => {
    const { order, study } = await scheduled();
    const key = randomUUID();
    expect((await mark(order.id, { key })).statusCode).toBe(204);
    expect((await mark(order.id, { key })).statusCode).toBe(204);

    expect(await studyRow(order.id)).toEqual({ scheduled_at: null, version: study.version + 1 });
    for (const stage of ['to_schedule', 'scheduled', 'performed', 'reported']) {
      expect(await itemOf(order.id, stage)).toBeUndefined();
    }
    const item = await markedItem(order.id);
    expect(item).toMatchObject({
      stage: 'obtained_outside',
      orderStatus: 'accepted',
      obtainedOutside: { reason: 'not_offered', markedByName: 'Radiologist' },
    });
    expect(item?.study?.scheduledAt).toBeUndefined();
    const markId = item?.obtainedOutside?.id ?? '';
    expect(await audited('order_outside_mark', markId)).toEqual(['create']);
    expect((await events(order.id)).map((row) => row.event)).toContain('order.marked_outside');

    const next = { ...study, version: study.version + 1 };
    expect(
      errorOf(await schedule(order.id, { scheduledAt: slot(1), version: next.version })),
    ).toEqual([409, 'obtained_outside']);
    expect(errorOf(await perform(next))).toEqual([409, 'obtained_outside']);
    expect(errorOf(await unschedule(next))).toEqual([409, 'obtained_outside']);
    expect(errorOf(await mark(order.id))).toEqual([409, 'already_marked']);

    expect((await undo(order.id, markId)).statusCode).toBe(204);
    expect(errorOf(await undo(order.id, markId))).toEqual([409, 'not_marked']);
    expect(await itemOf(order.id, 'to_schedule')).toBeDefined();
    await ok(schedule(order.id, { scheduledAt: slot(1), version: next.version }));
  });

  it('marks an order never scheduled, which gets no study, and drops it once cancelled', async () => {
    const order = await placeOrder();
    expect((await mark(order.id)).statusCode).toBe(204);
    expect(errorOf(await schedule(order.id, { scheduledAt: slot() }))).toEqual([
      409,
      'obtained_outside',
    ]);
    expect(await studyRow(order.id)).toBeUndefined();
    const page = await worklist('stage=obtained_outside&modality=xray');
    expect(page.items.map((each) => each.orderId)).toContain(order.id);
    expect(page.total).toBeUndefined();

    await ok(
      post(
        `/orders/${order.id}/cancel`,
        { reason: 'Not needed', version: order.version },
        { user: doctor },
      ),
    );
    expect(await markedItem(order.id)).toBeUndefined();
  });

  it('pages the marked orders, the newest first', async () => {
    const first = await placeOrder();
    const second = await placeOrder();
    await mark(first.id);
    await mark(second.id);
    const page = await ok<Page<WorkItem>>(
      get('/radiology/worklist?stage=obtained_outside&limit=1'),
    );
    expect(page.items[0]?.orderId).toBe(second.id);
    const after = await ok<Page<WorkItem>>(
      get(`/radiology/worklist?stage=obtained_outside&limit=1&cursor=${page.nextCursor}`),
    );
    expect(after.items[0]?.orderId).toBe(first.id);
    expect(
      errorOf(await get(`/radiology/worklist?stage=scheduled&cursor=${page.nextCursor}`)),
    ).toEqual([400, 'invalid_cursor']);
  });

  it('refuses a performed study', async () => {
    const { order, study } = await scheduled();
    await ok(perform(study));
    expect(errorOf(await mark(order.id))).toEqual([409, 'invalid_transition']);
  });

  it('lets a mark or the performing through, never both', async () => {
    const { order, study } = await scheduled();
    const [marked, performed] = await Promise.all([mark(order.id), perform(study)]);
    expect([marked.statusCode === 204, performed.statusCode === 200].filter(Boolean)).toHaveLength(
      1,
    );
  });

  it('needs the permission and the switch, and reaches the hospital’s own orders', async () => {
    const order = await placeOrder();
    for (const user of [doctor, reader]) {
      expect(errorOf(await mark(order.id, { user }))).toEqual([403, 'permission_denied']);
    }
    expect(errorOf(await mark(order.id, { tenant: clinic, user: clinicRadiologist }))).toEqual([
      404,
      'order_not_found',
    ]);
    expect(errorOf(await mark(order.id, { tenant: closed }))).toEqual([403, 'feature_disabled']);
    expect((await mark(order.id, { user: admin })).statusCode).toBe(204);
    const markId = (await markedItem(order.id))?.obtainedOutside?.id ?? '';
    expect(
      errorOf(await undo(order.id, markId, { tenant: clinic, user: clinicRadiologist })),
    ).toEqual([404, 'order_not_found']);
  });
});

describe('marking from the consultation, and the database', () => {
  const consultationMark = (orderId: string) =>
    post(`/orders/${orderId}/outside`, { reason: 'cost' }, { user: doctor });

  it('releases the slot with radiology on', async () => {
    const { order } = await scheduled();
    await ok(consultationMark(order.id));
    expect((await studyRow(order.id))?.scheduled_at).toBeNull();
    expect((await markedItem(order.id))?.obtainedOutside?.reason).toBe('cost');
  });

  it('books no slot for a marked order', async () => {
    const { order } = await scheduled();
    await ok(consultationMark(order.id));
    await expect(
      pool.query(
        'update imaging_studies set scheduled_at = now(), scheduled_by = $2 where order_id = $1',
        [order.id, radiologist.id],
      ),
    ).rejects.toThrow('got outside');
  });

  it('marks no order whose study is performed, whatever the order’s status says', async () => {
    const { order } = await scheduled();
    await pool.query(
      'update imaging_studies set performed_at = now(), performed_by = $2 where order_id = $1',
      [order.id, radiologist.id],
    );
    await expect(
      pool.query(
        `insert into order_outside_marks (tenant_id, order_id, reason, marked_by)
         values ($1, $2, 'cost', $3)`,
        [hospital.id, order.id, doctor.id],
      ),
    ).rejects.toThrow('performed study');
  });
});
