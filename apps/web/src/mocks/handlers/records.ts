import type { components } from '@mediflow/contract';
import { http, HttpResponse } from 'msw';
import { currentSession, onMockReset, TENANT_IDS } from '../db';
import { authorize, error } from '../respond';
import { mockCode } from './codes';
import { mockDoctor } from './doctors';
import { mockPatient } from './patients';

type Schemas = components['schemas'];
type Incomplete = Schemas['IncompleteRecord'];
type Coding = Schemas['CodingItem'];
type Request = Schemas['RecordRequest'];
type Correction = Schemas['CorrectionRequest'];
type Amendment = Schemas['CorrectionAmendment'];

const FEATURE_FLAG = 'records';

interface StoredIncomplete extends Incomplete {
  tenantId: string;
}
interface StoredCoding extends Coding {
  tenantId: string;
}
type OpdSheet = Schemas['OpdSheetToType'];
interface StoredSheet extends OpdSheet {
  tenantId: string;
}
interface StoredRequest extends Request {
  tenantId: string;
}
interface StoredCorrection extends Correction {
  tenantId: string;
}
interface StoredAmendment extends Amendment {
  tenantId: string;
}
interface State {
  corrections: StoredCorrection[];
  amendments: StoredAmendment[];
  incomplete: StoredIncomplete[];
  coding: StoredCoding[];
  sheets: StoredSheet[];
  /** Visits already typed in, by hospital and encounter id. */
  typed: Set<string>;
  requests: StoredRequest[];
  created: number;
  /** What each Idempotency-Key was answered with, by hospital and key. */
  replies: Map<string, string>;
}

const iso = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString();
const day = (daysAhead: number) =>
  new Date(Date.now() + daysAhead * 86_400_000).toISOString().slice(0, 10);

function named(tenantId: string, patientId: string) {
  const found = mockPatient(tenantId, patientId);
  return { patientId, patientName: found?.name ?? '', patientMrn: found?.mrn ?? '' };
}

/**
 * At the hospital: three incomplete records (the oldest has two gaps), two diagnoses waiting for
 * a code and one coded, one open request past its day, one open and one fulfilled. At the
 * clinic, one of each, so a list can be told apart by hospital.
 */
