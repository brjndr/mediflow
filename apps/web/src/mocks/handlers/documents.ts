import type { components } from '@mediflow/contract';
import { http, HttpResponse } from 'msw';
import { currentPolicy, currentSession, onMockReset, TENANT_IDS } from '../db';
import { authorize, error } from '../respond';
import { mockPatient, registerMockMergeCounter } from './patients';

type Schemas = components['schemas'];
type PatientDocument = Schemas['PatientDocument'];

const FEATURE_FLAG = 'documents';
const TYPES = ['image/jpeg', 'image/png', 'application/pdf'];
const MAX_BYTES = 25 * 1024 * 1024;

interface Stored extends Omit<PatientDocument, 'held'> {
  tenantId: string;
  /** Who attached it, for the blocked-file notice (#673). */
  createdBy?: string;
  /** The uploader has dismissed the notice that it was blocked. */
  blockedSeen?: boolean;
}
interface State {
  documents: Stored[];
  created: number;
  /** Years kept by hospital and category; absent means for ever. */
  retention: Map<string, number>;
  holds: (Schemas['DocumentLegalHold'] & { tenantId: string })[];
  /** What each Idempotency-Key was answered with, by hospital and key. */
  replies: Map<string, string>;
  /** Every view of a file, as the API's audit log would hold it: the id and what was done. */
  audited: { tenantId: string; documentId: string; action: 'read' | 'export' | 'update' }[];
}

function seed(): State {
  const H = TENANT_IDS.hospital;
  const base = {
    tenantId: H,
    patientId: 'pth_00001',
    contentType: 'application/pdf',
    version: 1,
  };
  return {
    documents: [
      {
        ...base,
        id: 'doc_h_1',
        category: 'outside_report',
        title: 'Chest X-ray from another hospital',
        fileName: 'chest-xray.pdf',
        size: 482_000,
        status: 'clean',
        createdAt: '2026-10-01T09:30:00.000Z',
      },
      {
        ...base,
        id: 'doc_h_2',
        category: 'consent',
        title: 'Signed consent for surgery',
        fileName: 'consent.pdf',
        size: 120_000,
        status: 'clean',
        retainUntil: '2036-10-02',
        createdAt: '2026-10-02T11:00:00.000Z',
      },
      {
        ...base,
        id: 'doc_h_3',
        category: 'insurance',
        title: 'Insurance card',
        fileName: 'card.png',
        contentType: 'image/png',
        size: 90_000,
        status: 'scanning',
        createdAt: '2026-10-03T08:00:00.000Z',
      },
    ],
    created: 0,
    retention: new Map([[H + ':consent', 10]]),
    holds: [],
    replies: new Map(),
    audited: [],
  };
}

/** An order of a hospital, to link a report to (#1251). */
type OrderLookup = (tenantId: string, orderId: string) => Schemas['Order'] | undefined;
let orderForReport: OrderLookup = () => undefined;

/** Registered by the clinical mock, which imports this one: no import back (a cycle). */
export function setMockOrderForReport(lookup: OrderLookup): void {
  orderForReport = lookup;
}

let state = seed();
onMockReset(() => {
  state = seed();
});

/** What the audit log would hold for documents of a hospital: tests read it. */
export function mockDocumentAudit(tenantId: string) {
  return state.audited.filter((entry) => entry.tenantId === tenantId);
}

/** A document of a hospital, as the claims mock needs it to build a packet (#976). */
export function findMockDocument(tenantId: string, id: string) {
  return state.documents.find((one) => one.tenantId === tenantId && one.id === id);
}

/** An OPD sheet is there only for a caller who may see diagnoses (#1200). */
export function mockMayRead(document: { category: string }): boolean {
  return (
    document.category !== 'opd_sheet' ||
    !!currentPolicy()?.permissions.some((grant) => grant.permission === 'diagnosis:read')
  );
}

/** The OPD sheets on a visit that are not retired, newest first, for the paper visit (#1202). */
export function mockVisitSheets(tenantId: string, encounterId: string) {
  return state.documents
    .filter(
      (one) =>
        one.tenantId === tenantId &&
        one.encounterId === encounterId &&
        one.category === 'opd_sheet' &&
        !one.retiredAt,
    )
    .reverse();
}

/** Retires a document in place, as the uploader of an OPD sheet may (#1202). */
export function retireMockDocument(id: string, reason: string): void {
  const found = state.documents.find((one) => one.id === id) as Stored;
  found.retiredAt = new Date().toISOString();
  found.retiredReason = reason;
  found.version += 1;
}

