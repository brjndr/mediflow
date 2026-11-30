import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FileStore } from '../../core/files/store.js';
import { MemoryQueue } from '../../core/jobs/queue.js';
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
import { signDocumentDownload } from '../../core/files/signing.js';
import { scanDocument, sweepDocuments } from './files.js';

/**
 * Patient documents and the merge of two patient records (#194) through the real app and
 * database: the signed upload, the malware scan, the download link, retention and its sweep,
 * retiring, the merge (atomic, audited, documents moved) and the hospital boundary.
 */

class MemoryStore implements FileStore {
  readonly files = new Map<string, Buffer>();
  async put(key: string, data: Buffer) {
    this.files.set(key, data);
  }
  async get(key: string) {
    return this.files.get(key) ?? null;
  }
  async delete(key: string) {
    this.files.delete(key);
  }
}

const store = new MemoryStore();
const queue = new MemoryQueue();
let app: FastifyInstance;
let pool: pg.Pool;
let hospital: TestTenant;
let clinic: TestTenant;
let admin: TestUser;
let clinicAdmin: TestUser;
let receptionist: TestUser;
let pharmacist: TestUser;
const ids = { a: '', b: '', c: '', clinicPatient: '' };
let failMerge = false;

interface Upload {
  document: { id: string; status: string; retainUntil?: string; version: number };
  uploadUrl: string;
}
interface Options {
  tenant?: TestTenant;
  user?: TestUser;
}
type Reply = { statusCode: number; json: () => { error: { code: string } } };

const PDF = Buffer.from('%PDF-1.4\n%%EOF\n');
const EICAR = Buffer.from(
  '%PDF-1.4\n' + 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*' + '\n',
);

const headers = ({ tenant = hospital, user = admin }: Options = {}) => as(tenant.id, user.id);
const get = (url: string, options: Options = {}) => app.inject({ url, headers: headers(options) });
const send = (
  method: 'POST' | 'PUT',
  url: string,
  body: object,
  options: Options = {},
  key = randomUUID(),
) =>
  app.inject({
    method,
    url,
    headers: { ...headers(options), 'idempotency-key': key },
    payload: body,
  });
const post = (url: string, body: object, options: Options = {}, key = randomUUID()) =>
  send('POST', url, body, options, key);
const put = (url: string, data: Buffer, contentType: string) =>
  app.inject({ method: 'PUT', url, headers: { 'content-type': contentType }, payload: data });
const errorOf = (reply: Reply) => [reply.statusCode, reply.json().error.code];

const ask = (patientId: string, body: object = {}, options: Options = {}) =>
  post(
    `/patients/${patientId}/documents`,
    {
      category: 'outside_report',
      title: 'Blood report',
      fileName: 'report.pdf',
      contentType: 'application/pdf',
      size: PDF.length,
      ...body,
    },
    options,
  );

async function uploaded(patientId: string, data = PDF, body: object = {}, options: Options = {}) {
  const asked = await ask(patientId, { size: data.length, ...body }, options);
  expect(asked.statusCode).toBe(201);
  const upload = asked.json<Upload>();
  expect((await put(upload.uploadUrl, data, 'application/pdf')).statusCode).toBe(204);
  return upload;
}

const statusOf = async (id: string) =>
  (await pool.query<{ status: string }>('select status from patient_documents where id = $1', [id]))
    .rows[0]?.status;
const actions = async (entity: string, id: string) =>
  (
    await pool.query<{ action: string }>(
      'select action from audit_log where entity = $1 and entity_id = $2 order by at',
      [entity, id],
    )
  ).rows.map((row) => row.action);
const versionOf = async (id: string) =>
  (await pool.query<{ version: number }>('select version from patients where id = $1', [id]))
    .rows[0]!.version;

const merge = async (
  target: string,
  source: string,
  options: Options = {},
  reason = 'Duplicate registration',
) =>
  post(
    `/patients/${target}/merge`,
    {
      sourcePatientId: source,
      reason,
      expectedVersion: await versionOf(target),
      expectedSourceVersion: await versionOf(source),
    },
    options,
  );

async function patient(tenant: TestTenant, mrn: string, createdBy = 'test') {
  const { rows } = await pool.query<{ id: string }>(
    `insert into patients (tenant_id, mrn, first_name, last_name, dob, gender, phone, created_by)
     values ($1, $2, 'Doc', 'Patient', '1980-05-01', 'female', '+91 9800000000', $3) returning id`,
    [tenant.id, mrn, createdBy],
  );
  return rows[0]!.id;
}

beforeAll(async () => {
  app = await buildTestApp({
    resolveSession: resolveTestSession,
    fileStore: store,
    jobQueue: queue,
  });
  app.patientMerge.register('failing_test', async () => {
    if (failMerge) throw new Error('module could not move its rows');
    return 0;
  });
  pool = app.database.pool;
  const features = { patients: true, documents: true };
  hospital = await createTenant(pool, 'Documents Hospital', { features });
  clinic = await createTenant(pool, 'Documents Clinic', { features });
  for (const tenant of [hospital, clinic]) await grantRoleDefaults(app, tenant);
  const user = (name: string) => createUser(pool, name, { withPassword: false });
  admin = await user('Documents Admin');
  clinicAdmin = await user('Documents Clinic Admin');
  receptionist = await user('Documents Receptionist');
  pharmacist = await user('Documents Pharmacist');
  await addMembership(pool, admin, hospital, 'admin');
  await addMembership(pool, clinicAdmin, clinic, 'admin');
  await addMembership(pool, receptionist, hospital, 'receptionist');
  await addMembership(pool, pharmacist, hospital, 'pharmacist');
  ids.a = await patient(hospital, 'DC-0000001');
  ids.b = await patient(hospital, 'DC-0000002');
  ids.c = await patient(hospital, 'DC-0000003');
  ids.clinicPatient = await patient(clinic, 'DC-0000001');
}, 60_000); // builds a whole app: over the 10 s default on a fresh database (#631)

