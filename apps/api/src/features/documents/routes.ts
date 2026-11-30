import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type } from '@sinclair/typebox';
import type { FastifyRequest } from 'fastify';
import type pg from 'pg';
import type { Permission } from '../../core/access/registry.js';
import { signDocumentDownload, signDocumentUpload } from '../../core/files/signing.js';
import { HttpError } from '../../core/http/errors.js';
import { errors, ref } from '../../core/http/schemas.js';
import { tidyWithin } from '../../core/http/text.js';
import { RequiredIdempotencyHeaders } from '../../core/idempotency/schema.js';
import { orderForReport } from '../clinical/index.js';
import { survivorOf } from '../../core/patient-merge/family.js';
import { patientInScope, patientMergedInto } from '../patients/index.js';
import {
  BlockedDocuments,
  CategoryParams,
  HoldListQuery,
  HoldParams,
  LegalHold,
  LegalHoldCreate,
  LegalHoldPage,
  DOCUMENT_MAX_BYTES,
  DOCUMENT_SCHEMAS,
  DOCUMENT_TYPES,
  DocumentListQuery,
  DocumentParams,
  PatientDocument,
  PatientDocumentCreate,
  PatientDocumentDownload,
  PatientDocumentLinkOrder,
  PatientDocumentPage,
  PatientDocumentRetire,
  PatientDocumentUpload,
  PatientParams,
  RetentionRuleSet,
  RetentionRules,
  UPLOAD_TTL_SECONDS,
  DOCUMENT_CATEGORIES,
  type DocumentType,
} from './schemas.js';
import { paperVisitRoutes } from './paper-visit.js';
import { sheetReader, sheetVisibleSql } from './sheets.js';

const FEATURE = 'documents';
const READ = 'document:read';
const UPLOAD = 'document:upload';
const RETIRE = 'document:retire';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface DocumentRow {
  id: string;
  patient_id: string;
  encounter_id: string | null;
  order_id: string | null;
  category: string;
  title: string;
  file_name: string;
  content_type: string;
  size_bytes: number;
  status: string;
  retain_until: string | null;
  retired_at: Date | null;
  retired_reason: string | null;
  held: boolean;
  version: number;
  created_at: Date;
}

export const COLUMNS = `id, patient_id, encounter_id, order_id, category, title, file_name, content_type,
  size_bytes, status, retain_until::text as retain_until, retired_at, retired_reason, version,
  created_at,
  exists (select 1 from document_legal_holds h
    where h.tenant_id = patient_documents.tenant_id and h.released_at is null
      and (h.document_id = patient_documents.id
        or (h.document_id is null and h.patient_id = patient_documents.patient_id))) as held`;

export const view = (row: DocumentRow) => ({
  id: row.id,
  patientId: row.patient_id,
  ...(row.encounter_id ? { encounterId: row.encounter_id } : {}),
  ...(row.order_id ? { orderId: row.order_id } : {}),
  category: row.category as (typeof DOCUMENT_CATEGORIES)[number],
  title: row.title,
  fileName: row.file_name,
  contentType: row.content_type,
  size: row.size_bytes,
  status: row.status as PatientDocument['status'],
  ...(row.retain_until ? { retainUntil: row.retain_until } : {}),
  ...(row.retired_at ? { retiredAt: row.retired_at.toISOString() } : {}),
  ...(row.retired_reason ? { retiredReason: row.retired_reason } : {}),
  held: row.held,
  version: row.version,
  createdAt: row.created_at.toISOString(),
});

const patientNotFound = () => new HttpError(404, 'not_found', 'No such patient');
const documentNotFound = () => new HttpError(404, 'document_not_found', 'No such document');

const encodeCursor = (row: DocumentRow) =>
  Buffer.from(`${row.created_at.toISOString()}|${row.id}`).toString('base64url');
function decodeCursor(cursor: string): { at: string; id: string } {
  const [at, id] = Buffer.from(cursor, 'base64url').toString().split('|');
  if (!at || Number.isNaN(Date.parse(at)) || !id || !UUID.test(id)) {
    throw new HttpError(400, 'invalid_cursor', 'The cursor does not belong to this list');
  }
  return { at, id };
}

