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

/** Typing in the diagnosis of a paper visit from its scanned OPD sheet (#1308). */

let app: FastifyInstance;
let pool: pg.Pool;
let hospital: TestTenant;
let clinic: TestTenant;
let noClinical: TestTenant;
let noDocuments: TestTenant;
let docsOffAdmin: TestUser;
let admin: TestUser;
let doctorUser: TestUser;
/** A records clerk: the receptionist role with exactly the permissions typing needs. */
let clerk: TestUser;
let clinicAdmin: TestUser;
let offAdmin: TestUser;
let patientId = '';
let clinicPatientId = '';
let doctorId = '';

const NEEDED = [
  'medicalRecord:transcribe',
  'medicalRecord:read',
  'diagnosis:read',
  'document:read',
];

interface Options {
  tenant?: TestTenant;
  user?: TestUser;
}
const headers = ({ tenant = hospital, user = clerk }: Options = {}) => as(tenant.id, user.id);
const get = (url: string, options: Options = {}) => app.inject({ url, headers: headers(options) });
const post = (url: string, body: object, options: Options = {}, key: string = randomUUID()) =>
  app.inject({
    method: 'POST',
    url,
    headers: { ...headers(options), 'idempotency-key': key },
    payload: body,
  });
const errorOf = (reply: { statusCode: number; json: () => { error: { code: string } } }) => [
  reply.statusCode,
  reply.json().error.code,
];

interface Waiting {
  encounterId: string;
  doctorName: string;
  sheets: { documentId: string; title: string }[];
}

async function one(sql: string, params: unknown[]): Promise<string> {
  return (await pool.query<{ id: string }>(sql, params)).rows[0]!.id;
}
const patient = (tenant: TestTenant) =>
  one(
    `insert into patients (tenant_id, mrn, first_name, last_name, dob, gender, phone, created_by)
     values ($1, 'PD-0000001', 'Paper', 'Patient', '1980-05-01', 'female', '+91 9800000000', 'test')
     returning id`,
    [tenant.id],
  );
const visit = (
  { tenant = hospital, patient: of = patientId, type = 'opd', status = 'closed' } = {},
  doctor: string | null = null,
) =>
  one(
    `insert into encounters (tenant_id, patient_id, type, status, opened_by, ended_at, ended_by,
       attending_doctor_id)
     values ($1, $2, $3, $4, $5, case when $4 = 'open' then null else now() end,
             case when $4 = 'open' then null else $5::uuid end, $6) returning id`,
    [tenant.id, of, type, status, admin.id, doctor],
  );
const sheet = (
  encounterId: string,
  { tenant = hospital, patient: of = patientId, status = 'clean', category = 'opd_sheet' } = {},
) =>
  one(
    `insert into patient_documents (tenant_id, patient_id, encounter_id, category, title,
       file_name, content_type, size_bytes, status, created_by, uploaded_at)
     values ($1, $2, $3, $4, 'Sheet', 's.pdf', 'application/pdf', 10, $5, $6,
             case when $5 = 'pending' then null else now() end) returning id`,
    [tenant.id, of, encounterId, category, status, admin.id],
  );
const waiting = async (options: Options = {}) => {
  const reply = await get('/records/opd-sheets?limit=100', options);
  expect(reply.statusCode).toBe(200);
  return reply.json<{ items: Waiting[]; total: number }>();
};
const type = (
  encounterId: string,
  documentId: string,
  options: Options = {},
  key?: string,
  diagnoses: object[] = [{ text: 'Viral fever', kind: 'final' }],
) => post(`/records/opd-sheets/${encounterId}/diagnoses`, { documentId, diagnoses }, options, key);
const standing = async (encounterId: string) =>
  (
    await pool.query<{
      text: string;
      kind: string;
      entry_source: string;
      source_document_id: string;
      recorded_by: string;
      code_id: string | null;
    }>(
      `select text, kind, entry_source, source_document_id, recorded_by, code_id
         from encounter_diagnoses where encounter_id = $1 and retracted_at is null order by text`,
      [encounterId],
    )
  ).rows;