function seed(): State {
  const H = TENANT_IDS.hospital;
  const C = TENANT_IDS.clinic;
  const mk = (tenantId: string, patientId: string) => ({ tenantId, ...named(tenantId, patientId) });
  return {
    incomplete: [
      {
        ...mk(H, 'pth_00002'),
        encounterId: 'enc_h_2',
        kind: 'opd',
        closedAt: iso(9),
        doctorName: 'Sample Doctor',
        gaps: ['unsigned_note', 'no_diagnosis'],
      },
      {
        ...mk(H, 'pth_00003'),
        encounterId: 'enc_h_7',
        kind: 'ipd',
        closedAt: iso(5),
        doctorName: 'Sample Doctor',
        gaps: ['no_discharge_summary'],
      },
      {
        ...mk(H, 'pth_00004'),
        encounterId: 'enc_h_8',
        kind: 'daycare',
        closedAt: iso(2),
        doctorName: 'Sample Doctor',
        gaps: ['missing_consent'],
      },
      {
        ...mk(C, 'ptc_00001'),
        encounterId: 'enc_c_9',
        kind: 'opd',
        closedAt: iso(3),
        doctorName: 'Clinic Doctor',
        gaps: ['no_diagnosis'],
      },
    ],
    coding: [
      {
        ...mk(H, 'pth_00001'),
        diagnosisId: 'dgn_h_1',
        encounterId: 'enc_h_1',
        text: 'Viral fever with body ache',
        recordedAt: iso(6),
        doctorName: 'Sample Doctor',
        entrySource: 'direct',
        version: 1,
      },
      {
        ...mk(H, 'pth_00002'),
        diagnosisId: 'dgn_h_2',
        encounterId: 'enc_h_2',
        text: 'Type 2 diabetes, newly found',
        recordedAt: iso(4),
        doctorName: 'Sample Doctor',
        entrySource: 'direct',
        version: 1,
      },
      {
        ...mk(H, 'pth_00003'),
        diagnosisId: 'dgn_h_3',
        encounterId: 'enc_h_7',
        text: 'Hypertension',
        code: { ...(mockCode('icd10_i10') as NonNullable<Coding['code']>), favourite: true },
        recordedAt: iso(8),
        doctorName: 'Sample Doctor',
        entrySource: 'direct',
        version: 2,
      },
      {
        ...mk(C, 'ptc_00001'),
        diagnosisId: 'dgn_c_1',
        encounterId: 'enc_c_9',
        text: 'Seasonal allergy',
        recordedAt: iso(3),
        doctorName: 'Clinic Doctor',
        entrySource: 'direct',
        version: 1,
      },
    ],
    typed: new Set(),
    sheets: [
      {
        ...mk(H, 'pth_00004'),
        encounterId: 'enc_h_11',
        closedAt: iso(1),
        doctorName: 'Sample Doctor',
        sheets: [{ documentId: 'doc_h_1', title: 'OPD sheet' }],
      },
      {
        ...mk(C, 'ptc_00001'),
        encounterId: 'enc_c_11',
        closedAt: iso(1),
        doctorName: 'Clinic Doctor',
        sheets: [{ documentId: 'doc_c_11', title: 'OPD sheet' }],
      },
    ],
    requests: [
      {
        ...mk(H, 'pth_00001'),
        id: 'rrq_h_1',
        requesterKind: 'insurer',
        requesterName: 'Sample Insurance Co',
        purpose: 'Claim for the October stay',
        requestedOn: day(-10),
        dueOn: day(-3),
        state: 'open',
        createdByName: 'Sample Admin',
        version: 1,
      },
      {
        ...mk(H, 'pth_00002'),
        id: 'rrq_h_2',
        requesterKind: 'patient',
        requesterName: 'Rohan Verma',
        purpose: 'A copy for a second opinion',
        requestedOn: day(-1),
        dueOn: day(6),
        state: 'open',
        createdByName: 'Sample Admin',
        version: 1,
      },
      {
        ...mk(H, 'pth_00003'),
        id: 'rrq_h_3',
        requesterKind: 'court',
        requesterName: 'District Court',
        purpose: 'Order dated 1 October',
        requestedOn: day(-20),
        state: 'fulfilled',
        createdByName: 'Sample Admin',
        closedAt: iso(15),
        closedByName: 'Sample Admin',
        note: 'Certified copy handed over',
        version: 2,
      },
      {
        ...mk(C, 'ptc_00001'),
        id: 'rrq_c_1',
        requesterKind: 'patient',
        requesterName: 'Clinic Patient',
        purpose: 'Personal copy',
        requestedOn: day(-2),
        state: 'open',
        createdByName: 'Clinic Admin',
        version: 1,
      },
    ],
    amendments: [
      {
        tenantId: H,
        id: 'amd_h_1',
        requestId: 'cor_h_2',
        patientId: 'pth_00001',
        targetKind: 'document',
        targetId: '00000000-0000-4000-8000-000000000001',
        outcome: 'applied',
        proposed: 'Retitle the scan as a discharge card',
        reason: 'Uploaded under the wrong title',
        requestedBy: 'usr_other',
        requestedByName: 'Sample Receptionist',
        approvedBy: 'usr_admin',
        approvedByName: 'Sample Admin',
        appliedAt: iso(5),
      },
      {
        tenantId: H,
        id: 'amd_h_2',
        requestId: 'cor_h_3',
        patientId: 'pth_00001',
        targetKind: 'encounter',
        targetId: 'enc_h_1',
        outcome: 'applied',
        proposed: 'The visit was on the 3rd, not the 4th',
        reason: 'Checked against the token slip',
        requestedBy: 'usr_other',
        approvedBy: 'usr_admin',
        approvedByName: 'Sample Admin',
        appliedAt: iso(3),
      },
      {
        tenantId: C,
        id: 'amd_c_1',
        requestId: 'cor_c_9',
        patientId: 'ptc_00001',
        targetKind: 'patient',
        outcome: 'applied',
        proposed: 'Clinic-only amendment',
        reason: 'Only the clinic sees this',
        requestedBy: 'usr_other',
        approvedBy: 'usr_admin',
        appliedAt: iso(2),
      },
    ],
    corrections: [
      {
        tenantId: H,
        id: 'cor_h_1',
        patientId: 'pth_00001',
        targetKind: 'patient',
        proposed: 'Date of birth is 1984-03-12, not 1984-12-03',
        reason: 'Checked against the birth certificate',
        status: 'pending',
        requestedBy: 'usr_other',
        requestedAt: iso(1),
        version: 1,
      },
      {
        tenantId: H,
        id: 'cor_h_2',
        patientId: 'pth_00001',
        targetKind: 'document',
        targetId: '00000000-0000-4000-8000-000000000001',
        proposed: 'Retitle the scan as a discharge card',
        reason: 'Uploaded under the wrong title',
        status: 'approved',
        requestedBy: 'usr_other',
        requestedAt: iso(6),
        decidedBy: 'usr_admin',
        decidedAt: iso(5),
        decisionReason: 'Seen the original',
        appliedAt: iso(5),
        applyOutcome: 'applied',
        version: 2,
      },
      {
        tenantId: C,
        id: 'cor_c_1',
        patientId: 'ptc_00001',
        targetKind: 'patient',
        proposed: 'Spelling of the surname',
        reason: 'Patient showed an identity card',
        status: 'pending',
        requestedBy: 'usr_other',
        requestedAt: iso(2),
        version: 1,
      },
    ],
    created: 0,
    replies: new Map(),
  };
}

