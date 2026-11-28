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
 * Medicines got outside the hospital (#1264) through the real app and database: marking a line
 * or what is left of one, the queue, no dispense while a mark stands, undo, and the boundaries.
 */

let app: FastifyInstance;
let pool: pg.Pool;
let hospital: TestTenant;
let clinic: TestTenant;
/** Pharmacy switched off. */
let closed: TestTenant;
let admin: TestUser;
let doctor: TestUser;
let pharmacist: TestUser;
let clinicPharmacist: TestUser;
const patients = { asha: '', clinic: '' };
const drugs = {
  para: '',
  paraBrand: '',
  paraStrong: '',
  cetirizine: '',
  clinicPara: '',
  tramadol: '',
};
const places = { pharmacy: '', store: '', clinic: '' };

interface Line {
  orderId: string;
  version: number;
  status: string;
  quantity?: number;
  dispensedQuantity: number;
  obtainedOutside?: { id: string; reason: string; markedByName: string; quantity?: number };
}
interface Prescription {
  prescriptionId: string;
  encounterId: string;
  patientName: string;
  lines: Line[];
  dispenses: Dispense[];
}
interface Dispense {
  id: string;
  orderId: string;
  drugId: string;
  itemName: string;
  quantity: number;
  substitutionReason?: string;
  batches: { batchId: string; batchNumber: string; quantity: number; returnedQuantity: number }[];
  returns: {
    id: string;
    reason: string;
    returnedByName: string;
    lines: { batchId: string; quantity: number; wasted: boolean }[];
  }[];
  dispensedByName: string;
}
interface QueueItem {
  prescriptionId: string;
  patientName: string;
  patientMrn: string;
  lineCount: number;
  openLineCount: number;
  startedLineCount: number;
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
    headers: as((options.tenant ?? hospital).id, (options.user ?? pharmacist).id),
  });