/** What the malware scan does meanwhile: the file may now be opened. */
export function finishMockScan(id: string, status: PatientDocument['status'] = 'clean'): void {
  const found = state.documents.find((one) => one.id === id);
  if (!found) throw new Error(`Unknown mock document: ${id}`);
  found.status = status;
}

/** A scan blocks a document that `uploaderId` attached, as the API's job does (#673). */
export function blockMockDocument(
  id: string,
  uploaderId: string,
  status: 'infected' | 'failed' = 'infected',
): void {
  finishMockScan(id, status);
  const found = state.documents.find((one) => one.id === id) as Stored;
  found.createdBy = uploaderId;
}

/** A hold placed straight in the mock, as another hospital's staff would (tests). */
export function holdMockDocument(tenantId: string, patientId: string, documentId?: string): void {
  state.holds.push({
    id: 'hold_x' + String(state.holds.length + 1),
    tenantId,
    patientId,
    ...(documentId ? { documentId } : {}),
    reason: 'Test',
    placedAt: new Date().toISOString(),
  });
}

registerMockMergeCounter(
  'documents',
  (tenantId, patientId) =>
    state.documents.filter((one) => one.tenantId === tenantId && one.patientId === patientId)
      .length,
);

/** Held while an active hold covers the document or every document of its patient (#672). */
const view = ({ tenantId, ...document }: Stored): PatientDocument => ({
  ...document,
  held: state.holds.some(
    (hold) =>
      hold.tenantId === tenantId &&
      !hold.releasedAt &&
      (hold.documentId === document.id ||
        (!hold.documentId && hold.patientId === document.patientId)),
  ),
});

const CATEGORIES = [
  'consent',
  'referral_letter',
  'outside_report',
  'id_proof',
  'insurance',
  'certificate',
  'opd_sheet',
  'other',
];

/** An outside report that names no order and can still be used (#1309). */
const isLinkable = (one: Stored) =>
  one.category === 'outside_report' &&
  !one.orderId &&
  !one.retiredAt &&
  ['pending', 'scanning', 'clean'].includes(one.status);

async function placeMockHold(
  request: Request,
  tenantId: string,
  patientId: string,
  documentId?: string,
) {
  const body = (await request.json().catch(() => null)) as { reason?: unknown } | null;
  if (!body || typeof body.reason !== 'string' || !body.reason.trim()) {
    return error(400, 'validation_failed', 'A reason is needed');
  }
  state.holds.push({
    id: 'hold_' + String(state.holds.length + 1),
    tenantId,
    patientId,
    ...(documentId ? { documentId } : {}),
    reason: body.reason.trim(),
    placedAt: new Date().toISOString(),
  });
  const { tenantId: _tenantId, ...hold } = state.holds[state.holds.length - 1]!;
  return HttpResponse.json(hold, { status: 201 });
}

/** Documents not purged whose date is not the one today's rule gives (roughly: the year count). */
function otherRuleCount(tenantId: string, category: string): number {
  const years = state.retention.get(tenantId + ':' + category) ?? null;
  return state.documents.filter((doc) => {
    if (doc.tenantId !== tenantId || doc.category !== category || doc.status === 'purged') {
      return false;
    }
    if (years === null) return doc.retainUntil !== undefined;
    const due = new Date(doc.createdAt);
    due.setUTCFullYear(due.getUTCFullYear() + years);
    return doc.retainUntil !== due.toISOString().slice(0, 10);
  }).length;
}