afterAll(async () => {
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query('set local session_replication_role = replica');
    for (const table of [
      'document_legal_holds',
      'patient_documents',
      'patient_merges',
      'document_retention_rules',
      'outbox',
      'encounters',
      'patients',
    ]) {
      await client.query(`delete from ${table} where tenant_id = any($1)`, [
        [hospital.id, clinic.id],
      ]);
    }
    await client.query('commit');
  } finally {
    client.release();
  }
  await deleteUsers(pool, [admin, clinicAdmin, receptionist, pharmacist]);
  await deleteTenants(pool, [hospital, clinic]);
  await app.close();
});

describe('asking for an upload', () => {
  it('gives a signed link and audits it', async () => {
    const asked = await ask(ids.a);
    expect(asked.statusCode).toBe(201);
    const upload = asked.json<Upload>();
    expect(upload.document).toMatchObject({ status: 'pending' });
    expect(upload.document.retainUntil).toBeUndefined();
    expect(upload.uploadUrl).toMatch(/^\/document-uploads\/[0-9a-f-]+\?expires=\d+&signature=/);
    expect(await actions('patient_document', upload.document.id)).toEqual(['create']);
  });

  it('answers the same for the same idempotency key', async () => {
    const key = randomUUID();
    const body = {
      category: 'consent',
      title: 'Consent',
      fileName: 'c.pdf',
      contentType: 'application/pdf',
      size: 10,
    };
    const first = (await post(`/patients/${ids.a}/documents`, body, {}, key)).json<Upload>();
    const again = await post(`/patients/${ids.a}/documents`, body, {}, key);
    expect(again.statusCode).toBe(201);
    expect(again.json<Upload>().document.id).toBe(first.document.id);
  });

  it('refuses a large file, another type, an encounter of another patient and a merged record', async () => {
    expect(errorOf(await ask(ids.a, { size: 26 * 1024 * 1024 }))).toEqual([422, 'file_too_large']);
    expect(errorOf(await ask(ids.a, { contentType: 'application/x-msdownload' }))).toEqual([
      422,
      'file_type_not_allowed',
    ]);
    expect((await ask(ids.a, { size: 0 })).statusCode).toBe(400);
    expect(errorOf(await ask(ids.a, { encounterId: randomUUID() }))).toEqual([
      422,
      'encounter_mismatch',
    ]);
  });

  it('needs document:upload, and another hospital sees nothing', async () => {
    expect(errorOf(await ask(ids.a, {}, { user: pharmacist }))).toEqual([403, 'permission_denied']);
    expect(errorOf(await ask(ids.a, {}, { tenant: clinic, user: clinicAdmin }))).toEqual([
      404,
      'not_found',
    ]);
    expect((await ask(ids.a, {}, { user: receptionist })).statusCode).toBe(201);
  });
});

