import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type, type Static } from '@sinclair/typebox';
import type { FastifyRequest } from 'fastify';
import { HttpError } from '../../core/http/errors.js';
import {
  errors,
  MAX_PAGE_SIZE,
  DEFAULT_PAGE_SIZE,
  CursorPage,
  ref,
} from '../../core/http/schemas.js';
import { PLAIN_TEXT, tidyWithin } from '../../core/http/text.js';
import { RequiredIdempotencyHeaders } from '../../core/idempotency/schema.js';
import {
  DIAGNOSIS_TEXT_MAX,
  DiagnosisKind,
  insertTranscribedDiagnosis,
  lockVisitToTranscribe,
} from '../clinical/index.js';
import { decodeCursor, encodeCursor, STAMP, stamp } from './records-desk.js';

/**
 * Typing in the diagnosis of a paper visit from its scanned OPD sheet (#1308), a part of the
 * medical records desk. The sheet holds the diagnosis, so the caller needs diagnosis:read and
 * document:read as well as medicalRecord:transcribe, each over the whole hospital: that is who
 * `sheets.ts` lets read every sheet, so no query here narrows further. The words typed go to the
 * coding queue, where they get their code like any other text diagnosis.
 */
const FEATURE = 'records';
const PERMISSIONS = [
  'medicalRecord:transcribe',
  'medicalRecord:read',
  'diagnosis:read',
  'document:read',
] as const;
const MAX_DIAGNOSES = 10;

export const OpdSheetToType = Type.Object(
  {
    encounterId: Type.String(),
    patientName: Type.String(),
    patientMrn: Type.String(),
    closedAt: Type.String({ format: 'date-time' }),
    doctorName: Type.String({ description: 'The visit’s doctor; empty with none.' }),
    sheets: Type.Array(Type.Object({ documentId: Type.String(), title: Type.String() }), {
      minItems: 1,
      description: 'The scanned pages that can be opened, the first added first.',
    }),
  },
  {
    $id: 'OpdSheetToType',
    description: 'A closed paper visit with a scanned OPD sheet and no diagnosis typed in.',
  },
);
export const OpdSheetToTypePage = CursorPage(ref(OpdSheetToType), { $id: 'OpdSheetToTypePage' });
export const DiagnosisTranscribe = Type.Object(
  {
    documentId: Type.String({
      format: 'uuid',
      description: 'The scanned OPD sheet of this visit that was read.',
    }),
    diagnoses: Type.Array(
      Type.Object(
        {
          text: Type.String({ minLength: 1, maxLength: DIAGNOSIS_TEXT_MAX, pattern: PLAIN_TEXT }),
          kind: ref(DiagnosisKind),
        },
        { additionalProperties: false },
      ),
      { minItems: 1, maxItems: MAX_DIAGNOSES, description: 'Every diagnosis on the sheet.' },
    ),
  },
  { $id: 'DiagnosisTranscribe', additionalProperties: false },
);
type DiagnosisTranscribe = Static<typeof DiagnosisTranscribe>;
export const DiagnosisTranscribed = Type.Object(
  { encounterId: Type.String(), diagnosisIds: Type.Array(Type.String()) },
  { $id: 'DiagnosisTranscribed' },
);

const Query = Type.Object({
  cursor: Type.Optional(Type.String({ maxLength: 200 })),
  limit: Type.Optional(
    Type.Integer({ minimum: 1, maximum: MAX_PAGE_SIZE, description: 'Absent: 25.' }),
  ),
});
type Query = Static<typeof Query>;

/** A sheet that can be read now: scanned clean and not retired. */
const READABLE = `s.category = 'opd_sheet' and s.retired_at is null and s.status = 'clean'`;

/**
 * The visits that wait. One on a record since merged away takes nothing new (migration 0107), so
 * it is left out; an unmerge brings it back.
 */