let state = seed();
onMockReset(() => {
  state = seed();
});

const strip = <T extends { tenantId: string }>({ tenantId: _t, ...rest }: T): Omit<T, 'tenantId'> =>
  rest;

function page<T extends { id: string }>(rows: T[], query: URLSearchParams) {
  const limit = Math.min(Math.max(Number(query.get('limit')) || 25, 1), 100);
  const cursor = query.get('cursor');
  const start = cursor ? rows.findIndex((one) => one.id === cursor) : 0;
  if (start < 0) return undefined;
  return {
    items: rows.slice(start, start + limit),
    nextCursor: rows[start + limit]?.id ?? null,
    total: rows.length,
  };
}

/** Typing from a sheet needs four permissions and three modules, as on the API. */
function mayType(request: globalThis.Request) {
  const asked = [
    { permission: 'medicalRecord:transcribe', featureFlag: FEATURE_FLAG },
    { permission: 'medicalRecord:read', featureFlag: FEATURE_FLAG },
    { permission: 'diagnosis:read', featureFlag: 'clinical' },
    { permission: 'document:read', featureFlag: 'documents' },
  ] as const;
  let access = authorize(request, asked[0]);
  for (const one of asked.slice(1)) {
    if ('denied' in access) break;
    access = authorize(request, one);
  }
  return access;
}