describe('receiving the file and the scan', () => {
  it('holds a file until the scan clears it, then serves it by a signed link', async () => {
    const upload = await uploaded(ids.a);
    const id = upload.document.id;
    expect(await statusOf(id)).toBe('scanning');
    expect(errorOf(await get(`/documents/${id}/download-url`))).toEqual([
      409,
      'document_not_ready',
    ]);

    // The scanner is down (#1052): the job fails, the file stays held, and a link signed with
    // the real secret for a file not yet cleared serves nothing.
    const down = vi.spyOn(app.scanner, 'scan').mockRejectedValue(new Error('clamd unreachable'));
    await expect(queue.drain()).rejects.toThrow('clamd unreachable');
    down.mockRestore();
    expect(await statusOf(id)).toBe('scanning');
    const expires = Math.floor(Date.now() / 1000) + 300;
    const signature = signDocumentDownload(app.config.REPORT_URL_SECRET, id, expires);
    const forged = await app.inject({
      url: `/document-files/${id}?expires=${expires}&signature=${signature}`,
    });
    expect(errorOf(forged)).toEqual([404, 'document_file_not_found']);

    // The scanner is back and the retry clears it.
    await scanDocument(app, { documentId: id });
    expect(await statusOf(id)).toBe('clean');
    const link = (await get(`/documents/${id}/download-url`)).json<{ url: string }>();
    const file = await app.inject({ url: link.url });
    expect(file.statusCode).toBe(200);
    expect(file.rawPayload.equals(PDF)).toBe(true);
    expect(file.headers['x-content-type-options']).toBe('nosniff');
    expect(String(file.headers['content-disposition'])).toContain('attachment');
    expect(await actions('patient_document', id)).toContain('export');

    // Another hospital's admin cannot even ask for a link.
    const other = await get(`/documents/${id}/download-url`, { tenant: clinic, user: clinicAdmin });
    expect(errorOf(other)).toEqual([404, 'document_not_found']);
  });

  it('blocks and deletes an infected file, and tells the uploader until dismissed', async () => {
    const upload = await uploaded(ids.a, EICAR);
    await queue.drain();
    const id = upload.document.id;
    expect(await statusOf(id)).toBe('infected');
    const row = await pool.query<{ file_key: string }>(
      'select file_key from patient_documents where id = $1',
      [id],
    );
    expect(await store.get(row.rows[0]?.file_key ?? '')).toBeNull();
    expect(errorOf(await get(`/documents/${id}/download-url`))).toEqual([409, 'document_blocked']);

    // The uploader is told (#673).
    expect(await actions('patient_document', id)).toContain('scan_blocked');
    const event = await pool.query<{ actor_id: string; payload: { status: string } }>(
      "select actor_id, payload from outbox where event = 'document.blocked' and entity_id = $1",
      [id],
    );
    expect(event.rows).toEqual([{ actor_id: admin.id, payload: { status: 'infected' } }]);

    type Blocked = { items: { id: string; status: string }[] };
    const mine = (await get('/documents/blocked')).json<Blocked>();
    expect(mine.items.map((one) => [one.id, one.status])).toContainEqual([id, 'infected']);
    const theirs = (await get('/documents/blocked', { user: receptionist })).json<Blocked>();
    expect(theirs.items.map((one) => one.id)).not.toContain(id);
    const elsewhere = (
      await get('/documents/blocked', { tenant: clinic, user: clinicAdmin })
    ).json<Blocked>();
    expect(elsewhere.items).toEqual([]);

    // Not theirs, or another hospital's: the same 404. Theirs: gone from the list, the row stays.
    const dismiss = (options: Options) => post(`/documents/${id}/dismiss-blocked`, {}, options);
    expect((await dismiss({ user: receptionist })).statusCode).toBe(404);
    expect((await dismiss({ tenant: clinic, user: clinicAdmin })).statusCode).toBe(404);
    expect((await dismiss({})).statusCode).toBe(204);
    const after = (await get('/documents/blocked')).json<Blocked>();
    expect(after.items.map((one) => one.id)).not.toContain(id);
    expect(await statusOf(id)).toBe('infected');
  });

  it('refuses a wrong size, a wrong type, a forged link and a second use', async () => {
    const asked = (await ask(ids.a, { size: PDF.length })).json<Upload>();
    const wrongSize = await put(asked.uploadUrl, Buffer.concat([PDF, PDF]), 'application/pdf');
    expect(errorOf(wrongSize)).toEqual([400, 'size_mismatch']);
    const wrongType = await put(asked.uploadUrl, Buffer.alloc(PDF.length, 1), 'application/pdf');
    expect(errorOf(wrongType)).toEqual([415, 'file_type_mismatch']);
    expect((await put(asked.uploadUrl, PDF, 'image/png')).statusCode).toBe(415);
    const forged = asked.uploadUrl.replace(/signature=.*$/, 'signature=forged');
    expect(errorOf(await put(forged, PDF, 'application/pdf'))).toEqual([
      404,
      'document_file_not_found',
    ]);
    expect((await put(asked.uploadUrl, PDF, 'application/pdf')).statusCode).toBe(204);
    expect(errorOf(await put(asked.uploadUrl, PDF, 'application/pdf'))).toEqual([
      404,
      'document_file_not_found',
    ]);
  });
});

describe('the list and retiring', () => {
  it('lists newest first with a cursor, and hides retired documents by default', async () => {
    const patientId = await patient(hospital, 'DC-0000010');
    const first = await uploaded(patientId);
    const second = await uploaded(patientId, PDF, { category: 'consent' });
    const third = await uploaded(patientId, PDF, { category: 'consent' });
    const page = (await get(`/patients/${patientId}/documents?limit=2`)).json<{
      items: { id: string }[];
      nextCursor: string | null;
    }>();
    expect(page.items.map((item) => item.id)).toEqual([third.document.id, second.document.id]);
    const next = (
      await get(`/patients/${patientId}/documents?limit=2&cursor=${page.nextCursor}`)
    ).json<{ items: { id: string }[]; nextCursor: string | null }>();
    expect(next.items.map((item) => item.id)).toEqual([first.document.id]);
    expect(next.nextCursor).toBeNull();
    const consents = (await get(`/patients/${patientId}/documents?category=consent`)).json<{
      items: unknown[];
    }>();
    expect(consents.items).toHaveLength(2);

    const retired = await post(`/documents/${second.document.id}/retire`, {
      reason: 'Attached to the wrong patient',
      expectedVersion: 1,
    });
    expect(retired.statusCode).toBe(200);
    expect(retired.json()).toMatchObject({
      retiredReason: 'Attached to the wrong patient',
      version: 2,
    });
    const visible = (await get(`/patients/${patientId}/documents`)).json<{ items: unknown[] }>();
    expect(visible.items).toHaveLength(2);
    const all = (await get(`/patients/${patientId}/documents?includeRetired=true`)).json<{
      items: unknown[];
    }>();
    expect(all.items).toHaveLength(3);
    // Retired, it is still on the record and can be downloaded.
    await queue.drain();
    expect((await get(`/documents/${second.document.id}/download-url`)).statusCode).toBe(200);
  });

  it('narrows the list to the documents of one visit', async () => {
    const patientId = await patient(hospital, 'DC-0000011');
    const visit = (
      await pool.query<{ id: string }>(
        `insert into encounters (tenant_id, patient_id, type, opened_by)
         values ($1, $2, 'opd', $3) returning id`,
        [hospital.id, patientId, admin.id],
      )
    ).rows[0]!.id;
    await uploaded(patientId);
    const attached = await uploaded(patientId, PDF, { encounterId: visit });
    const mine = (await get(`/patients/${patientId}/documents?encounterId=${visit}`)).json<{
      items: { id: string; encounterId?: string }[];
    }>();
    expect(mine.items.map((item) => item.id)).toEqual([attached.document.id]);
    expect(mine.items[0]?.encounterId).toBe(visit);
    const all = (await get(`/patients/${patientId}/documents`)).json<{ items: unknown[] }>();
    expect(all.items).toHaveLength(2);
    const none = (await get(`/patients/${patientId}/documents?encounterId=${randomUUID()}`)).json<{
      items: unknown[];
    }>();
    expect(none.items).toHaveLength(0);
  });

  it('retires once, at the version read, and only with document:retire', async () => {
    const upload = await uploaded(ids.a);
    const id = upload.document.id;
    const body = { reason: 'Replaced', expectedVersion: 1 };
    expect(errorOf(await post(`/documents/${id}/retire`, body, { user: receptionist }))).toEqual([
      403,
      'permission_denied',
    ]);
    expect(errorOf(await post(`/documents/${id}/retire`, { ...body, expectedVersion: 5 }))).toEqual(
      [409, 'conflict'],
    );
    expect((await post(`/documents/${id}/retire`, body)).statusCode).toBe(200);
    expect(errorOf(await post(`/documents/${id}/retire`, { ...body, expectedVersion: 2 }))).toEqual(
      [409, 'already_retired'],
    );
    expect(
      errorOf(await post(`/documents/${id}/retire`, body, { tenant: clinic, user: clinicAdmin })),
    ).toEqual([404, 'document_not_found']);
  });

  it('never lets the app delete a document or change its file', async () => {
    const upload = await uploaded(ids.a);
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query('set local role mediflow_app');
      await client.query('select set_config($1, $2, true)', ['app.tenant_id', hospital.id]);
      await expect(
        client.query('delete from patient_documents where id = $1', [upload.document.id]),
      ).rejects.toThrow();
      await client.query('rollback');
      await client.query('begin');
      await client.query('set local role mediflow_app');
      await client.query('select set_config($1, $2, true)', ['app.tenant_id', hospital.id]);
      await expect(
        client.query("update patient_documents set status = 'clean' where id = $1", [
          upload.document.id,
        ]),
      ).rejects.toThrow();
    } finally {
      await client.query('rollback').catch(() => undefined);
      client.release();
    }
  });
});