const WAITING = `
    from encounters e
    join patients p on p.tenant_id = e.tenant_id and p.id = e.patient_id
   where e.status = 'closed' and e.type = 'opd' and p.merged_into_id is null
     and exists (select 1 from patient_documents s
                  where s.tenant_id = e.tenant_id and s.encounter_id = e.id and ${READABLE})
     and not exists (select 1 from encounter_diagnoses g
                      where g.tenant_id = e.tenant_id and g.encounter_id = e.id
                        and g.retracted_at is null)`;

/** The page's rows; the sheets are gathered for these only. */
const pageSql = (after: string, limit: string) => `
  select w.*, coalesce(du.name, '') as doctor_name,
         (select json_agg(json_build_object('documentId', s.id, 'title', s.title)
                          order by s.created_at, s.id)
            from patient_documents s
           where s.tenant_id = w.tenant_id and s.encounter_id = w.encounter_id
             and ${READABLE}) as sheets
    from (select e.tenant_id, e.id as encounter_id, e.ended_at, e.attending_doctor_id,
                 ${stamp('e.ended_at')} as order_at,
                 p.first_name || ' ' || p.last_name as patient_name, p.mrn as patient_mrn
            ${WAITING}${after}
           order by e.ended_at, e.id limit ${limit}) w
    left join doctors d on d.tenant_id = w.tenant_id and d.id = w.attending_doctor_id
    left join users du on du.id = d.user_id
   order by w.ended_at, w.encounter_id`;

interface WaitingRow {
  encounter_id: string;
  ended_at: Date;
  order_at: string;
  patient_name: string;
  patient_mrn: string;
  doctor_name: string;
  sheets: { documentId: string; title: string }[];
}