export const documentRoutes: FastifyPluginAsyncTypebox = async (app) => {
  for (const schema of DOCUMENT_SCHEMAS) app.addSchema(schema);
  // Inside this plugin, whose schemas it answers with.
  await app.register(paperVisitRoutes);

  const userIdOf = (request: FastifyRequest): string => {
    const userId = request.session?.userId;
    if (!userId) throw new HttpError(401, 'unauthenticated', 'No session');
    return userId;
  };

  /** The patient must be one the caller's scope for `permission` reaches: else the same 404. */
  async function reachable(request: FastifyRequest, patientId: string, permission: Permission) {
    const inScope = await patientInScope(request.txClient, patientId, {
      scope: request.access.scope(permission),
      userId: userIdOf(request),
    });
    if (!inScope) throw patientNotFound();
  }

  /** A document found through its patient's scope, so a narrower role cannot guess an id. */
  async function documentOf(request: FastifyRequest, id: string, permission: Permission) {
    if (!UUID.test(id)) throw documentNotFound();
    const sheet = await sheetReader(request);
    const { rows } = await request.txClient.query<DocumentRow>(
      `select ${COLUMNS} from patient_documents
       where id = $1 and ${sheetVisibleSql('patient_documents', '$2', '$3')} for update`,
      [id, sheet.scope, sheet.userId],
    );
    const row = rows[0];
    if (!row) throw documentNotFound();
    try {
      await reachable(request, row.patient_id, permission);
    } catch {
      throw documentNotFound();
    }
    return row;
  }

  /**
   * Whether `survivorId` is the record `sourceId` was merged into, directly or through another
   * merge. Both records are locked until the upload is written, so an unmerge waits for the
   * document and gives it back, or is done first and is seen here (#1310).
   */
  async function survives(request: FastifyRequest, survivorId: string, sourceId: string) {
    await request.txClient.query(
      'select 1 from patients where id = any($1::uuid[]) order by id for share',
      [[survivorId, sourceId]],
    );
    return (await survivorOf(request.txClient, sourceId)) === survivorId.toLowerCase();
  }

  const notAReport = () =>
    new HttpError(422, 'order_report_category', 'Only an outside report names an order');
  const orderMismatch = () =>
    new HttpError(422, 'order_mismatch', 'The order is not this patient’s');

  /** The clinical switch and the caller's order:read, which naming an order needs. */
  async function orderScope(request: FastifyRequest) {
    const policy = await request.access.policy();
    if (policy?.features.clinical !== true) {
      throw new HttpError(403, 'feature_disabled', 'The clinical module is off');
    }
    const grant = policy.permissions.find((held) => held.permission === 'order:read');
    if (!grant) throw new HttpError(403, 'forbidden', 'Linking a report needs order:read');
    return grant.scope ?? 'all';
  }

  /**
   * An order a report may be linked to, within the caller's order:read, locked until the link is
   * written, so its mark is not undone and it is not cancelled meanwhile.
   */
  async function reportOrder(request: FastifyRequest, orderId: string) {
    const scope = await orderScope(request);
    return orderForReport(request.txClient, orderId, { scope, userId: userIdOf(request) });
  }

  function assertReportable(order: NonNullable<Awaited<ReturnType<typeof reportOrder>>>) {
    if (order.type === 'medication' || order.type === 'diet') {
      throw new HttpError(422, 'order_not_reportable', 'No report is kept for such an order');
    }
    if (order.status === 'cancelled') {
      throw new HttpError(409, 'order_cancelled', 'The order was cancelled');
    }
    if (!order.outside) {
      throw new HttpError(409, 'order_not_outside', 'The order is not marked as got outside');
    }
  }

  /**
   * The visit and the patient of the order a new report is linked to (#1251): the path's record,
   * or one merged into it (#1310).
   */
  async function orderVisit(
    request: FastifyRequest,
    patientId: string,
    body: PatientDocumentCreate,
  ): Promise<{ encounterId: string; patientId: string }> {
    if (body.category !== 'outside_report') throw notAReport();
    const order = await reportOrder(request, body.orderId!);
    if (
      !order ||
      (body.encounterId && body.encounterId !== order.encounterId) ||
      (order.patientId !== patientId.toLowerCase() &&
        !(await survives(request, patientId, order.patientId)))
    ) {
      throw orderMismatch();
    }
    assertReportable(order);
    return { encounterId: order.encounterId, patientId: order.patientId };
  }

  const uploadOf = (row: DocumentRow) => {
    const expires = Math.floor(Date.now() / 1000) + UPLOAD_TTL_SECONDS;
    const signature = signDocumentUpload(app.config.REPORT_URL_SECRET, row.id, expires);
    return {
      document: view(row),
      uploadUrl: `/document-uploads/${row.id}?expires=${expires}&signature=${signature}`,
      expiresAt: new Date(expires * 1000).toISOString(),
    };
  };

  app.post(
    '/patients/:patientId/documents',
    {
      config: {
        permissions: [UPLOAD],
        feature: FEATURE,
        idempotent: { body: 'none', required: true },
      },
      schema: {
        operationId: 'requestPatientDocumentUpload',
        tags: ['documents'],
        headers: RequiredIdempotencyHeaders,
        description: `Asks to attach a file to a patient's record (#194). Nothing is stored yet: the answer holds a signed address (valid ${UPLOAD_TTL_SECONDS / 60} minutes) to PUT the file to with the same Content-Type. At most ${DOCUMENT_MAX_BYTES} bytes (422 \`file_too_large\`); one of ${DOCUMENT_TYPES.join(', ')} (422 \`file_type_not_allowed\`); the file received is checked against both and against its first bytes, then held until the malware scan clears it. \`encounterId\`, when sent, must be an encounter of this patient (422 \`encounter_mismatch\`); a cancelled visit takes no file (409 \`encounter_cancelled\`); an \`opd_sheet\` needs one (422 \`encounter_required\`). \`orderId\` links an outside report to the order it answers (#1251): only for \`outside_report\` (422 \`order_report_category\`), by a caller who also holds order:read within its scope of the order (403 \`forbidden\`; 403 \`feature_disabled\` with the clinical switch off; 422 \`order_mismatch\` for an order that is not reached, not this patient’s or not of the visit named), for a lab, imaging or procedure order (422 \`order_not_reportable\`) not cancelled (409 \`order_cancelled\`) and marked as got outside (409 \`order_not_outside\`); the document is kept under the order’s visit. The order may be of a record merged into this one (#1310): the document is kept on this record, and goes back to the order’s record if the merge is undone. 409 \`patient_merged\` for a record that was merged into another. The retention date comes from the category's rule at the time of the request. Requires document:upload and the documents feature flag.`,
        params: PatientParams,
        body: ref(PatientDocumentCreate),
        response: { 201: ref(PatientDocumentUpload), ...errors(400, 401, 403, 404, 409, 422, 429) },
      },
    },
    async (request, reply) => {
      const body = request.body as PatientDocumentCreate;
      const userId = userIdOf(request);
      await reachable(request, request.params.patientId, UPLOAD);

      if (request.replayOf !== null) {
        const again = request.idempotentId
          ? await request.txClient.query<DocumentRow>(
              `select ${COLUMNS} from patient_documents where id = $1`,
              [request.idempotentId],
            )
          : null;
        const row = again?.rows[0];
        if (!row) throw patientNotFound();
        request.audit('read', 'patient_document', row.id);
        // The uploader may not read a sheet (#1200): a repeat carries nothing written since.
        const retired_reason = row.category === 'opd_sheet' ? null : row.retired_reason;
        return reply.status(201).send(uploadOf({ ...row, retired_reason }));
      }

      if (!DOCUMENT_TYPES.includes(body.contentType as DocumentType)) {
        throw new HttpError(
          422,
          'file_type_not_allowed',
          `Accepted types: ${DOCUMENT_TYPES.join(', ')}`,
        );
      }
      if (body.size > DOCUMENT_MAX_BYTES) {
        throw new HttpError(422, 'file_too_large', `A file is at most ${DOCUMENT_MAX_BYTES} bytes`);
      }
      const fileName = tidyWithin(body.fileName, 200);
      const title = tidyWithin(body.title, 200);
      if (!fileName || !title) throw new HttpError(400, 'validation_failed', 'Name the document');

      if ((await patientMergedInto(request.txClient, request.params.patientId)) !== null) {
        throw new HttpError(409, 'patient_merged', 'This record was merged into another');
      }
      if (body.category === 'opd_sheet' && !body.encounterId) {
        throw new HttpError(422, 'encounter_required', 'An OPD sheet belongs to a visit');
      }
      const ordered = body.orderId
        ? await orderVisit(request, request.params.patientId, body)
        : null;
      const encounterId = ordered?.encounterId ?? body.encounterId;
      // The record the visit is on: a merged one, for a report of its order (#1310).
      const pathPatient = request.params.patientId.toLowerCase();
      const visitPatient = ordered?.patientId ?? pathPatient;
      // Kept as where the document belongs, so an unmerge gives it back to that record.
      const originalPatient = visitPatient === pathPatient ? null : visitPatient;
      if (encounterId) {
        // Shared lock: a visit is not cancelled while a file is put on it (#1214, #1223).
        const { rows: visits } = await request.txClient.query<{ status: string }>(
          'select status from encounters where id = $1 and patient_id = $2 for share',
          [encounterId, visitPatient],
        );
        const [named] = visits;
        if (!named) {
          throw new HttpError(422, 'encounter_mismatch', 'The encounter is not this patient’s');
        }
        if (named.status === 'cancelled') {
          throw new HttpError(409, 'encounter_cancelled', 'The visit was cancelled');
        }
      }
      const { rows } = await request.txClient.query<DocumentRow>(
        `insert into patient_documents (tenant_id, patient_id, encounter_id, category, title,
           file_name, content_type, size_bytes, created_by, order_id, original_patient_id,
           retain_until)
         select app_tenant_id(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
           (select (now() at time zone t.timezone)::date + make_interval(years => r.years::int)
            from document_retention_rules r, tenants t
            where r.category = $3 and t.id = app_tenant_id())
         returning ${COLUMNS}`,
        [
          request.params.patientId,
          encounterId ?? null,
          body.category,
          title,
          fileName,
          body.contentType,
          body.size,
          userId,
          body.orderId ?? null,
          originalPatient,
        ],
      );
      const row = rows[0]!;
      request.idempotentId = row.id;
      request.audit('create', 'patient_document', row.id);
      return reply.status(201).send(uploadOf(row));
    },
  );

  // The uploader is told about a file the scan blocked (#673): their own, until dismissed.
  app.get(
    '/documents/blocked',
    {
      config: { permissions: [UPLOAD], feature: FEATURE },
      schema: {
        operationId: 'listBlockedDocuments',
        tags: ['documents'],
        description:
          'The files the caller attached that the malware scan blocked (infected, or not scannable, or never sent) and that they have not dismissed, newest first, at most 50. Only the caller’s own uploads, whatever the patient. Requires document:upload.',
        response: { 200: ref(BlockedDocuments), ...errors(401, 403, 429) },
      },
    },
    async (request) => {
      const { rows } = await request.txClient.query<{
        id: string;
        title: string;
        file_name: string;
        status: 'infected' | 'failed';
        blocked_at: Date;
      }>(
        `select id, title, file_name, status, coalesce(scanned_at, created_at) as blocked_at
         from patient_documents
         where created_by = $1 and status in ('infected', 'failed') and blocked_seen_at is null
           and retired_at is null
         order by created_at desc, id desc limit 50`,
        [userIdOf(request)],
      );
      return {
        items: rows.map((row) => ({
          id: row.id,
          title: row.title,
          fileName: row.file_name,
          status: row.status,
          blockedAt: row.blocked_at.toISOString(),
        })),
      };
    },
  );

  app.post(
    '/documents/:documentId/dismiss-blocked',
    {
      config: { permissions: [UPLOAD], feature: FEATURE },
      schema: {
        operationId: 'dismissBlockedDocument',
        tags: ['documents'],
        description:
          'The uploader has seen that a file was blocked: it leaves their list. The row stays. 404 for a file that is not the caller’s own, or not blocked. Requires document:upload.',
        params: DocumentParams,
        response: { 204: Type.Null(), ...errors(401, 403, 404, 429) },
      },
    },
    async (request, reply) => {
      const { documentId } = request.params;
      if (!UUID.test(documentId)) throw documentNotFound();
      const { rowCount } = await request.txClient.query(
        `update patient_documents set blocked_seen_at = now()
         where id = $1 and created_by = $2 and status in ('infected', 'failed')
           and blocked_seen_at is null`,
        [documentId, userIdOf(request)],
      );
      if (!rowCount) throw documentNotFound();
      return reply.status(204).send(null);
    },
  );

  app.get(
    '/patients/:patientId/documents',
    {
      config: { permissions: [READ], feature: FEATURE },
      schema: {
        operationId: 'listPatientDocuments',
        tags: ['documents'],
        description:
          'The documents kept on a patient’s record (#194), newest first, one cursor page at a time. `encounterId` narrows them to those of one visit, `orderId` to the reports linked to one order (#1251), `linkableVisitId` to the outside reports that can still be linked to an order of that visit (#1309). With `encounterId` or `orderId`, a merged record also lists those that moved to the survivor (#1307), for a caller whose scope reaches the survivor too (else 404). Retired documents are left out unless `includeRetired` is true. Requires document:read, within the scope the role holds it with. An `opd_sheet` is listed only for a caller who also holds diagnosis:read for its visit.',
        params: PatientParams,
        querystring: DocumentListQuery,
        response: { 200: ref(PatientDocumentPage), ...errors(400, 401, 403, 404, 429) },
      },
    },
    async (request) => {
      await reachable(request, request.params.patientId, READ);
      const { cursor, limit, category, encounterId, orderId, linkableVisitId, includeRetired } =
        request.query;
      const sheet = await sheetReader(request);
      const params: unknown[] = [request.params.patientId, sheet.scope, sheet.userId];
      const where = [
        // A merge moves documents to the survivor; the order or visit stays on the old record.
        orderId || encounterId
          ? '(patient_id = $1 or original_patient_id = $1)'
          : // Linkable: what belongs to this record, wherever a merge keeps it (#1309).
            linkableVisitId
            ? // Not `coalesce`: under row security it would not reach an index.
              '(original_patient_id = $1 or (original_patient_id is null and patient_id = $1))'
            : 'patient_id = $1',
        sheetVisibleSql('patient_documents', '$2', '$3'),
      ];
      if (orderId) {
        params.push(orderId);
        where.push(`order_id = $${params.length}`);
      }
      if (linkableVisitId) {
        params.push(linkableVisitId);
        where.push(
          `category = 'outside_report' and order_id is null and retired_at is null
             and status in ('pending', 'scanning', 'clean')
             and (encounter_id is null or encounter_id = $${params.length})`,
        );
      }
      if (category) {
        params.push(category);
        where.push(`category = $${params.length}`);
      }
      if (encounterId) {
        params.push(encounterId);
        where.push(`encounter_id = $${params.length}`);
      }
      if (!includeRetired) where.push('retired_at is null');
      if (cursor) {
        const at = decodeCursor(cursor);
        params.push(at.at, at.id);
        where.push(
          `(created_at, id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`,
        );
      }
      params.push(limit + 1);
      const { rows } = await request.txClient.query<DocumentRow>(
        `select ${COLUMNS} from patient_documents where ${where.join(' and ')}
         order by created_at desc, id desc limit $${params.length}`,
        params,
      );
      const page = rows.slice(0, limit);
      // A document a merge moved is on another record: the caller must reach that one too.
      for (const id of new Set(page.map((row) => row.patient_id))) {
        if (id !== request.params.patientId) await reachable(request, id, READ);
      }
      for (const row of page) request.audit('read', 'patient_document', row.id);
      const last = page[page.length - 1];
      return {
        items: page.map(view),
        nextCursor: rows.length > limit && last ? encodeCursor(last) : null,
      };
    },
  );

  app.get(
    '/documents/:documentId/download-url',
    {
      config: { permissions: [READ], feature: FEATURE },
      schema: {
        operationId: 'getPatientDocumentDownloadUrl',
        tags: ['documents'],
        description:
          'A signed, short-lived address for a document that passed the malware scan (`REPORT_URL_TTL_SECONDS`). The link needs no session, so give it only to the person who asked; it is audited here as an `export`. 409 `document_not_ready` until the scan has finished, 409 `document_blocked` for a file that was infected, lost or removed after its retention. A retired document can still be downloaded. Requires document:read; an `opd_sheet` also diagnosis:read for its visit (else 404).',
        params: DocumentParams,
        response: { 200: ref(PatientDocumentDownload), ...errors(401, 403, 404, 409, 429) },
      },
    },
    async (request) => {
      const row = await documentOf(request, request.params.documentId, READ);
      if (row.status === 'pending' || row.status === 'scanning') {
        throw new HttpError(409, 'document_not_ready', 'The file has not been scanned yet');
      }
      if (row.status !== 'clean') {
        throw new HttpError(409, 'document_blocked', 'The file cannot be downloaded');
      }
      const expires = Math.floor(Date.now() / 1000) + app.config.REPORT_URL_TTL_SECONDS;
      const signature = signDocumentDownload(app.config.REPORT_URL_SECRET, row.id, expires);
      request.audit('export', 'patient_document', row.id);
      return {
        url: `/document-files/${row.id}?expires=${expires}&signature=${signature}`,
        expiresAt: new Date(expires * 1000).toISOString(),
      };
    },
  );

  app.post(
    '/documents/:documentId/retire',
    {
      config: { permissions: [RETIRE, READ], feature: FEATURE },
      schema: {
        operationId: 'retirePatientDocument',
        tags: ['documents'],
        description:
          'Retires a document with a reason: it stays on the record, kept for its retention, and leaves the default list. Nothing deletes a document. At the version read: 409 `conflict`; 409 `already_retired`. Requires document:retire and document:read.',
        params: DocumentParams,
        body: ref(PatientDocumentRetire),
        response: { 200: ref(PatientDocument), ...errors(400, 401, 403, 404, 409, 429) },
      },
    },
    async (request) => {
      const body = request.body as PatientDocumentRetire;
      const row = await documentOf(request, request.params.documentId, RETIRE);
      if (row.retired_at) throw new HttpError(409, 'already_retired', 'Already retired');
      if (row.version !== body.expectedVersion) {
        throw new HttpError(409, 'conflict', 'The document has changed since it was read');
      }
      const reason = tidyWithin(body.reason, 300);
      if (!reason) throw new HttpError(400, 'validation_failed', 'A reason is needed');
      const { rows } = await request.txClient.query<DocumentRow>(
        `update patient_documents set retired_at = now(), retired_by = $2, retired_reason = $3
         where id = $1 returning ${COLUMNS}`,
        [row.id, userIdOf(request), reason],
      );
      request.audit('update', 'patient_document', row.id);
      return view(rows[0]!);
    },
  );

  app.post(
    '/documents/:documentId/link-order',
    {
      config: { permissions: [UPLOAD, READ], feature: FEATURE },
      schema: {
        operationId: 'linkPatientDocumentOrder',
        tags: ['documents'],
        description:
          'Links an outside report already on the record to the order it answers (#1309), once: a wrong link is corrected by retiring the document. At the version read (409 `conflict`); asking again for the order it is already linked to changes nothing. The document is an `outside_report` (422 `order_report_category`), not retired (409 `already_retired`), linked to no other order (409 `already_linked`), not blocked or removed (409 `document_blocked`). The order is one the caller reaches with order:read (403 `forbidden`; 403 `feature_disabled` with the clinical switch off), of the record the document belongs to, which for a document a merge moved is the record it came from (else 422 `order_mismatch`), lab, imaging or procedure (422 `order_not_reportable`), not cancelled (409 `order_cancelled`) and marked as got outside (409 `order_not_outside`). A document with no visit takes the order’s (409 `encounter_cancelled` for a cancelled one); one filed under another visit is refused (422 `encounter_mismatch`). Requires document:upload and document:read, both reaching the document’s patient.',
        params: DocumentParams,
        body: ref(PatientDocumentLinkOrder),
        response: { 200: ref(PatientDocument), ...errors(400, 401, 403, 404, 409, 422, 429) },
      },
    },
    async (request) => {
      const body = request.body as PatientDocumentLinkOrder;
      const orderId = body.orderId.toLowerCase();
      const { documentId } = request.params;
      if (!UUID.test(documentId)) throw documentNotFound();
      // Refused before the document is looked up, so the refusal says nothing about it.
      await orderScope(request);
      // The records first, then the visit and order, then the document: the order of locks of a
      // merge and of an upload. A merge never changes where a document belongs.
      const { rows: found } = await request.txClient.query<{ patient: string; home: string }>(
        `select patient_id as patient, coalesce(original_patient_id, patient_id) as home
         from patient_documents where id = $1`,
        [documentId],
      );
      if (!found[0]) throw documentNotFound();
      await request.txClient.query(
        'select 1 from patients where id = any($1::uuid[]) order by id for share',
        [[found[0].patient, found[0].home]],
      );
      const order = await reportOrder(request, orderId);
      const row = await documentOf(request, documentId, UPLOAD);
      try {
        await reachable(request, row.patient_id, READ);
      } catch {
        throw documentNotFound();
      }
      if (row.category !== 'outside_report') throw notAReport();
      if (!order || order.patientId !== found[0].home) throw orderMismatch();
      // A repeat of a link already made answers the document.
      if (row.order_id === orderId) {
        request.audit('read', 'patient_document', row.id);
        return view(row);
      }
      if (row.retired_at) throw new HttpError(409, 'already_retired', 'Already retired');
      if (row.order_id) {
        throw new HttpError(409, 'already_linked', 'The report is linked to another order');
      }
      if (row.version !== body.expectedVersion) {
        throw new HttpError(409, 'conflict', 'The document has changed since it was read');
      }
      if (!['pending', 'scanning', 'clean'].includes(row.status)) {
        throw new HttpError(409, 'document_blocked', 'The file cannot be used');
      }
      assertReportable(order);
      if (row.encounter_id && row.encounter_id !== order.encounterId) {
        throw new HttpError(422, 'encounter_mismatch', 'The report is filed under another visit');
      }
      const { rows: visits } = await request.txClient.query<{ status: string }>(
        'select status from encounters where id = $1',
        [order.encounterId],
      );
      if (visits[0]?.status === 'cancelled') {
        throw new HttpError(409, 'encounter_cancelled', 'The visit was cancelled');
      }
      const { rows } = await request.txClient.query<DocumentRow>(
        `update patient_documents set order_id = $2, encounter_id = $3
         where id = $1 returning ${COLUMNS}`,
        [row.id, orderId, order.encounterId],
      );
      request.audit('update', 'patient_document', row.id);
      return view(rows[0]!);
    },
  );

  // Retention rules: the years each category is kept. A category with no rule is kept for ever.
  app.get(
    '/document-retention',
    {
      config: { permissions: ['documentRetention:read'], feature: FEATURE },
      schema: {
        operationId: 'listDocumentRetention',
        tags: ['documents'],
        description:
          'How long the hospital keeps the documents of each category (#194): every category, with `years` null where it is kept for ever, and `otherRuleCount`: the documents not yet purged that keep a date from an earlier rule (#674). Requires documentRetention:read.',
        response: { 200: ref(RetentionRules), ...errors(401, 403, 429) },
      },
    },
    async (request) => {
      const { rows } = await request.txClient.query<{ category: string; years: number }>(
        'select category, years from document_retention_rules',
      );
      const years = new Map(rows.map((row) => [row.category, row.years]));
      // The date today's rule would have given each document, at the hospital's date of upload.
      const { rows: counts } = await request.txClient.query<{ category: string; n: number }>(
        `select d.category, count(*)::int as n
         from patient_documents d
         join tenants t on t.id = d.tenant_id
         left join document_retention_rules r on r.category = d.category
         where d.status <> 'purged'
           and d.retain_until is distinct from
             (case when r.years is null then null
                   else (d.created_at at time zone t.timezone)::date + make_interval(years => r.years::int) end)
         group by d.category`,
      );
      const other = new Map(counts.map((row) => [row.category, row.n]));
      return {
        items: DOCUMENT_CATEGORIES.map((category) => ({
          category,
          years: years.get(category) ?? null,
          otherRuleCount: other.get(category) ?? 0,
        })),
      };
    },
  );

  app.put(
    '/document-retention/:category',
    {
      config: { permissions: ['documentRetention:manage'], feature: FEATURE },
      schema: {
        operationId: 'setDocumentRetention',
        tags: ['documents'],
        description:
          'Sets the years a category is kept, or null to keep it for ever. It applies to documents attached from now on; a document already kept keeps the date it was given, so a rule never shortens the life of an earlier document. Requires documentRetention:manage.',
        params: CategoryParams,
        body: ref(RetentionRuleSet),
        response: {
          200: Type.Object({
            category: Type.String(),
            years: Type.Union([Type.Integer(), Type.Null()]),
          }),
          ...errors(400, 401, 403, 429),
        },
      },
    },
    async (request) => {
      const { years } = request.body as RetentionRuleSet;
      const { category } = request.params;
      const client: pg.PoolClient = request.txClient;
      if (years === null) {
        await client.query('delete from document_retention_rules where category = $1', [category]);
      } else {
        await client.query(
          `insert into document_retention_rules (tenant_id, category, years, updated_by)
           values (app_tenant_id(), $1, $2, $3)
           on conflict (tenant_id, category)
           do update set years = excluded.years, updated_by = excluded.updated_by, updated_at = now()`,
          [category, years, userIdOf(request)],
        );
      }
      request.audit('update', 'document_retention', String(category));
      return { category, years };
    },
  );

  // Legal holds: while one is active the retention sweep leaves the document(s) alone.
  interface HoldRow {
    id: string;
    patient_id: string;
    document_id: string | null;
    reason: string;
    placed_at: Date;
    released_at: Date | null;
  }
  const HOLD_COLUMNS = 'id, patient_id, document_id, reason, placed_at, released_at';
  const holdView = (row: HoldRow) => ({
    id: row.id,
    patientId: row.patient_id,
    ...(row.document_id ? { documentId: row.document_id } : {}),
    reason: row.reason,
    placedAt: row.placed_at.toISOString(),
    ...(row.released_at ? { releasedAt: row.released_at.toISOString() } : {}),
  });

  async function placeHold(
    request: FastifyRequest,
    patientId: string,
    documentId: string | null,
    reasonText: string,
  ) {
    const reason = tidyWithin(reasonText, 300);
    if (!reason) throw new HttpError(400, 'validation_failed', 'A reason is needed');
    // Lock the documents first, so a sweep working on one waits for the hold or sees it.
    await request.txClient.query(
      `select id from patient_documents
       where patient_id = $1 and ($2::uuid is null or id = $2) for update`,
      [patientId, documentId],
    );
    const { rows } = await request.txClient.query<HoldRow>(
      `insert into document_legal_holds (tenant_id, patient_id, document_id, reason, placed_by)
       values (app_tenant_id(), $1, $2, $3, $4) returning ${HOLD_COLUMNS}`,
      [patientId, documentId, reason, userIdOf(request)],
    );
    request.audit('create', 'document_legal_hold', rows[0]!.id);
    return holdView(rows[0]!);
  }

  app.post(
    '/patients/:patientId/legal-hold',
    {
      config: { permissions: ['documentRetention:manage'], feature: FEATURE },
      schema: {
        operationId: 'placePatientLegalHold',
        tags: ['documents'],
        description:
          'Holds every document of a patient (those added later too) out of the retention sweep until the hold is released. Requires documentRetention:manage.',
        params: PatientParams,
        body: ref(LegalHoldCreate),
        response: { 201: ref(LegalHold), ...errors(400, 401, 403, 404, 429) },
      },
    },
    async (request, reply) => {
      await reachable(request, request.params.patientId, 'documentRetention:manage');
      reply.code(201);
      return placeHold(
        request,
        request.params.patientId,
        null,
        (request.body as LegalHoldCreate).reason,
      );
    },
  );

  app.post(
    '/documents/:documentId/legal-hold',
    {
      config: { permissions: ['documentRetention:manage'], feature: FEATURE },
      schema: {
        operationId: 'placeDocumentLegalHold',
        tags: ['documents'],
        description:
          'Holds one document out of the retention sweep until the hold is released. Requires documentRetention:manage.',
        params: DocumentParams,
        body: ref(LegalHoldCreate),
        response: { 201: ref(LegalHold), ...errors(400, 401, 403, 404, 429) },
      },
    },
    async (request, reply) => {
      const row = await documentOf(request, request.params.documentId, 'documentRetention:manage');
      reply.code(201);
      return placeHold(request, row.patient_id, row.id, (request.body as LegalHoldCreate).reason);
    },
  );

  app.get(
    '/legal-holds',
    {
      config: { permissions: ['documentRetention:read'], feature: FEATURE },
      schema: {
        operationId: 'listDocumentLegalHolds',
        tags: ['documents'],
        description:
          'The active legal holds of the hospital, newest first. Requires documentRetention:read.',
        querystring: HoldListQuery,
        response: { 200: ref(LegalHoldPage), ...errors(400, 401, 403, 429) },
      },
    },
    async (request) => {
      const { cursor, limit } = request.query as { cursor?: string; limit: number };
      const params: unknown[] = [];
      let after = '';
      if (cursor) {
        const at = decodeCursor(cursor);
        params.push(at.at, at.id);
        after = 'and (placed_at, id) < ($1::timestamptz, $2::uuid)';
      }
      params.push(limit + 1);
      const { rows } = await request.txClient.query<HoldRow>(
        `select ${HOLD_COLUMNS} from document_legal_holds where released_at is null ${after}
         order by placed_at desc, id desc limit $${params.length}`,
        params,
      );
      const page = rows.slice(0, limit);
      const last = page[page.length - 1];
      return {
        items: page.map(holdView),
        nextCursor:
          rows.length > limit && last
            ? Buffer.from(`${last.placed_at.toISOString()}|${last.id}`).toString('base64url')
            : null,
      };
    },
  );

  app.post(
    '/legal-holds/:holdId/release',
    {
      config: { permissions: ['documentRetention:manage'], feature: FEATURE },
      schema: {
        operationId: 'releaseDocumentLegalHold',
        tags: ['documents'],
        description:
          'Releases a hold; the sweep may purge what it covered once its retention is past. 404 `hold_not_found`; 409 `already_released`. Requires documentRetention:manage.',
        params: HoldParams,
        response: { 200: ref(LegalHold), ...errors(401, 403, 404, 409, 429) },
      },
    },
    async (request) => {
      const { rows } = await request.txClient.query<HoldRow>(
        `select ${HOLD_COLUMNS} from document_legal_holds where id = $1 for update`,
        [request.params.holdId],
      );
      const hold = rows[0];
      if (!hold) throw new HttpError(404, 'hold_not_found', 'No such hold');
      if (hold.released_at) throw new HttpError(409, 'already_released', 'Already released');
      const done = await request.txClient.query<HoldRow>(
        `update document_legal_holds set released_at = now(), released_by = $2 where id = $1
         returning ${HOLD_COLUMNS}`,
        [hold.id, userIdOf(request)],
      );
      request.audit('update', 'document_legal_hold', hold.id);
      return holdView(done.rows[0]!);
    },
  );
};