beforeAll(async () => {
  app = await buildTestApp({ resolveSession: resolveTestSession });
  pool = app.database.pool;
  const on = { patients: true, documents: true, records: true, clinical: true };
  hospital = await createTenant(pool, 'Paper Hospital', { features: on });
  clinic = await createTenant(pool, 'Paper Clinic', { features: on });
  noClinical = await createTenant(pool, 'Paper Off', {
    features: { patients: true, documents: true, records: true },
  });
  noDocuments = await createTenant(pool, 'Paper No Files', {
    features: { patients: true, records: true, clinical: true },
  });
  for (const tenant of [hospital, clinic, noClinical, noDocuments]) {
    await grantRoleDefaults(app, tenant);
  }
  const user = (name: string) => createUser(pool, name, { withPassword: false });
  admin = await user('Paper Admin');
  doctorUser = await user('Paper Doctor');
  clerk = await user('Paper Clerk');
  clinicAdmin = await user('Paper Clinic Admin');
  offAdmin = await user('Paper Off Admin');
  await addMembership(pool, admin, hospital, 'admin');
  await addMembership(pool, doctorUser, hospital, 'doctor');
  await addMembership(pool, clerk, hospital, 'receptionist');
  await addMembership(pool, clinicAdmin, clinic, 'admin');
  await addMembership(pool, offAdmin, noClinical, 'admin');
  docsOffAdmin = await user('Paper Files Admin');
  await addMembership(pool, docsOffAdmin, noDocuments, 'admin');
  for (const permission of NEEDED) {
    await pool.query(
      `insert into role_permissions (tenant_id, role_id, permission, scope)
       values ($1, 'receptionist', $2, 'all')
       on conflict (tenant_id, role_id, permission) do update set scope = excluded.scope`,
      [hospital.id, permission],
    );
  }
  const department = await one(
    'insert into departments (tenant_id, name) values ($1, $2) returning id',
    [hospital.id, 'Medicine'],
  );
  doctorId = await one(
    `insert into doctors (tenant_id, user_id, department_id, specialization, consultation_minutes)
     values ($1, $2, $3, 'General', 15) returning id`,
    [hospital.id, doctorUser.id, department],
  );
  patientId = await patient(hospital);
  clinicPatientId = await patient(clinic);
}, 60_000);

afterAll(async () => {
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query('set local session_replication_role = replica');
    const tenants = [hospital.id, clinic.id, noClinical.id, noDocuments.id];
    for (const table of [
      'diagnosis_codings',
      'encounter_diagnoses',
      'patient_documents',
      'encounters',
      'doctors',
      'departments',
      'outbox',
      'patients',
    ]) {
      await client.query(`delete from ${table} where tenant_id = any($1)`, [tenants]);
    }
    await client.query('commit');
  } finally {
    client.release();
  }
  await deleteUsers(pool, [admin, doctorUser, clerk, clinicAdmin, offAdmin, docsOffAdmin]);
  await deleteTenants(pool, [hospital, clinic, noClinical, noDocuments]);
  await app.close();
});