export const paperDiagnosisRoutes: FastifyPluginAsyncTypebox = async (app) => {
  for (const schema of [
    OpdSheetToType,
    OpdSheetToTypePage,
    DiagnosisKind,
    DiagnosisTranscribe,
    DiagnosisTranscribed,
  ]) {
    app.addSchema(schema);
  }

  /** The permissions over the whole hospital, and the modules that hold the sheet and diagnosis. */
  async function mayType(request: FastifyRequest): Promise<string> {
    const userId = request.session?.userId;
    if (!userId) throw new HttpError(401, 'unauthenticated', 'No session');
    if (PERMISSIONS.some((permission) => request.access.scope(permission) !== 'all')) {
      throw new HttpError(403, 'forbidden', 'Not allowed');
    }
    const policy = await request.access.policy();
    if (policy?.features.clinical !== true || policy.features.documents !== true) {
      throw new HttpError(403, 'feature_disabled', 'The clinical or documents module is off');
    }
    return userId;
  }

  app.get(
    '/records/opd-sheets',
    {
      config: { permissions: [...PERMISSIONS], feature: FEATURE },
      schema: {
        operationId: 'listOpdSheetsToType',
        tags: ['records'],
        description:
          'Closed OPD visits with a scanned OPD sheet that is clean and not retired and no diagnosis that stands, the oldest first (#1308): what is waiting to be typed in. A visit on a record since merged into another is left out. `total` comes with the first page. Open a sheet with its document download link. Needs medicalRecord:transcribe, medicalRecord:read, diagnosis:read and document:read, each with the scope `all`, and the records, clinical and documents feature flags. Reads are audited.',
        querystring: Query,
        response: { 200: ref(OpdSheetToTypePage), ...errors(400, 401, 403, 429) },
      },
    },
    async (request) => {
      await mayType(request);
      const query = request.query as Query;
      const limit = query.limit ?? DEFAULT_PAGE_SIZE;
      let total: number | undefined;
      const params: unknown[] = [];
      let after = '';
      if (query.cursor) {
        const at = decodeCursor(query.cursor, STAMP);
        params.push(at.key, at.id);
        after = ' and (e.ended_at, e.id) > ($1::timestamptz, $2::uuid)';
      } else {
        const counted = await request.txClient.query<{ n: string }>(
          `select count(*) as n ${WAITING}`,
        );
        total = Number(counted.rows[0]?.n ?? 0);
      }
      params.push(limit + 1);
      const { rows } = await request.txClient.query<WaitingRow>(
        pageSql(after, `$${params.length}`),
        params,
      );
      const page = rows.slice(0, limit);
      for (const row of page) request.audit('read', 'encounter', row.encounter_id);
      const last = page[page.length - 1];
      return {
        items: page.map((row) => ({
          encounterId: row.encounter_id,
          patientName: row.patient_name,
          patientMrn: row.patient_mrn,
          closedAt: row.ended_at.toISOString(),
          doctorName: row.doctor_name,
          sheets: row.sheets,
        })),
        nextCursor:
          rows.length > limit && last ? encodeCursor(last.order_at, last.encounter_id) : null,
        ...(total === undefined ? {} : { total }),
      };
    },
  );

  app.post(
    '/records/opd-sheets/:encounterId/diagnoses',
    {
      config: {
        permissions: [...PERMISSIONS],
        feature: FEATURE,
        idempotent: { body: 'none', required: true },
      },
      schema: {
        operationId: 'transcribeDiagnoses',
        tags: ['records'],
        description:
          'Types in the diagnoses of a closed OPD visit from its scanned sheet (#1308). They are added to the visit as text diagnoses with entrySource `paper_transcription`, the sheet read and the caller, and wait in the coding queue for their codes. Append-only: one typed wrongly is retracted by someone with diagnosis:write, and the visit waits again once none stands. All or none. 404 when the visit is not a closed OPD visit of this hospital, 409 `already_recorded` when a diagnosis already stands on it, 409 `patient_merged` when its record was merged into another (such a diagnosis stays on paper), 422 `sheet_not_readable` when the document is not a clean, unretired OPD sheet of this visit. Permissions and feature flags as for the list. The Idempotency-Key header is required: a repeat records nothing and answers with what the caller typed. Audited.',
        params: Type.Object({ encounterId: Type.String({ format: 'uuid' }) }),
        headers: RequiredIdempotencyHeaders,
        body: ref(DiagnosisTranscribe),
        response: {
          201: ref(DiagnosisTranscribed),
          ...errors(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    async (request, reply) => {
      const userId = await mayType(request);
      const { encounterId } = request.params as { encounterId: string };
      const notFound = () => new HttpError(404, 'not_found', 'No such visit to type in');
      if (request.replayOf !== null) {
        const { rows } = await request.txClient.query<{ id: string }>(
          `select id from encounter_diagnoses
            where encounter_id = $1 and entry_source = 'paper_transcription' and recorded_by = $2
              and retracted_at is null
            order by recorded_at, id`,
          [encounterId, userId],
        );
        for (const row of rows) request.audit('read', 'diagnosis', row.id);
        return reply.status(201).send({ encounterId, diagnosisIds: rows.map((row) => row.id) });
      }
      const body = request.body as DiagnosisTranscribe;
      const entries = body.diagnoses.map(({ text, kind }) => {
        const tidied = tidyWithin(text, DIAGNOSIS_TEXT_MAX);
        if (!tidied) throw new HttpError(400, 'validation_failed', 'A diagnosis is blank');
        return { text: tidied, kind };
      });
      const visit = await lockVisitToTranscribe(request.txClient, encounterId);
      if (!visit) throw notFound();
      if (visit.hasDiagnosis) {
        throw new HttpError(409, 'already_recorded', 'The visit already has a diagnosis');
      }
      // Locked, so the sheet is not retired between this check and the insert.
      const sheet = await request.txClient.query(
        `select s.id from patient_documents s
          where s.id = $1 and s.encounter_id = $2 and ${READABLE} for share`,
        [body.documentId, encounterId],
      );
      if (sheet.rowCount !== 1) {
        throw new HttpError(422, 'sheet_not_readable', 'That sheet of this visit cannot be read');
      }
      const diagnosisIds: string[] = [];
      for (const entry of entries) {
        const id = await insertTranscribedDiagnosis(
          request.txClient,
          { encounterId, patientId: visit.patientId, sheetId: body.documentId, ...entry },
          userId,
        );
        request.audit('create', 'diagnosis', id);
        diagnosisIds.push(id);
      }
      return reply.status(201).send({ encounterId, diagnosisIds });
    },
  );
};