describe('retention', () => {
  it('sets, lists and clears a rule, with the right permissions', async () => {
    const before = (await get('/document-retention')).json<{
      items: { category: string; years: number | null }[];
    }>();
    expect(before.items.find((rule) => rule.category === 'consent')?.years).toBeNull();
    const set = await app.inject({
      method: 'PUT',
      url: '/document-retention/consent',
      headers: headers(),
      payload: { years: 7 },
    });
    expect(set.json()).toEqual({ category: 'consent', years: 7 });
    const after = (await get('/document-retention')).json<{
      items: { category: string; years: number | null }[];
    }>();
    expect(after.items.find((rule) => rule.category === 'consent')?.years).toBe(7);
    expect(after.items).toHaveLength(8);

    const denied = await app.inject({
      method: 'PUT',
      url: '/document-retention/consent',
      headers: headers({ user: receptionist }),
      payload: { years: 1 },
    });
    expect(denied.statusCode).toBe(403);
    expect(
      (await get('/document-retention', { tenant: clinic, user: clinicAdmin }))
        .json<{ items: { years: number | null }[] }>()
        .items.every((rule) => rule.years === null),
    ).toBe(true);

    const cleared = await app.inject({
      method: 'PUT',
      url: '/document-retention/consent',
      headers: headers(),
      payload: { years: null },
    });
    expect(cleared.json()).toEqual({ category: 'consent', years: null });
  });

  it('counts the documents kept under an earlier rule', async () => {
    const countOf = async (opts?: Parameters<typeof get>[1]) =>
      (await get('/document-retention', opts))
        .json<{ items: { category: string; otherRuleCount: number }[] }>()
        .items.find((rule) => rule.category === 'consent')?.otherRuleCount;
    const put = (years: number | null) =>
      app.inject({
        method: 'PUT',
        url: '/document-retention/consent',
        headers: headers(),
        payload: { years },
      });
    await put(3);
    const base = (await countOf()) ?? 0;
    await uploaded(await patient(hospital, 'DC-0000012'), PDF, { category: 'consent' });
    expect(await countOf()).toBe(base);
    await put(5);
    expect(await countOf()).toBe(base + 1);
    await put(3);
    expect(await countOf()).toBe(base);
    await put(null);
    expect(await countOf()).toBe(1);
    expect(await countOf({ tenant: clinic, user: clinicAdmin })).toBe(0);
  });

  it('dates a document from the rule at the time, and the sweep removes only what is past it', async () => {
    await app.inject({
      method: 'PUT',
      url: '/document-retention/certificate',
      headers: headers(),
      payload: { years: 3 },
    });
    const kept = await uploaded(ids.a, PDF, { category: 'certificate' });
    const forever = await uploaded(ids.a, PDF, { category: 'other' });
    const due = await uploaded(ids.a, PDF, { category: 'certificate' });
    await queue.drain();
    expect(kept.document.retainUntil).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(forever.document.retainUntil).toBeUndefined();

    // The rule changing later does not shorten a document already kept.
    await app.inject({
      method: 'PUT',
      url: '/document-retention/certificate',
      headers: headers(),
      payload: { years: 1 },
    });
    const same = await pool.query<{ retain_until: string }>(
      'select retain_until::text from patient_documents where id = $1',
      [kept.document.id],
    );
    expect(same.rows[0]?.retain_until).toBe(kept.document.retainUntil);

    // Time passes for one of them.
    await pool.query('update patient_documents set retain_until = current_date - 1 where id = $1', [
      due.document.id,
    ]);
    const key = (
      await pool.query<{ file_key: string }>(
        'select file_key from patient_documents where id = $1',
        [due.document.id],
      )
    ).rows[0]!.file_key;
    expect(await store.get(key)).not.toBeNull();

    expect(await sweepDocuments(app)).toEqual([]);
    expect(await statusOf(due.document.id)).toBe('purged');
    expect(await store.get(key)).toBeNull();
    expect(await statusOf(kept.document.id)).toBe('clean');
    expect(await statusOf(forever.document.id)).toBe('clean');
    expect(errorOf(await get(`/documents/${due.document.id}/download-url`))).toEqual([
      409,
      'document_blocked',
    ]);
    // The row stays on the record.
    const listed = (await get(`/patients/${ids.a}/documents?limit=100`)).json<{
      items: { id: string; status: string }[];
    }>();
    expect(listed.items.find((item) => item.id === due.document.id)?.status).toBe('purged');
  });
});