describe('typing in a diagnosis from an OPD sheet', () => {
  it('lists only closed OPD visits with a readable sheet and no diagnosis', async () => {
    const wanted = await visit({}, doctorId);
    const first = await sheet(wanted);
    for (const status of ['pending', 'scanning', 'infected']) await sheet(wanted, { status });
    const left = [];
    for (const status of ['scanning', 'failed']) {
      const id = await visit();
      await sheet(id, { status });
      left.push(id);
    }
    const otherFile = await visit();
    await sheet(otherFile, { category: 'outside_report' });
    const open = await visit({ status: 'open' });
    await sheet(open);
    const daycare = await visit({ type: 'daycare' });
    await sheet(daycare);
    left.push(otherFile, open, daycare);

    const page = await waiting();
    const row = page.items.find((item) => item.encounterId === wanted);
    expect(row).toMatchObject({ doctorName: 'Paper Doctor' });
    expect(row?.sheets).toEqual([{ documentId: first, title: 'Sheet' }]);
    for (const id of left) expect(page.items.map((item) => item.encounterId)).not.toContain(id);
    expect(page.total).toBe(page.items.length);

    // A second visit, later, so there is a second page.
    const later = await visit();
    await sheet(later);
    const all = (await waiting()).items.map((item) => item.encounterId);
    expect(all.indexOf(wanted)).toBeLessThan(all.indexOf(later));
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const reply = await get(`/records/opd-sheets?limit=1${cursor ? `&cursor=${cursor}` : ''}`);
      expect(reply.statusCode).toBe(200);
      const one = reply.json<{ items: Waiting[]; nextCursor: string | null; total?: number }>();
      expect(one.total).toBe(cursor ? undefined : all.length);
      seen.push(...one.items.map((item) => item.encounterId));
      cursor = one.nextCursor;
    } while (cursor);
    expect(seen).toEqual(all);
    expect(errorOf(await get('/records/opd-sheets?cursor=nonsense'))).toEqual([
      400,
      'invalid_cursor',
    ]);
    expect((await waiting({ tenant: clinic, user: clinicAdmin })).items).toEqual([]);
  });

  it('adds the diagnoses to the closed visit with their source, and queues them for coding', async () => {
    const id = await visit({}, doctorId);
    const page = await sheet(id);
    const key = randomUUID();
    const body = [
      { text: '  Acute   gastritis ', kind: 'provisional' },
      { text: 'Anaemia', kind: 'final' },
    ];
    const reply = await type(id, page, {}, key, body);
    expect(reply.statusCode).toBe(201);
    const { diagnosisIds } = reply.json<{ diagnosisIds: string[] }>();
    expect(diagnosisIds).toHaveLength(2);
    const source = {
      entry_source: 'paper_transcription',
      source_document_id: page,
      recorded_by: clerk.id,
      code_id: null,
    };
    expect(await standing(id)).toEqual([
      { text: 'Acute gastritis', kind: 'provisional', ...source },
      { text: 'Anaemia', kind: 'final', ...source },
    ]);

    // A repeat of the request records nothing and answers the same.
    const again = await type(id, page, {}, key, body);
    expect(again.statusCode).toBe(201);
    expect(again.json<{ diagnosisIds: string[] }>().diagnosisIds.sort()).toEqual(
      [...diagnosisIds].sort(),
    );
    expect(await standing(id)).toHaveLength(2);
    expect(errorOf(await type(id, page))).toEqual([409, 'already_recorded']);

    expect((await waiting()).items.map((item) => item.encounterId)).not.toContain(id);
    const queue = (await get('/records/coding-queue?limit=100', { user: admin })).json<{
      items: { diagnosisId: string; entrySource: string; doctorName: string }[];
    }>();
    // The doctor of the visit, never the person who typed.
    expect(queue.items.find((item) => item.diagnosisId === diagnosisIds[0])).toMatchObject({
      entrySource: 'paper_transcription',
      doctorName: 'Paper Doctor',
    });
    const read = await get(`/encounters/${id}/diagnoses`, { user: admin });
    expect(read.json<{ items: object[] }>().items[0]).toMatchObject({
      entrySource: 'paper_transcription',
      sourceDocumentId: page,
      recordedByName: 'Paper Clerk',
    });
    const audited = await pool.query(
      `select 1 from audit_log where tenant_id = $1 and actor_id = $2 and action = 'create'
          and entity = 'diagnosis' and entity_id = any($3)`,
      [hospital.id, clerk.id, diagnosisIds],
    );
    expect(audited.rowCount).toBe(2);

    // Retracted by someone who may write diagnoses, the visit waits again.
    for (const diagnosisId of diagnosisIds) {
      const retracted = await post(
        `/diagnoses/${diagnosisId}/retract`,
        { reason: 'Typed wrongly' },
        { user: admin },
      );
      expect(retracted.statusCode).toBe(200);
    }
    expect((await waiting()).items.map((item) => item.encounterId)).toContain(id);
    expect((await type(id, page)).statusCode).toBe(201);
  });

  it('records once when two people type the same sheet at once', async () => {
    const id = await visit();
    const page = await sheet(id);
    const replies = await Promise.all([type(id, page), type(id, page, { user: admin })]);
    expect(replies.map((reply) => reply.statusCode).sort()).toEqual([201, 409]);
    expect(await standing(id)).toHaveLength(1);
  });

  it('refuses a sheet that cannot be read, another visit, and a blank or empty entry', async () => {
    const id = await visit();
    const good = await sheet(id);
    const other = await visit();
    const refused = [
      await sheet(other),
      await sheet(id, { status: 'scanning' }),
      await sheet(id, { category: 'outside_report' }),
    ];
    for (const documentId of refused) {
      expect(errorOf(await type(id, documentId))).toEqual([422, 'sheet_not_readable']);
    }
    await pool.query(
      `update patient_documents set retired_at = now(), retired_by = $2, retired_reason = 'wrong'
        where id = $1`,
      [good, admin.id],
    );
    expect(errorOf(await type(id, good))).toEqual([422, 'sheet_not_readable']);
    const eleven = Array.from({ length: 11 }, (_, n) => ({ text: `D${n}`, kind: 'final' }));
    for (const diagnoses of [[], [{ text: '   ', kind: 'final' }], [{ text: 'x' }], eleven]) {
      expect((await type(id, good, {}, undefined, diagnoses)).statusCode).toBe(400);
    }
    for (const closedNot of [
      await visit({ status: 'open' }),
      await visit({ type: 'daycare' }),
      randomUUID(),
    ]) {
      expect(errorOf(await type(closedNot, good))).toEqual([404, 'not_found']);
    }
    expect(await standing(id)).toEqual([]);
  });

  it('leaves out, and refuses, a visit on a record merged into another', async () => {
    const source = await one(
      `insert into patients (tenant_id, mrn, first_name, last_name, dob, gender, phone, created_by)
       values ($1, 'PD-0000002', 'Merged', 'Away', '1980-05-01', 'female', '+91 9800000001', 'test')
       returning id`,
      [hospital.id],
    );
    const id = await visit({ patient: source });
    const page = await sheet(id, { patient: source });
    const listed = async () => (await waiting()).items.map((item) => item.encounterId);
    expect(await listed()).toContain(id);
    await pool.query('update patients set merged_into_id = $2 where id = $1', [source, patientId]);
    expect(await listed()).not.toContain(id);
    expect(errorOf(await type(id, page))).toEqual([409, 'patient_merged']);
    expect(await standing(id)).toEqual([]);
  });

  it('is refused without every permission, for another hospital and with the module off', async () => {
    const id = await visit();
    const page = await sheet(id);
    // A doctor may write diagnoses, but is not the records desk.
    expect((await type(id, page, { user: doctorUser })).statusCode).toBe(403);
    expect((await get('/records/opd-sheets', { user: doctorUser })).statusCode).toBe(403);
    for (const permission of NEEDED) {
      await pool.query(
        `delete from role_permissions where tenant_id = $1 and role_id = 'receptionist'
            and permission = $2`,
        [hospital.id, permission],
      );
      expect((await type(id, page)).statusCode, permission).toBe(403);
      expect((await get('/records/opd-sheets')).statusCode, permission).toBe(403);
      await pool.query(
        `insert into role_permissions (tenant_id, role_id, permission, scope)
         values ($1, 'receptionist', $2, 'all')`,
        [hospital.id, permission],
      );
    }
    // A narrower sight of diagnoses is not enough: the desk reads every sheet.
    await pool.query(
      `update role_permissions set scope = 'own' where tenant_id = $1 and role_id = 'receptionist'
          and permission = 'diagnosis:read'`,
      [hospital.id],
    );
    expect((await type(id, page)).statusCode).toBe(403);
    await pool.query(
      `update role_permissions set scope = 'all' where tenant_id = $1 and role_id = 'receptionist'
          and permission = 'diagnosis:read'`,
      [hospital.id],
    );

    expect(errorOf(await type(id, page, { tenant: clinic, user: clinicAdmin }))).toEqual([
      404,
      'not_found',
    ]);
    // Another hospital's sheet on this hospital's visit.
    const theirs = await visit({ tenant: clinic, patient: clinicPatientId });
    const theirSheet = await sheet(theirs, { tenant: clinic, patient: clinicPatientId });
    expect(errorOf(await type(id, theirSheet))).toEqual([422, 'sheet_not_readable']);
    // Either module off: neither listed nor typed.
    for (const off of [
      { tenant: noClinical, user: offAdmin },
      { tenant: noDocuments, user: docsOffAdmin },
    ]) {
      expect((await get('/records/opd-sheets', off)).statusCode).toBe(403);
      expect((await type(id, page, off)).statusCode).toBe(403);
    }
    expect(await standing(id)).toEqual([]);
  });
});