export const documentsHandlers = [
  http.get('*/api/documents/blocked', ({ request }) => {
    const access = authorize(request, { permission: 'document:upload', featureFlag: FEATURE_FLAG });
    if ('denied' in access) return access.denied;
    const me = currentSession()?.user.id;
    return HttpResponse.json({
      items: state.documents
        .filter(
          (one) =>
            one.tenantId === access.tenantId &&
            one.createdBy === me &&
            (one.status === 'infected' || one.status === 'failed') &&
            !one.blockedSeen &&
            !one.retiredAt,
        )
        .map((one) => ({
          id: one.id,
          title: one.title,
          fileName: one.fileName,
          status: one.status,
          blockedAt: one.createdAt,
        })),
    });
  }),

  http.post('*/api/documents/:documentId/dismiss-blocked', ({ request, params }) => {
    const access = authorize(request, { permission: 'document:upload', featureFlag: FEATURE_FLAG });
    if ('denied' in access) return access.denied;
    const found = state.documents.find(
      (one) =>
        one.id === params.documentId &&
        one.tenantId === access.tenantId &&
        one.createdBy === currentSession()?.user.id &&
        (one.status === 'infected' || one.status === 'failed'),
    );
    if (!found) return error(404, 'document_not_found', 'No such document');
    found.blockedSeen = true;
    return new HttpResponse(null, { status: 204 });
  }),

  http.get('*/api/document-retention', ({ request }) => {
    const access = authorize(request, {
      permission: 'documentRetention:read',
      featureFlag: FEATURE_FLAG,
    });
    if ('denied' in access) return access.denied;
    return HttpResponse.json({
      items: CATEGORIES.map((category) => ({
        category,
        years: state.retention.get(access.tenantId + ':' + category) ?? null,
        otherRuleCount: otherRuleCount(access.tenantId, category),
      })),
    });
  }),

  http.put('*/api/document-retention/:category', async ({ request, params }) => {
    const access = authorize(request, {
      permission: 'documentRetention:manage',
      featureFlag: FEATURE_FLAG,
    });
    if ('denied' in access) return access.denied;
    const category = String(params.category);
    const body = (await request.json().catch(() => null)) as { years?: unknown } | null;
    const years = body?.years;
    const valid =
      years === null ||
      (typeof years === 'number' && Number.isInteger(years) && years >= 1 && years <= 100);
    if (!CATEGORIES.includes(category) || !valid) {
      return error(400, 'validation_failed', 'The request is not valid');
    }
    const key = access.tenantId + ':' + category;
    if (years === null) state.retention.delete(key);
    else state.retention.set(key, years);
    return HttpResponse.json({ category, years });
  }),

  http.get('*/api/patients/:patientId/documents', ({ request, params }) => {
    const access = authorize(request, { permission: 'document:read', featureFlag: FEATURE_FLAG });
    if ('denied' in access) return access.denied;
    const patientId = String(params.patientId);
    if (!mockPatient(access.tenantId, patientId)) {
      return error(404, 'patient_not_found', 'No such patient');
    }
    const query = new URL(request.url).searchParams;
    const category = query.get('category');
    const includeRetired = query.get('includeRetired') === 'true';
    const encounterId = query.get('encounterId');
    const orderId = query.get('orderId');
    const linkableVisitId = query.get('linkableVisitId');
    const limit = Math.min(Math.max(Number(query.get('limit')) || 25, 1), 100);
    // Tenant isolation: only rows of the session's tenant are ever considered.
    const visible = state.documents
      .filter((one) => one.tenantId === access.tenantId && one.patientId === patientId)
      .filter((one) => !category || one.category === category)
      .filter(mockMayRead)
      .filter((one) => !encounterId || one.encounterId === encounterId)
      .filter((one) => !orderId || one.orderId === orderId)
      .filter(
        (one) =>
          !linkableVisitId ||
          (isLinkable(one) && (!one.encounterId || one.encounterId === linkableVisitId)),
      )
      .filter((one) => includeRetired || !one.retiredAt)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    const cursor = query.get('cursor');
    const start = cursor ? visible.findIndex((one) => one.id === cursor) : 0;
    if (start < 0) return error(400, 'invalid_cursor', 'Unknown cursor');
    const page = visible.slice(start, start + limit);
    for (const one of page) {
      state.audited.push({ tenantId: access.tenantId, documentId: one.id, action: 'read' });
    }
    return HttpResponse.json({
      items: page.map(view),
      nextCursor: visible[start + limit]?.id ?? null,
    });
  }),

  http.post('*/api/patients/:patientId/documents', async ({ request, params }) => {
    const access = authorize(request, { permission: 'document:upload', featureFlag: FEATURE_FLAG });
    if ('denied' in access) return access.denied;
    const key = request.headers.get('Idempotency-Key');
    if (!key) return error(400, 'validation_failed', 'Idempotency-Key is required');
    const patientId = String(params.patientId);
    if (!mockPatient(access.tenantId, patientId)) {
      return error(404, 'patient_not_found', 'No such patient');
    }
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (
      !body ||
      typeof body.title !== 'string' ||
      !body.title.trim() ||
      typeof body.fileName !== 'string' ||
      typeof body.contentType !== 'string' ||
      typeof body.size !== 'number'
    ) {
      return error(400, 'validation_failed', 'The request is not valid');
    }
    if (!TYPES.includes(body.contentType)) {
      return error(422, 'file_type_not_allowed', 'Accepted types: JPEG, PNG, PDF');
    }
    if (body.size > MAX_BYTES) return error(422, 'file_too_large', 'Too large');
    if (body.category === 'opd_sheet' && typeof body.encounterId !== 'string') {
      return error(422, 'encounter_required', 'An OPD sheet belongs to a visit');
    }
    const replyKey = `${access.tenantId}:${key}`;
    let id = state.replies.get(replyKey);
    // A report linked to an order got outside (#1251): kept under the order's visit.
    let order: ReturnType<OrderLookup>;
    if (!id && typeof body.orderId === 'string') {
      if (body.category !== 'outside_report') {
        return error(422, 'order_report_category', 'Only an outside report names an order');
      }
      const mayRead = authorize(request, { permission: 'order:read', featureFlag: 'clinical' });
      if ('denied' in mayRead) return mayRead.denied;
      order = orderForReport(access.tenantId, body.orderId);
      if (!order || order.patientId !== patientId) {
        return error(422, 'order_mismatch', 'The order is not this patient’s');
      }
      if (order.type === 'medication' || order.type === 'diet') {
        return error(422, 'order_not_reportable', 'No report is kept for such an order');
      }
      if (order.status === 'cancelled') {
        return error(409, 'order_cancelled', 'The order was cancelled');
      }
      if (!order.obtainedOutside) {
        return error(409, 'order_not_outside', 'The order is not marked as got outside');
      }
    }
    if (!id) {
      state.created += 1;
      id = `doc_mock_${state.created}`;
      state.replies.set(replyKey, id);
      state.documents.push({
        id,
        tenantId: access.tenantId,
        patientId,
        ...(typeof body.encounterId === 'string' ? { encounterId: body.encounterId } : {}),
        ...(order ? { orderId: order.id, encounterId: order.encounterId } : {}),
        category: body.category as PatientDocument['category'],
        title: body.title.trim(),
        fileName: body.fileName,
        contentType: body.contentType,
        size: body.size,
        status: 'pending',
        version: 1,
        createdAt: new Date().toISOString(),
        createdBy: currentSession()?.user.id ?? '',
      });
    }
    const document = state.documents.find((one) => one.id === id) as Stored;
    return HttpResponse.json(
      {
        document: view(document),
        uploadUrl: `/document-uploads/${id}?expires=9999999999&signature=mock`,
        expiresAt: new Date(Date.now() + 900_000).toISOString(),
      },
      { status: 201 },
    );
  }),

  // Public, as in the API: the signed address is the credential. The mock holds the file as
  // scanned at once.
  http.put('*/api/document-uploads/:documentId', async ({ request, params }) => {
    const found = state.documents.find((one) => one.id === params.documentId);
    if (!found || found.status !== 'pending') {
      return error(404, 'document_file_not_found', 'No such file');
    }
    const bytes = await request.arrayBuffer();
    if (bytes.byteLength !== found.size) return error(400, 'size_mismatch', 'Wrong size');
    found.status = 'clean';
    return new HttpResponse(null, { status: 204 });
  }),

  // A report already uploaded, linked to its order (#1309).
  http.post('*/api/documents/:documentId/link-order', async ({ request, params }) => {
    const access = authorize(request, { permission: 'document:upload', featureFlag: FEATURE_FLAG });
    if ('denied' in access) return access.denied;
    const mayRead = authorize(request, { permission: 'order:read', featureFlag: 'clinical' });
    if ('denied' in mayRead) return mayRead.denied;
    const found = state.documents.find(
      (one) => one.id === params.documentId && one.tenantId === access.tenantId,
    );
    if (!found || !mockMayRead(found)) {
      return error(404, 'document_not_found', 'No such document');
    }
    const body = (await request.json()) as { orderId: string; expectedVersion: number };
    const order = orderForReport(access.tenantId, body.orderId);
    if (!order || order.patientId !== found.patientId) {
      return error(422, 'order_mismatch', 'The order is not this patient’s');
    }
    if (found.orderId === order.id) return HttpResponse.json(view(found));
    if (found.retiredAt) return error(409, 'already_retired', 'Already retired');
    if (found.orderId) return error(409, 'already_linked', 'Linked to another order');
    if (found.version !== body.expectedVersion) return error(409, 'conflict', 'It has changed');
    if (!isLinkable(found)) return error(409, 'document_blocked', 'The file cannot be used');
    if (order.status === 'cancelled') {
      return error(409, 'order_cancelled', 'The order was cancelled');
    }
    if (!order.obtainedOutside) {
      return error(409, 'order_not_outside', 'The order is not marked as got outside');
    }
    if (found.encounterId && found.encounterId !== order.encounterId) {
      return error(422, 'encounter_mismatch', 'Filed under another visit');
    }
    found.orderId = order.id;
    found.encounterId = order.encounterId;
    found.version += 1;
    state.audited.push({ tenantId: access.tenantId, documentId: found.id, action: 'update' });
    return HttpResponse.json(view(found));
  }),

  http.get('*/api/documents/:documentId/download-url', ({ request, params }) => {
    const access = authorize(request, { permission: 'document:read', featureFlag: FEATURE_FLAG });
    if ('denied' in access) return access.denied;
    const found = state.documents.find(
      (one) => one.id === params.documentId && one.tenantId === access.tenantId,
    );
    if (!found || !mockMayRead(found)) {
      return error(404, 'document_not_found', 'No such document');
    }
    if (found.status === 'pending' || found.status === 'scanning') {
      return error(409, 'document_not_ready', 'The file has not been scanned yet');
    }
    if (found.status !== 'clean') {
      return error(409, 'document_blocked', 'The file cannot be downloaded');
    }
    state.audited.push({ tenantId: access.tenantId, documentId: found.id, action: 'export' });
    return HttpResponse.json({
      url: `/document-files/${found.id}?expires=9999999999&signature=mock`,
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
    });
  }),

  http.get('*/api/document-files/:documentId', () =>
    HttpResponse.text('%PDF-1.4 mock', { headers: { 'Content-Type': 'application/pdf' } }),
  ),

  http.get('*/api/legal-holds', ({ request }) => {
    const access = authorize(request, {
      permission: 'documentRetention:read',
      featureFlag: FEATURE_FLAG,
    });
    if ('denied' in access) return access.denied;
    const items = state.holds
      .filter((one) => one.tenantId === access.tenantId && !one.releasedAt)
      .map(({ tenantId: _tenantId, ...hold }) => hold)
      .reverse();
    return HttpResponse.json({ items, nextCursor: null });
  }),

  http.post('*/api/documents/:documentId/legal-hold', async ({ request, params }) => {
    const access = authorize(request, {
      permission: 'documentRetention:manage',
      featureFlag: FEATURE_FLAG,
    });
    if ('denied' in access) return access.denied;
    const found = state.documents.find(
      (one) => one.id === params.documentId && one.tenantId === access.tenantId,
    );
    if (!found || !mockMayRead(found)) {
      return error(404, 'document_not_found', 'No such document');
    }
    return placeMockHold(request, access.tenantId, found.patientId, found.id);
  }),

  http.post('*/api/patients/:patientId/legal-hold', ({ request, params }) => {
    const access = authorize(request, {
      permission: 'documentRetention:manage',
      featureFlag: FEATURE_FLAG,
    });
    if ('denied' in access) return access.denied;
    if (!mockPatient(access.tenantId, String(params.patientId))) {
      return error(404, 'patient_not_found', 'No such patient');
    }
    return placeMockHold(request, access.tenantId, String(params.patientId));
  }),

  http.post('*/api/legal-holds/:holdId/release', ({ request, params }) => {
    const access = authorize(request, {
      permission: 'documentRetention:manage',
      featureFlag: FEATURE_FLAG,
    });
    if ('denied' in access) return access.denied;
    const hold = state.holds.find(
      (one) => one.id === params.holdId && one.tenantId === access.tenantId,
    );
    if (!hold) return error(404, 'hold_not_found', 'No such hold');
    if (hold.releasedAt) return error(409, 'already_released', 'Already released');
    hold.releasedAt = new Date().toISOString();
    const { tenantId: _tenantId, ...view } = hold;
    return HttpResponse.json(view);
  }),

  http.post('*/api/documents/:documentId/retire', async ({ request, params }) => {
    const access = authorize(request, { permission: 'document:retire', featureFlag: FEATURE_FLAG });
    if ('denied' in access) return access.denied;
    const found = state.documents.find(
      (one) => one.id === params.documentId && one.tenantId === access.tenantId,
    );
    if (!found || !mockMayRead(found)) {
      return error(404, 'document_not_found', 'No such document');
    }
    const body = (await request.json().catch(() => null)) as {
      reason?: unknown;
      expectedVersion?: unknown;
    } | null;
    if (!body || typeof body.reason !== 'string' || !body.reason.trim()) {
      return error(400, 'validation_failed', 'A reason is needed');
    }
    if (found.retiredAt) return error(409, 'already_retired', 'Already retired');
    if (body.expectedVersion !== found.version) {
      return error(409, 'conflict', 'The document has changed since it was read');
    }
    found.retiredAt = new Date().toISOString();
    found.retiredReason = body.reason.trim();
    found.version += 1;
    return HttpResponse.json(view(found));
  }),
];