const post = (url: string, body?: object, options: Options = {}) => {
  const { tenant = hospital, user = pharmacist, key = randomUUID() } = options;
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

/** A calendar date `days` from today, in UTC: far enough from the edges for these tests. */
const day = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

const tenants = () => [hospital.id, clinic.id, closed.id];

let mrn = 0;
async function addPatient(tenant: TestTenant, first: string) {
  mrn += 1;
  const { rows } = await pool.query<{ id: string }>(
    `insert into patients (tenant_id, mrn, first_name, last_name, dob, gender, phone, created_by)
     values ($1, $2, $3, 'Test', '1980-05-01', 'female', '+91 9800000000', 'test') returning id`,
    [tenant.id, `PH-${String(mrn).padStart(7, '0')}`, first],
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

async function addDrug(
  tenant: TestTenant,
  generic: string,
  {
    brand = null,
    strength = '500 mg',
    reorderLevel = null,
    schedule = 'none',
  }: {
    brand?: string | null;
    strength?: string;
    reorderLevel?: number | null;
    schedule?: string;
  } = {},
) {
  const { rows } = await pool.query<{ id: string }>(
    `insert into drugs (tenant_id, type, generic_name, brand_name, form, strength, unit, schedule, tax_class, reorder_level)
     values ($1, 'medicine', $2, $3, 'tablet', $4, 'tablet', $6, 'standard', $5) returning id`,
    [tenant.id, generic, brand, strength, reorderLevel, schedule],
  );
  return rows[0]?.id ?? '';
}

async function addPlace(tenant: TestTenant, name: string, kind: string) {
  const { rows } = await pool.query<{ id: string }>(
    'insert into stock_locations (tenant_id, name, kind) values ($1, $2, $3) returning id',
    [tenant.id, name, kind],
  );
  return rows[0]?.id ?? '';
}

let batchCount = 0;
/** A new batch with stock at a place, posted to the ledger as opening stock. */
async function stockIn(
  drugId: string,
  quantity: number,
  { locationId = places.pharmacy, expiryDays = 400, tenant = hospital } = {},
) {
  batchCount += 1;
  const { rows } = await pool.query<{ id: string }>(
    `insert into stock_batches (tenant_id, drug_id, batch_number, expiry_date, created_by)
     values ($1, $2, $3, $4, $5) returning id`,
    [tenant.id, drugId, `PB${String(batchCount).padStart(4, '0')}`, day(expiryDays), admin.id],
  );
  const batchId = rows[0]?.id ?? '';
  await pool.query(
    `insert into stock_ledger (tenant_id, batch_id, drug_id, location_id, quantity, source, source_id, reason, actor_id)
     values ($1, $2, $3, $4, $5, 'adjustment', $6, 'opening', $7)`,
    [tenant.id, batchId, drugId, locationId, quantity, randomUUID(), admin.id],
  );
  return batchId;
}

const onHand = async (batchId: string, locationId = places.pharmacy) =>
  (
    await pool.query<{ on_hand: number }>(
      'select on_hand from stock_balances where batch_id = $1 and location_id = $2',
      [batchId, locationId],
    )
  ).rows[0]?.on_hand ?? 0;

/** A prescription of a new encounter, written by the doctor; its lines in order. */
async function prescribe(
  lines: { drugId: string; quantity?: number }[],
  { tenant = hospital }: { tenant?: TestTenant } = {},
) {
  const patientId = tenant === hospital ? patients.asha : patients.clinic;
  const encounter = await ok<{ id: string }>(
    post('/encounters', { patientId }, { tenant, user: doctor }),
    201,
  );
  return ok<{ id: string; lines: { id: string; version: number }[] }>(
    post(
      `/encounters/${encounter.id}/prescriptions`,
      {
        lines: lines.map((line) => ({
          drugId: line.drugId,
          dose: '1 tablet',
          route: 'oral',
          frequency: '1-0-1',
          ...(line.quantity === undefined ? {} : { quantity: line.quantity }),
        })),
      },
      { tenant, user: doctor },
    ),
    201,
  );
}

const prescriptionOf = (id: string, options: Options = {}) =>
  ok<Prescription>(get(`/pharmacy/prescriptions/${id}`, options));
const lineOf = async (prescriptionId: string, index = 0) => {
  const line = (await prescriptionOf(prescriptionId)).lines[index];
  if (!line) throw new Error('no such line');
  return line;
};

const dispense = (
  line: { orderId: string; version: number; dispensedQuantity: number },
  batches: { batchId: string; quantity: number }[],
  extra: object = {},
  options: Options = {},
) =>
  post(
    '/pharmacy/dispenses',
    {
      orderId: line.orderId,
      expectedVersion: line.version,
      expectedDispensedQuantity: line.dispensedQuantity,
      locationId: places.pharmacy,
      batches,
      ...extra,
    },
    options,
  );

const audited = async (entity: string, entityId: string) =>
  (
    await pool.query<{ action: string }>(
      `select action from audit_log where tenant_id = $1 and entity = $2 and entity_id = $3 order by at`,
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

beforeAll(async () => {
  app = await buildTestApp({ resolveSession: resolveTestSession });
  pool = app.database.pool;
  const features = { patients: true, drugs: true, clinical: true, inventory: true, pharmacy: true };
  hospital = await createTenant(pool, 'Pharmacy Hospital', { features });
  clinic = await createTenant(pool, 'Pharmacy Clinic', { features });
  closed = await createTenant(pool, 'Pharmacy Closed', {
    features: { ...features, pharmacy: false },
  });
  for (const tenant of [hospital, clinic, closed]) await grantRoleDefaults(app, tenant);
  const user = (name: string) => createUser(pool, name, { withPassword: false });
  admin = await user('Pharmacy Admin');
  doctor = await user('Pharmacy Doctor');
  pharmacist = await user('Pharmacist');
  clinicPharmacist = await user('Clinic Pharmacist');
  await addMembership(pool, admin, hospital, 'admin');
  await addMembership(pool, doctor, hospital, 'doctor');
  await addMembership(pool, doctor, clinic, 'doctor');
  await addMembership(pool, doctor, closed, 'doctor');
  await addMembership(pool, pharmacist, hospital, 'pharmacist');
  await addMembership(pool, pharmacist, closed, 'pharmacist');
  await addMembership(pool, clinicPharmacist, clinic, 'pharmacist');
  for (const tenant of [hospital, clinic, closed]) await addDoctor(tenant, doctor);
  patients.asha = await addPatient(hospital, 'Asha');
  patients.clinic = await addPatient(clinic, 'Dina');
  drugs.para = await addDrug(hospital, 'Paracetamol', { reorderLevel: 5 });
  drugs.paraBrand = await addDrug(hospital, 'Paracetamol', { brand: 'Calpol' });
  drugs.paraStrong = await addDrug(hospital, 'Paracetamol', { strength: '650 mg' });
  drugs.cetirizine = await addDrug(hospital, 'Cetirizine', { strength: '10 mg' });
  drugs.clinicPara = await addDrug(clinic, 'Paracetamol');
  drugs.tramadol = await addDrug(hospital, 'Tramadol', { strength: '50 mg', schedule: 'h1' });
  places.pharmacy = await addPlace(hospital, 'Pharmacy counter', 'pharmacy');
  places.store = await addPlace(hospital, 'Main store', 'store');
  places.clinic = await addPlace(clinic, 'Clinic counter', 'pharmacy');
});

afterAll(async () => {
  const client = await pool.connect();
  try {
    await client.query('begin');
    // Dispenses, the ledger and the balances refuse removal to everyone: the triggers are off.
    await client.query('set local session_replication_role = replica');
    for (const table of [
      'dispense_return_lines',
      'dispense_returns',
      'dispense_lines',
      'dispenses',
      'order_outside_marks',
      'stock_ledger',
      'stock_balances',
      'stock_batches',
      'stock_locations',
      'orders',
      'prescriptions',
      'encounters',
      'outbox',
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
  await deleteUsers(pool, [admin, doctor, pharmacist, clinicPharmacist]);
  await deleteTenants(pool, [hospital, clinic, closed]);
  await app.close();
});

interface Mark {
  reason: string;
  expectedDispensedQuantity?: number;
}
const mark = (orderId: string, body: Mark = { reason: 'not_in_stock' }, options: Options = {}) =>
  post(`/pharmacy/orders/${orderId}/outside`, { expectedDispensedQuantity: 0, ...body }, options);
const undo = (orderId: string, markId: string, options: Options = {}) =>
  post(`/pharmacy/orders/${orderId}/outside/undo`, { markId }, options);
const marked = async (response: Promise<Reply>, orderId: string) => {
  const rx = await ok<Prescription>(response);
  const line = rx.lines.find((each) => each.orderId === orderId);
  if (!line) throw new Error('no such line');
  return line;
};
const queueOf = async (state: string, prescriptionId: string, options: Options = {}) => {
  const page = await ok<Page<QueueItem & { outsideLineCount: number }>>(
    get(`/pharmacy/queue?state=${state}&limit=100`, options),
  );
  return page.items.find((each) => each.prescriptionId === prescriptionId);
};

describe('a medicine got outside the hospital', () => {
  it('leaves the queue, is not dispensed, and is dispensed again once undone', async () => {
    const rx = await prescribe([{ drugId: drugs.cetirizine, quantity: 5 }]);
    const batch = await stockIn(drugs.cetirizine, 10);
    const line = await lineOf(rx.id);
    const key = randomUUID();
    const now = await marked(mark(line.orderId, { reason: 'cost' }, { key }), line.orderId);
    expect(now).toMatchObject({
      status: 'placed',
      obtainedOutside: { reason: 'cost', markedByName: 'Pharmacist' },
    });
    expect(now.obtainedOutside?.quantity).toBeUndefined();
    // A repeat changes nothing.
    await ok(mark(line.orderId, { reason: 'cost' }, { key }));
    expect(errorOf(await mark(line.orderId))).toEqual([409, 'already_marked']);
    expect(await queueOf('open', rx.id)).toBeUndefined();
    expect(await queueOf('done', rx.id)).toBeUndefined();
    expect(await queueOf('obtained_outside', rx.id)).toMatchObject({
      openLineCount: 0,
      outsideLineCount: 1,
    });
    expect(errorOf(await dispense(now, [{ batchId: batch, quantity: 1 }]))).toEqual([
      409,
      'obtained_outside',
    ]);
    expect(await onHand(batch)).toBe(10);
    const markId = now.obtainedOutside?.id ?? '';
    expect(await audited('order_outside_mark', markId)).toEqual(['create']);
    expect((await events(line.orderId)).map((each) => each.event)).toContain(
      'order.marked_outside',
    );

    const back = await marked(undo(line.orderId, markId), line.orderId);
    expect(back.obtainedOutside).toBeUndefined();
    expect(errorOf(await undo(line.orderId, markId))).toEqual([409, 'not_marked']);
    expect(await queueOf('obtained_outside', rx.id)).toBeUndefined();
    await ok(dispense(back, [{ batchId: batch, quantity: 5 }]), 201);
  });

  it('keeps what was dispensed and counts only the remainder', async () => {
    const rx = await prescribe([{ drugId: drugs.cetirizine, quantity: 10 }]);
    const batch = await stockIn(drugs.cetirizine, 20);
    const line = await lineOf(rx.id);
    await ok(dispense(line, [{ batchId: batch, quantity: 4 }]), 201);
    // Made from a reading before that dispense.
    expect(errorOf(await mark(line.orderId))).toEqual([409, 'conflict']);
    const now = await marked(
      mark(line.orderId, { reason: 'not_in_stock', expectedDispensedQuantity: 4 }),
      line.orderId,
    );
    expect(now).toMatchObject({
      status: 'in_progress',
      dispensedQuantity: 4,
      obtainedOutside: { quantity: 6 },
    });
    expect(await queueOf('open', rx.id)).toBeUndefined();
    expect(await queueOf('done', rx.id)).toMatchObject({ outsideLineCount: 1 });
    const orders = await ok<{ items: { id: string; obtainedOutside?: { quantity?: number } }[] }>(
      get(`/encounters/${(await prescriptionOf(rx.id)).encounterId}/orders`, { user: doctor }),
    );
    expect(orders.items.find((each) => each.id === line.orderId)?.obtainedOutside?.quantity).toBe(
      6,
    );
    // The version does not change for a line in progress: the mark itself refuses.
    expect(errorOf(await dispense(now, [{ batchId: batch, quantity: 1 }]))).toEqual([
      409,
      'obtained_outside',
    ]);
    expect(
      errorOf(
        await post(`/pharmacy/orders/${line.orderId}/complete`, { expectedVersion: now.version }),
      ),
    ).toEqual([409, 'obtained_outside']);
    expect((await events(line.orderId)).map((each) => each.event)).not.toContain('order.completed');
    expect(await onHand(batch)).toBe(16);
  });

  it('counts no units for a line with no quantity, and marks no finished line', async () => {
    const rx = await prescribe([
      { drugId: drugs.cetirizine },
      { drugId: drugs.cetirizine, quantity: 1 },
    ]);
    const batch = await stockIn(drugs.cetirizine, 5);
    const [open, single] = (await prescriptionOf(rx.id)).lines;
    if (!open || !single) throw new Error('two lines');
    await ok(dispense(open, [{ batchId: batch, quantity: 2 }]), 201);
    const now = await marked(
      mark(open.orderId, { reason: 'cost', expectedDispensedQuantity: 2 }),
      open.orderId,
    );
    expect(now.obtainedOutside).toBeDefined();
    expect(now.obtainedOutside?.quantity).toBeUndefined();
    await ok(dispense(single, [{ batchId: batch, quantity: 1 }]), 201);
    expect(
      errorOf(await mark(single.orderId, { reason: 'cost', expectedDispensedQuantity: 1 })),
    ).toEqual([409, 'invalid_transition']);
  });

  it('takes a mark and a dispense at once in turn', async () => {
    const rx = await prescribe([{ drugId: drugs.cetirizine }]);
    const batch = await stockIn(drugs.cetirizine, 10);
    await ok(dispense(await lineOf(rx.id), [{ batchId: batch, quantity: 1 }]), 201);
    const line = await lineOf(rx.id);
    const [given, outside] = await Promise.all([
      dispense(line, [{ batchId: batch, quantity: 2 }]),
      mark(line.orderId, { reason: 'cost', expectedDispensedQuantity: 1 }),
    ]);
    expect([
      [201, 409],
      [409, 200],
    ]).toContainEqual([given.statusCode, outside.statusCode]);
    expect(await onHand(batch)).toBe(given.statusCode === 201 ? 7 : 9);
  });

  it('is marked from the consultation too while the pharmacy is on', async () => {
    const rx = await prescribe([{ drugId: drugs.cetirizine, quantity: 2 }]);
    const line = await lineOf(rx.id);
    await ok(
      post(`/orders/${line.orderId}/outside`, { reason: 'patient_choice' }, { user: doctor }),
    );
    expect((await lineOf(rx.id)).obtainedOutside?.reason).toBe('patient_choice');
    expect(await queueOf('open', rx.id)).toBeUndefined();
  });

  it('needs dispense:markOutside and the switch, and keeps each hospital to its own', async () => {
    const rx = await prescribe([{ drugId: drugs.cetirizine, quantity: 2 }]);
    const line = await lineOf(rx.id);
    expect((await mark(line.orderId, undefined, { user: doctor })).statusCode).toBe(403);
    const other = { tenant: clinic, user: clinicPharmacist };
    expect(errorOf(await mark(line.orderId, undefined, other))).toEqual([404, 'order_not_found']);
    expect(errorOf(await mark(line.orderId, undefined, { tenant: closed }))).toEqual([
      403,
      'feature_disabled',
    ]);
    const now = await marked(mark(line.orderId), line.orderId);
    expect(errorOf(await undo(line.orderId, now.obtainedOutside?.id ?? '', other))).toEqual([
      404,
      'order_not_found',
    ]);
    expect(await queueOf('obtained_outside', rx.id, other)).toBeUndefined();
  });

  it('is held by the database: no dispense while marked, and only the remainder', async () => {
    const rx = await prescribe([{ drugId: drugs.cetirizine, quantity: 10 }]);
    const batch = await stockIn(drugs.cetirizine, 10);
    const line = await lineOf(rx.id);
    await ok(dispense(line, [{ batchId: batch, quantity: 4 }]), 201);
    const insert = (quantity: number | null) =>
      pool.query(
        `insert into order_outside_marks (tenant_id, order_id, reason, marked_by, quantity)
         values ($1, $2, 'cost', $3, $4)`,
        [hospital.id, line.orderId, pharmacist.id, quantity],
      );
    await expect(insert(null)).rejects.toThrow(/not dispensed here/);
    await expect(insert(7)).rejects.toThrow(/not dispensed here/);
    await insert(6);
    await expect(
      pool.query(
        `insert into dispenses (tenant_id, order_id, prescription_id, encounter_id, patient_id,
           location_id, prescribed_drug_id, drug_id, item_name, schedule, controlled, quantity,
           dispensed_by)
         select tenant_id, order_id, prescription_id, encounter_id, patient_id, location_id,
           prescribed_drug_id, drug_id, item_name, schedule, controlled, 1, dispensed_by
         from dispenses where order_id = $1`,
        [line.orderId],
      ),
    ).rejects.toThrow(/got outside the hospital/);
  });
});