describe('the held flag', () => {
  type Listed = { items: { id: string; held: boolean }[] };
  const heldOf = async (patientId: string, id: string, options: Options = {}) =>
    (await get(`/patients/${patientId}/documents`, options))
      .json<Listed>()
      .items.find((item) => item.id === id)?.held;

  it('shows a hold on one document, or on the whole patient, until it is released', async () => {
    const patientId = await patient(hospital, 'DC-0000940');
    const first = await uploaded(patientId);
    const second = await uploaded(patientId);
    expect(await heldOf(patientId, first.document.id)).toBe(false);

    const one = await post(`/documents/${first.document.id}/legal-hold`, { reason: 'Inquiry' });
    expect(one.statusCode).toBe(201);
    expect(await heldOf(patientId, first.document.id)).toBe(true);
    expect(await heldOf(patientId, second.document.id)).toBe(false);

    const all = await post(`/patients/${patientId}/legal-hold`, { reason: 'Case' });
    expect(await heldOf(patientId, second.document.id)).toBe(true);
    await post(`/legal-holds/${one.json<{ id: string }>().id}/release`, {});
    expect(await heldOf(patientId, first.document.id)).toBe(true);
    await post(`/legal-holds/${all.json<{ id: string }>().id}/release`, {});
    expect(await heldOf(patientId, first.document.id)).toBe(false);
  });

  it('does not show a hold of another hospital', async () => {
    const patientId = await patient(hospital, 'DC-0000941');
    const doc = await uploaded(patientId);
    await post(`/patients/${patientId}/legal-hold`, { reason: 'Case' });
    expect(await heldOf(patientId, doc.document.id)).toBe(true);
    const other = { tenant: clinic, user: clinicAdmin };
    const clinicPatient = await patient(clinic, 'DC-0000942');
    const clinicDoc = await uploaded(clinicPatient, PDF, {}, other);
    expect(await heldOf(clinicPatient, clinicDoc.document.id, other)).toBe(false);
  });
});