export const recordsHandlers = [
  http.get('*/api/records/incomplete', ({ request }) => {
    const access = authorize(request, {
      permission: 'medicalRecord:read',
      featureFlag: FEATURE_FLAG,
    });
    if ('denied' in access) return access.denied;
    const query = new URL(request.url).searchParams;
    const gap = query.get('gap');
    const kind = query.get('kind');
    // Tenant isolation: only rows of the session's tenant are ever considered.
    const rows = state.incomplete
      .filter(
        (one) =>
          one.tenantId === access.tenantId &&
          (!gap || one.gaps.includes(gap as Incomplete['gaps'][number])) &&
          (!kind || one.kind === kind),
      )
      .map((one) => ({ ...one, id: one.encounterId }))
      .sort((a, b) => a.closedAt.localeCompare(b.closedAt));
    const found = page(rows, query);
    if (!found) return error(400, 'invalid_cursor', 'Unknown cursor');
    return HttpResponse.json({
      ...found,
      items: found.items.map(({ id: _id, ...one }) => strip(one)),
    });
  }),

  http.get('*/api/records/coding-queue', ({ request }) => {
    const access = authorize(request, {
      permission: 'medicalRecord:read',
      featureFlag: FEATURE_FLAG,
    });
    if ('denied' in access) return access.denied;
    const query = new URL(request.url).searchParams;
    const coded = query.get('state') === 'coded';
    const rows = state.coding
      .filter((one) => one.tenantId === access.tenantId && (one.code !== undefined) === coded)
      .map((one) => ({ ...one, id: one.diagnosisId }))
      .sort((a, b) => a.recordedAt.localeCompare(b.recordedAt));
    const found = page(rows, query);
    if (!found) return error(400, 'invalid_cursor', 'Unknown cursor');
    return HttpResponse.json({
      ...found,
      items: found.items.map(({ id: _id, ...one }) => strip(one)),
    });
  }),

  http.post('*/api/records/coding-queue/:diagnosisId/code', async ({ request, params }) => {
    const access = authorize(request, {
      permission: 'medicalRecord:code',
      featureFlag: FEATURE_FLAG,
    });
    if ('denied' in access) return access.denied;
    if (!request.headers.get('Idempotency-Key')) {
      return error(400, 'validation_failed', 'Idempotency-Key is required');
    }
    const body = (await request.json().catch(() => null)) as {
      codeId?: unknown;
      version?: unknown;
    } | null;
    if (!body || typeof body.codeId !== 'string' || typeof body.version !== 'number') {
      return error(400, 'validation_failed', 'The request is not valid');
    }
    const found = state.coding.find(
      (one) => one.diagnosisId === params.diagnosisId && one.tenantId === access.tenantId,
    );
    if (!found) return error(404, 'diagnosis_not_found', 'No such diagnosis');
    const code = mockCode(body.codeId);
    if (!code || code.system !== 'icd10') {
      return error(422, 'code_invalid', 'Not an ICD-10 code');
    }
    if (found.version !== body.version) {
      return error(409, 'version_conflict', 'The diagnosis changed');
    }
    found.code = { ...code, favourite: false };
    found.version += 1;
    return HttpResponse.json(strip(found));
  }),

  http.get('*/api/records/opd-sheets', ({ request }) => {
    const access = mayType(request);
    if ('denied' in access) return access.denied;
    const rows = state.sheets
      .filter((one) => one.tenantId === access.tenantId)
      .map((one) => ({ ...one, id: one.encounterId }));
    const found = page(rows, new URL(request.url).searchParams);
    if (!found) return error(400, 'invalid_cursor', 'Unknown cursor');
    return HttpResponse.json({
      ...found,
      items: found.items.map(({ id: _id, ...one }) => strip(one)),
    });
  }),

  http.post('*/api/records/opd-sheets/:encounterId/diagnoses', async ({ request, params }) => {
    const access = mayType(request);
    if ('denied' in access) return access.denied;
    if (!request.headers.get('Idempotency-Key')) {
      return error(400, 'validation_failed', 'Idempotency-Key is required');
    }
    const body = (await request.json().catch(() => null)) as Schemas['DiagnosisTranscribe'] | null;
    if (!body?.diagnoses?.length || body.diagnoses.some((one) => !one.text.trim())) {
      return error(400, 'validation_failed', 'The request is not valid');
    }
    const visit = state.sheets.find(
      (one) => one.encounterId === params.encounterId && one.tenantId === access.tenantId,
    );
    if (!visit) {
      return state.typed.has(`${access.tenantId}:${String(params.encounterId)}`)
        ? error(409, 'already_recorded', 'The visit already has a diagnosis')
        : error(404, 'not_found', 'No such visit to type in');
    }
    if (!visit.sheets.some((one) => one.documentId === body.documentId)) {
      return error(422, 'sheet_not_readable', 'That sheet of this visit cannot be read');
    }
    state.sheets = state.sheets.filter((one) => one !== visit);
    state.typed.add(`${visit.tenantId}:${visit.encounterId}`);
    const added = body.diagnoses.map((one) => ({
      tenantId: visit.tenantId,
      diagnosisId: `dgn_typed_${++state.created}`,
      encounterId: visit.encounterId,
      patientName: visit.patientName,
      patientMrn: visit.patientMrn,
      text: one.text.trim(),
      recordedAt: new Date().toISOString(),
      doctorName: visit.doctorName,
      entrySource: 'paper_transcription' as const,
      version: 1,
    }));
    state.coding.push(...added);
    return HttpResponse.json(
      { encounterId: visit.encounterId, diagnosisIds: added.map((one) => one.diagnosisId) },
      { status: 201 },
    );
  }),

  http.post('*/api/records/incomplete/:encounterId/assign', async ({ request, params }) => {
    const access = authorize(request, {
      permission: 'medicalRecord:assign',
      featureFlag: FEATURE_FLAG,
    });
    if ('denied' in access) return access.denied;
    if (!request.headers.get('Idempotency-Key')) {
      return error(400, 'validation_failed', 'Idempotency-Key is required');
    }
    const body = (await request.json().catch(() => null)) as { doctorId?: unknown } | null;
    if (!body || (body.doctorId !== null && typeof body.doctorId !== 'string')) {
      return error(400, 'validation_failed', 'The request is not valid');
    }
    const found = state.incomplete.find(
      (one) => one.encounterId === params.encounterId && one.tenantId === access.tenantId,
    );
    if (!found) return error(404, 'record_not_found', 'No such incomplete record');
    if (body.doctorId === null) {
      delete found.assignedDoctorId;
      delete found.assignedDoctorName;
    } else {
      const doctor = mockDoctor(access.tenantId, body.doctorId);
      if (!doctor) return error(422, 'doctor_invalid', 'Not a doctor of this hospital');
      found.assignedDoctorId = doctor.id;
      found.assignedDoctorName = doctor.name;
    }
    return HttpResponse.json(strip(found));
  }),

  http.get('*/api/record-requests', ({ request }) => {
    const access = authorize(request, {
      permission: 'recordRequest:read',
      featureFlag: FEATURE_FLAG,
    });
    if ('denied' in access) return access.denied;
    const query = new URL(request.url).searchParams;
    const wanted = query.get('state');
    const patient = query.get('patientId');
    const rows = state.requests
      .filter(
        (one) =>
          one.tenantId === access.tenantId &&
          (!wanted || one.state === wanted) &&
          (!patient || one.patientId === patient),
      )
      .sort(
        (a, b) => (a.dueOn ?? '9999').localeCompare(b.dueOn ?? '9999') || a.id.localeCompare(b.id),
      );
    const found = page(rows, query);
    if (!found) return error(400, 'invalid_cursor', 'Unknown cursor');
    return HttpResponse.json({ ...found, items: found.items.map(strip) });
  }),

  http.post('*/api/record-requests', async ({ request }) => {
    const access = authorize(request, {
      permission: 'recordRequest:manage',
      featureFlag: FEATURE_FLAG,
    });
    if ('denied' in access) return access.denied;
    const key = request.headers.get('Idempotency-Key');
    if (!key) return error(400, 'validation_failed', 'Idempotency-Key is required');
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const text = (value: unknown) => typeof value === 'string' && value.trim() !== '';
    if (
      !body ||
      !text(body.patientId) ||
      !text(body.requesterName) ||
      !text(body.purpose) ||
      !['patient', 'representative', 'insurer', 'court', 'hospital', 'other'].includes(
        String(body.requesterKind),
      )
    ) {
      return error(400, 'validation_failed', 'The request is not valid');
    }
    const patient = mockPatient(access.tenantId, String(body.patientId));
    if (!patient) return error(404, 'patient_not_found', 'No such patient');
    const replyKey = `${access.tenantId}:${key}`;
    let id = state.replies.get(replyKey);
    if (!id) {
      state.created += 1;
      id = `rrq_mock_${state.created}`;
      state.replies.set(replyKey, id);
      state.requests.push({
        id,
        tenantId: access.tenantId,
        patientId: patient.id,
        patientName: patient.name,
        patientMrn: patient.mrn,
        requesterKind: body.requesterKind as Request['requesterKind'],
        requesterName: String(body.requesterName).trim(),
        purpose: String(body.purpose).trim(),
        requestedOn: day(0),
        ...(typeof body.dueOn === 'string' && body.dueOn !== '' ? { dueOn: body.dueOn } : {}),
        state: 'open',
        createdByName: currentSession()?.user.name ?? '',
        version: 1,
      });
    }
    const stored = state.requests.find((one) => one.id === id) as StoredRequest;
    return HttpResponse.json(strip(stored), { status: 201 });
  }),

  http.post('*/api/record-requests/:requestId/close', async ({ request, params }) => {
    const access = authorize(request, {
      permission: 'recordRequest:manage',
      featureFlag: FEATURE_FLAG,
    });
    if ('denied' in access) return access.denied;
    if (!request.headers.get('Idempotency-Key')) {
      return error(400, 'validation_failed', 'Idempotency-Key is required');
    }
    const body = (await request.json().catch(() => null)) as {
      outcome?: unknown;
      note?: unknown;
      version?: unknown;
    } | null;
    if (
      !body ||
      !['fulfilled', 'declined'].includes(String(body.outcome)) ||
      typeof body.note !== 'string' ||
      body.note.trim() === '' ||
      typeof body.version !== 'number'
    ) {
      return error(400, 'validation_failed', 'The request is not valid');
    }
    const found = state.requests.find(
      (one) => one.id === params.requestId && one.tenantId === access.tenantId,
    );
    if (!found) return error(404, 'record_request_not_found', 'No such request');
    if (found.state !== 'open') return error(409, 'already_closed', 'The request is closed');
    if (found.version !== body.version) {
      return error(409, 'version_conflict', 'The request changed');
    }
    found.state = body.outcome as Request['state'];
    found.note = body.note.trim();
    found.closedAt = new Date().toISOString();
    found.closedByName = currentSession()?.user.name ?? '';
    found.version += 1;
    return HttpResponse.json(strip(found));
  }),

  http.get('*/api/correction-requests', ({ request }) => {
    const access = authorize(request, { permission: 'correction:read', featureFlag: FEATURE_FLAG });
    if ('denied' in access) return access.denied;
    const wanted = new URL(request.url).searchParams.get('status');
    const rows = state.corrections
      .filter((one) => one.tenantId === access.tenantId && (!wanted || one.status === wanted))
      .sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
    const found = page(rows, new URL(request.url).searchParams);
    if (!found) return error(400, 'invalid_cursor', 'Unknown cursor');
    return HttpResponse.json({ ...found, items: found.items.map(strip) });
  }),

  http.get('*/api/patients/:patientId/correction-amendments', ({ request, params }) => {
    const access = authorize(request, { permission: 'correction:read', featureFlag: FEATURE_FLAG });
    if ('denied' in access) return access.denied;
    const query = new URL(request.url).searchParams;
    const kind = query.get('targetKind');
    const targetId = query.get('targetId');
    const rows = state.amendments
      .filter(
        (one) =>
          one.tenantId === access.tenantId &&
          one.patientId === params.patientId &&
          (!kind || one.targetKind === kind) &&
          (!targetId || one.targetId === targetId),
      )
      .sort((a, b) => b.appliedAt.localeCompare(a.appliedAt));
    const found = page(rows, query);
    if (!found) return error(400, 'invalid_cursor', 'Unknown cursor');
    return HttpResponse.json({ ...found, items: found.items.map(strip) });
  }),

  http.get('*/api/patients/:patientId/correction-requests', ({ request, params }) => {
    const access = authorize(request, { permission: 'correction:read', featureFlag: FEATURE_FLAG });
    if ('denied' in access) return access.denied;
    const wanted = new URL(request.url).searchParams.get('status');
    const rows = state.corrections
      .filter(
        (one) =>
          one.tenantId === access.tenantId &&
          one.patientId === params.patientId &&
          (!wanted || one.status === wanted),
      )
      .sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
    const found = page(rows, new URL(request.url).searchParams);
    if (!found) return error(400, 'invalid_cursor', 'Unknown cursor');
    return HttpResponse.json({ ...found, items: found.items.map(strip) });
  }),

  http.post('*/api/patients/:patientId/correction-requests', async ({ request, params }) => {
    const access = authorize(request, {
      permission: 'correction:request',
      featureFlag: FEATURE_FLAG,
    });
    if ('denied' in access) return access.denied;
    const key = request.headers.get('Idempotency-Key');
    if (!key) return error(400, 'validation_failed', 'Idempotency-Key is required');
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const text = (value: unknown) => typeof value === 'string' && value.trim() !== '';
    if (
      !body ||
      !text(body.proposed) ||
      !text(body.reason) ||
      !['patient', 'encounter', 'document'].includes(String(body.targetKind))
    ) {
      return error(400, 'validation_failed', 'The request is not valid');
    }
    const patient = mockPatient(access.tenantId, String(params.patientId));
    if (!patient) return error(404, 'patient_not_found', 'No such patient');
    const replyKey = `${access.tenantId}:correction:${key}`;
    let id = state.replies.get(replyKey);
    if (!id) {
      state.created += 1;
      id = `cor_mock_${state.created}`;
      state.replies.set(replyKey, id);
      state.corrections.push({
        tenantId: access.tenantId,
        id,
        patientId: patient.id,
        targetKind: body.targetKind as Correction['targetKind'],
        ...(typeof body.targetId === 'string' ? { targetId: body.targetId } : {}),
        proposed: String(body.proposed).trim(),
        reason: String(body.reason).trim(),
        status: 'pending',
        requestedBy: currentSession()?.user.id ?? '',
        requestedAt: new Date().toISOString(),
        version: 1,
      });
    }
    const stored = state.corrections.find((one) => one.id === id) as StoredCorrection;
    return HttpResponse.json(strip(stored), { status: 201 });
  }),

  ...(['approve', 'reject'] as const).map((decision) =>
    http.post(`*/api/correction-requests/:requestId/${decision}`, async ({ request, params }) => {
      const access = authorize(request, {
        permission: 'correction:decide',
        featureFlag: FEATURE_FLAG,
      });
      if ('denied' in access) return access.denied;
      const body = (await request.json().catch(() => null)) as {
        reason?: unknown;
        expectedVersion?: unknown;
      } | null;
      if (
        !body ||
        typeof body.reason !== 'string' ||
        body.reason.trim() === '' ||
        typeof body.expectedVersion !== 'number'
      ) {
        return error(400, 'validation_failed', 'The request is not valid');
      }
      const found = state.corrections.find(
        (one) => one.id === params.requestId && one.tenantId === access.tenantId,
      );
      if (!found) return error(404, 'correction_not_found', 'No such request');
      if (found.requestedBy === currentSession()?.user.id) {
        return error(403, 'second_person_required', 'Someone else must decide');
      }
      if (found.status !== 'pending') return error(409, 'already_decided', 'Already decided');
      if (found.version !== body.expectedVersion) {
        return error(409, 'conflict', 'The request changed');
      }
      found.status = decision === 'approve' ? 'approved' : 'rejected';
      found.decisionReason = body.reason.trim();
      found.decidedBy = currentSession()?.user.id ?? '';
      found.decidedAt = new Date().toISOString();
      if (decision === 'approve') {
        found.appliedAt = found.decidedAt;
        found.applyOutcome = 'applied';
      }
      found.version += 1;
      return HttpResponse.json(strip(found));
    }),
  ),
];