describe('merging two records', () => {
  it('carries a patient legal hold to the survivor so the sweep skips the moved documents', async () => {
    const source = await patient(hospital, 'DC-0000930');
    const target = await patient(hospital, 'DC-0000931');
    const doc = await uploaded(source);
    await queue.drain();
    const hold = await post(`/patients/${source}/legal-hold`, { reason: 'Inquiry' });
    expect(hold.statusCode).toBe(201);
    expect((await merge(target, source)).statusCode).toBe(201);

    const active = await pool.query(
      'select 1 from document_legal_holds where patient_id = $1 and document_id is null and released_at is null',
      [target],
    );
    expect(active.rowCount).toBe(1);
    await pool.query('update patient_documents set retain_until = current_date - 1 where id = $1', [
      doc.document.id,
    ]);
    expect(await sweepDocuments(app)).toEqual([]);
    expect(await statusOf(doc.document.id)).toBe('clean');
  });

  it('moves the documents, hides the source and records who did it', async () => {
    const source = await patient(hospital, 'DC-0000020');
    const target = await patient(hospital, 'DC-0000021');
    const doc = await uploaded(source);
    await queue.drain();

    const done = await merge(target, source);
    expect(done.statusCode).toBe(201);
    const result = done.json<{ id: string; moved: Record<string, number>; mergedBy: string }>();
    expect(result).toMatchObject({
      sourcePatientId: source,
      targetPatientId: target,
      moved: { documents: 1 },
      mergedBy: admin.id,
    });

    const mine = (await get(`/patients/${target}/documents`)).json<{
      items: { id: string; patientId: string }[];
    }>();
    expect(mine.items).toEqual([
      expect.objectContaining({ id: doc.document.id, patientId: target }),
    ]);
    expect(
      (await get(`/patients/${source}/documents`)).json<{ items: unknown[] }>().items,
    ).toHaveLength(0);
    const original = await pool.query<{ original_patient_id: string }>(
      'select original_patient_id from patient_documents where id = $1',
      [doc.document.id],
    );
    expect(original.rows[0]?.original_patient_id).toBe(source);

    // The source points at the survivor, cannot be changed, and no longer takes documents.
    const record = (await get(`/patients/${source}`)).json<{
      mergedInto: string;
      version: number;
    }>();
    expect(record.mergedInto).toBe(target);
    const edit = await app.inject({
      method: 'PATCH',
      url: `/patients/${source}`,
      headers: headers(),
      payload: { expectedVersion: record.version, firstName: 'Changed' },
    });
    expect(errorOf(edit)).toEqual([409, 'patient_merged']);
    expect(errorOf(await ask(source))).toEqual([409, 'patient_merged']);
    const found = await app.inject({
      method: 'POST',
      url: '/patients/search',
      headers: headers(),
      payload: { q: 'DC-0000020' },
    });
    expect(found.json<{ items: unknown[] }>().items).toHaveLength(0);
    // Asked for by name (#604), the merged record is found, pointing at its survivor.
    const away = await app.inject({
      method: 'POST',
      url: '/patients/search',
      headers: headers(),
      payload: { q: 'DC-0000020', mergedAway: true },
    });
    expect(away.json<{ items: { id: string; mergedInto?: string }[] }>().items).toEqual([
      expect.objectContaining({ id: source, mergedInto: target }),
    ]);
    const live = await app.inject({
      method: 'POST',
      url: '/patients/search',
      headers: headers(),
      payload: { q: 'DC-0000021', mergedAway: true },
    });
    expect(live.json<{ items: unknown[] }>().items).toHaveLength(0);

    const history = (await get(`/patients/${target}/merges`)).json<{ items: { id: string }[] }>();
    expect(history.items.map((item) => item.id)).toEqual([result.id]);
    expect(await actions('patient_merge', result.id)).toEqual(['create', 'read']);
    expect(await actions('patient', source)).toContain('update');
    const events = await pool.query(
      "select 1 from outbox where tenant_id = $1 and event = 'patient.merged' and entity_id = $2",
      [hospital.id, target],
    );
    expect(events.rowCount).toBe(1);
  });

  it('previews what a merge would move without changing anything', async () => {
    const source = await patient(hospital, 'DC-0000070');
    const target = await patient(hospital, 'DC-0000071');
    await uploaded(source);
    await uploaded(source);
    await queue.drain();
    const url = `/patients/${target}/merge-preview?source=${source}`;
    const seen = await get(url);
    expect(seen.statusCode).toBe(200);
    expect(seen.json()).toMatchObject({
      sourcePatientId: source,
      targetPatientId: target,
      sourceVersion: await versionOf(source),
      targetVersion: await versionOf(target),
      moves: { documents: 2 },
    });
    // Nothing moved, nothing merged.
    const row = await pool.query(
      'select 1 from patients where id = $1 and merged_into_id is null',
      [source],
    );
    expect(row.rowCount).toBe(1);
    expect(errorOf(await get(`/patients/${target}/merge-preview?source=${target}`))).toEqual([
      422,
      'same_patient',
    ]);
    expect(errorOf(await get(url, { user: receptionist }))).toEqual([403, 'permission_denied']);
    expect(
      errorOf(await get(`/patients/${target}/merge-preview?source=${ids.clinicPatient}`)),
    ).toEqual([404, 'not_found']);
    expect(errorOf(await get(url, { tenant: clinic, user: clinicAdmin }))).toEqual([
      404,
      'not_found',
    ]);
    expect((await merge(target, source)).statusCode).toBe(201);
    expect(errorOf(await get(url))).toEqual([409, 'patient_merged']);
  });

  it('does all of it or none: a module that fails undoes the whole merge', async () => {
    const source = await patient(hospital, 'DC-0000030');
    const target = await patient(hospital, 'DC-0000031');
    const doc = await uploaded(source);
    failMerge = true;
    try {
      expect((await merge(target, source)).statusCode).toBe(500);
    } finally {
      failMerge = false;
    }
    const row = await pool.query<{ merged_into_id: string | null }>(
      'select merged_into_id from patients where id = $1',
      [source],
    );
    expect(row.rows[0]?.merged_into_id).toBeNull();
    const document = await pool.query<{ patient_id: string }>(
      'select patient_id from patient_documents where id = $1',
      [doc.document.id],
    );
    expect(document.rows[0]?.patient_id).toBe(source);
    const merges = await pool.query('select 1 from patient_merges where source_patient_id = $1', [
      source,
    ]);
    expect(merges.rowCount).toBe(0);
    // And it can be done once the module is well again.
    expect((await merge(target, source)).statusCode).toBe(201);
  });

  it('refuses itself, a merged record, a stale version, another hospital and a role without the permission', async () => {
    const a = await patient(hospital, 'DC-0000040');
    const b = await patient(hospital, 'DC-0000041');
    const c = await patient(hospital, 'DC-0000042');
    expect(errorOf(await merge(a, a))).toEqual([422, 'same_patient']);
    expect(
      errorOf(
        await post(`/patients/${a}/merge`, {
          sourcePatientId: b,
          reason: 'Duplicate',
          expectedVersion: 99,
          expectedSourceVersion: await versionOf(b),
        }),
      ),
    ).toEqual([409, 'conflict']);
    expect(errorOf(await merge(a, b, { user: receptionist }))).toEqual([403, 'permission_denied']);
    expect(errorOf(await merge(a, ids.clinicPatient))).toEqual([404, 'not_found']);
    expect(errorOf(await merge(a, b, { tenant: clinic, user: clinicAdmin }))).toEqual([
      404,
      'not_found',
    ]);

    expect((await merge(a, b)).statusCode).toBe(201);
    // b is gone into a: it can be neither a source nor a survivor again.
    expect(errorOf(await merge(c, b))).toEqual([409, 'patient_merged']);
    expect(errorOf(await merge(b, c))).toEqual([409, 'patient_merged']);
  });

  it('answers a repeated request with the same merge', async () => {
    const source = await patient(hospital, 'DC-0000050');
    const target = await patient(hospital, 'DC-0000051');
    const key = randomUUID();
    const body = {
      sourcePatientId: source,
      reason: 'Same person',
      expectedVersion: await versionOf(target),
      expectedSourceVersion: await versionOf(source),
    };
    const first = (await post(`/patients/${target}/merge`, body, {}, key)).json<{ id: string }>();
    const again = await post(`/patients/${target}/merge`, body, {}, key);
    expect(again.statusCode).toBe(201);
    expect(again.json<{ id: string }>().id).toBe(first.id);
  });

  it('is guarded by the database: a document moves only with its merge', async () => {
    const upload = await uploaded(ids.a);
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query('set local role mediflow_app');
      await client.query('select set_config($1, $2, true)', ['app.tenant_id', hospital.id]);
      await expect(
        client.query('update patient_documents set patient_id = $2 where id = $1', [
          upload.document.id,
          ids.c,
        ]),
      ).rejects.toThrow(/moves only when/);
    } finally {
      await client.query('rollback').catch(() => undefined);
      client.release();
    }
  });
});

describe('files stuck in scanning (#1063)', () => {
  it('sends the scan again for an old file in either hospital and once an hour', async () => {
    const stuck = (await ask(ids.a, { size: PDF.length })).json<Upload>();
    // Files are only asked for (the upload address is rate limited), then marked received.
    const stuckClinic = (
      await ask(ids.clinicPatient, { size: PDF.length }, { tenant: clinic, user: clinicAdmin })
    ).json<Upload>();
    await queue.drain();
    await pool.query(
      `update patient_documents set status = 'scanning', uploaded_at = now() - interval '4 hours',
         file_key = 'documents/' || tenant_id || '/' || id, sha256 = repeat('a', 64) where id = any($1)`,
      [[stuck.document.id, stuckClinic.document.id]],
    );
    const { resendStuckScans } = await import('./files.js');
    const before = queue.sent.length;
    expect(await resendStuckScans(app)).toBe(2);
    const resent = queue.sent.slice(before).map((job) => job.data);
    expect(resent).toEqual(
      expect.arrayContaining([
        { documentId: stuck.document.id },
        { documentId: stuckClinic.document.id },
      ]),
    );
    // The same hour sends nothing new; the scan then releases both files.
    await resendStuckScans(app);
    expect(queue.sent.length).toBe(before + 2);
    await queue.drain();
    expect(await statusOf(stuck.document.id)).toBe('failed');
    // Their files never existed, so the scans end as lost; the point is that it was sent again.
    expect(await statusOf(stuckClinic.document.id)).toBe('failed');
    expect(await resendStuckScans(app)).toBe(0);
  });
});

describe('uploads asked for and never sent (#560)', () => {
  it('closes an old pending request, leaves a recent one and a received file alone', async () => {
    const old = (await ask(ids.a)).json<Upload>();
    const recent = (await ask(ids.a)).json<Upload>();
    const received = await uploaded(ids.a);
    await pool.query(
      "update patient_documents set created_at = now() - interval '2 hours' where id = $1",
      [old.document.id],
    );
    const { closeUnsentDocuments } = await import('./files.js');
    expect(await closeUnsentDocuments(app)).toBe(1);
    expect(await statusOf(old.document.id)).toBe('failed');
    expect(await statusOf(recent.document.id)).toBe('pending');
    expect(await statusOf(received.document.id)).toBe('scanning');
    expect(await closeUnsentDocuments(app)).toBe(0);

    // The uploader is told, as for a blocked scan (#925), in their own hospital only.
    expect(await actions('patient_document', old.document.id)).toContain('scan_blocked');
    const event = await pool.query(
      "select actor_id, payload from outbox where event = 'document.blocked' and entity_id = $1",
      [old.document.id],
    );
    expect(event.rows).toEqual([{ actor_id: admin.id, payload: { status: 'failed' } }]);
    const elsewhere = (
      await get('/documents/blocked', { tenant: clinic, user: clinicAdmin })
    ).json<{ items: { id: string }[] }>();
    expect(elsewhere.items.map((one) => one.id)).not.toContain(old.document.id);

    // The document cannot be downloaded.
    expect(errorOf(await get(`/documents/${old.document.id}/download-url`))).toEqual([
      409,
      'document_blocked',
    ]);
  });
});

describe('a scanned OPD sheet (#1200)', () => {
  interface Listed {
    items: { id: string }[];
  }
  let patientId = '';
  let visit = '';
  let sheet = '';
  const listed = async (options: Options = {}) =>
    (await get(`/patients/${patientId}/documents?category=opd_sheet`, options))
      .json<Listed>()
      .items.map((one) => one.id);

  beforeAll(async () => {
    patientId = await patient(hospital, 'DC-0000090');
    visit = (
      await pool.query<{ id: string }>(
        `insert into encounters (tenant_id, patient_id, type, opened_by)
         values ($1, $2, 'opd', $3) returning id`,
        [hospital.id, patientId, admin.id],
      )
    ).rows[0]!.id;
    // The receptionist attaches it, without being able to read it afterwards. Marked as scanned
    // here: the signed upload has its own tests, and its rate limit is spent by this point.
    const asked = await ask(
      patientId,
      { category: 'opd_sheet', encounterId: visit },
      { user: receptionist },
    );
    expect(asked.statusCode).toBe(201);
    sheet = asked.json<Upload>().document.id;
    await pool.query(
      `update patient_documents set status = 'clean', file_key = $2, uploaded_at = now()
       where id = $1`,
      [sheet, `documents/${hospital.id}/${sheet}`],
    );
  });

  it('always belongs to a visit', async () => {
    expect(errorOf(await ask(patientId, { category: 'opd_sheet' }))).toEqual([
      422,
      'encounter_required',
    ]);
  });

  it('is read with diagnosis:read only, and is otherwise not there', async () => {
    expect(await listed()).toEqual([sheet]);
    expect((await get(`/documents/${sheet}/download-url`)).statusCode).toBe(200);

    expect(await listed({ user: receptionist })).toEqual([]);
    const all = await get(`/patients/${patientId}/documents?encounterId=${visit}`, {
      user: receptionist,
    });
    expect(all.json<Listed>().items).toEqual([]);
    expect(errorOf(await get(`/documents/${sheet}/download-url`, { user: receptionist }))).toEqual([
      404,
      'document_not_found',
    ]);
  });

  it('follows the scope of diagnosis:read', async () => {
    const restrict = (scope: string) =>
      pool.query(
        `update role_permissions set scope = $2
         where tenant_id = $1 and permission = 'diagnosis:read' and role_id = 'admin'`,
        [hospital.id, scope],
      );
    // The visit has no attending doctor, so it is nobody's own.
    await restrict('own');
    try {
      expect(await listed()).toEqual([]);
      expect(errorOf(await get(`/documents/${sheet}/download-url`))).toEqual([
        404,
        'document_not_found',
      ]);
    } finally {
      await restrict('all');
    }
  });

  it('cannot be retired or held by someone who may not read it', async () => {
    const restrict = (scope: string) =>
      pool.query(
        `update role_permissions set scope = $2
         where tenant_id = $1 and permission = 'diagnosis:read' and role_id = 'admin'`,
        [hospital.id, scope],
      );
    await restrict('department');
    try {
      const body = { reason: 'Wrong visit', expectedVersion: 1 };
      expect(errorOf(await post(`/documents/${sheet}/retire`, body))).toEqual([
        404,
        'document_not_found',
      ]);
      expect(errorOf(await post(`/documents/${sheet}/legal-hold`, { reason: 'Case' }))).toEqual([
        404,
        'document_not_found',
      ]);
    } finally {
      await restrict('all');
    }
  });

  it('is not there for another hospital', async () => {
    expect(
      errorOf(await get(`/documents/${sheet}/download-url`, { tenant: clinic, user: clinicAdmin })),
    ).toEqual([404, 'document_not_found']);
  });

  it('can be given a retention rule', async () => {
    expect((await send('PUT', '/document-retention/opd_sheet', { years: 3 })).statusCode).toBe(200);
  });
});

describe('the documents of a visit on a merged record (#1307)', () => {
  interface Listed {
    items: { id: string; patientId: string }[];
    nextCursor: string | null;
  }
  let source = '';
  let target = '';
  let visit = '';
  let report = '';
  let sheet = '';
  const ofVisit = (patientId: string, options: Options = {}, query = '') =>
    get(`/patients/${patientId}/documents?encounterId=${visit}${query}`, options);
  const idsOf = async (patientId: string, options: Options = {}) =>
    (await ofVisit(patientId, options)).json<Listed>().items.map((one) => one.id);

  beforeAll(async () => {
    source = await patient(hospital, 'DC-0000095', receptionist.id);
    target = await patient(hospital, 'DC-0000096');
    visit = (
      await pool.query<{ id: string }>(
        `insert into encounters (tenant_id, patient_id, type, opened_by)
         values ($1, $2, 'opd', $3) returning id`,
        [hospital.id, source, admin.id],
      )
    ).rows[0]!.id;
    // The upload's rate limit is spent by this point: the files are only asked for.
    const asked = async (body: object) =>
      (await ask(source, { encounterId: visit, ...body })).json<Upload>().document.id;
    report = await asked({});
    sheet = await asked({ category: 'opd_sheet' });
    // On the record, but of no visit: never listed for one.
    await ask(source);
    expect((await merge(target, source)).statusCode).toBe(201);
  });

  it('lists them for the visit, a page at a time, under either record', async () => {
    const first = (await ofVisit(source, {}, '&limit=1')).json<Listed>();
    expect(first.items).toEqual([expect.objectContaining({ id: sheet, patientId: target })]);
    const next = await ofVisit(source, {}, `&limit=1&cursor=${first.nextCursor}`);
    expect(next.json<Listed>()).toMatchObject({ items: [{ id: report }], nextCursor: null });
    expect(await idsOf(target)).toEqual([sheet, report]);
    expect(await actions('patient_document', report)).toContain('read');
    // Without a visit named, the merged record still lists nothing: its files moved.
    expect((await get(`/patients/${source}/documents`)).json<Listed>().items).toEqual([]);
  });

  it('keeps the sheet rule and the permission', async () => {
    expect(await idsOf(source, { user: receptionist })).toEqual([report]);
    expect(errorOf(await ofVisit(source, { user: pharmacist }))).toEqual([
      403,
      'permission_denied',
    ]);
  });

  it('does not reach past the caller’s patient scope', async () => {
    const restrict = (scope: string) =>
      pool.query(
        `update role_permissions set scope = $2
         where tenant_id = $1 and permission = 'document:read' and role_id = 'receptionist'`,
        [hospital.id, scope],
      );
    // The merged record is their own, the survivor holding the files is not.
    await restrict('own');
    try {
      expect(errorOf(await ofVisit(source, { user: receptionist }))).toEqual([404, 'not_found']);
    } finally {
      await restrict('all');
    }
  });

  it('shows another hospital nothing', async () => {
    const theirs = { tenant: clinic, user: clinicAdmin };
    expect(errorOf(await ofVisit(source, theirs))).toEqual([404, 'not_found']);
    expect(await idsOf(ids.clinicPatient, theirs)).toEqual([]);
  });

  it('lists them on their own record again after an unmerge', async () => {
    const undone = await post(`/patients/${source}/unmerge`, { reason: 'Two people' });
    expect(undone.statusCode).toBe(200);
    expect((await ofVisit(source)).json<Listed>().items).toEqual([
      expect.objectContaining({ id: sheet, patientId: source }),
      expect.objectContaining({ id: report, patientId: source }),
    ]);
    expect(await idsOf(target)).toEqual([]);
  });
});
