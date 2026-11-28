import type pg from 'pg';
import type { OutsideReasonValue } from '../clinical/index.js';
import type { ImagingModalityValue, ImagingStageValue } from './schemas.js';

/**
 * Radiology's SQL. Every statement runs on the request's own transaction under the app role, so
 * row-level security limits it to the active hospital: no statement here names a tenant. The
 * worklist reads the orders, patients and services it lists; orders are only ever changed
 * through the clinical module's `moveImagingOrder`.
 */

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface StudyRow {
  id: string;
  tenant_id: string;
  order_id: string;
  encounter_id: string;
  patient_id: string;
  modality: ImagingModalityValue;
  scheduled_at: Date | null;
  scheduled_by_name: string | null;
  performed_at: Date | null;
  performed_by_name: string | null;
  version: number;
}

const STUDY_COLUMNS = `st.id, st.tenant_id, st.order_id, st.encounter_id, st.patient_id, st.modality,
  st.scheduled_at, su.name as scheduled_by_name, st.performed_at, pu.name as performed_by_name,
  st.version`;

const STUDY_JOINS = `left join users su on su.id = st.scheduled_by
  left join users pu on pu.id = st.performed_by`;

/** The study of an order, if it has one; `forUpdate` locks it (its order is locked first). */
export async function studyOf(
  client: pg.ClientBase,
  orderId: string,
  { forUpdate = false }: { forUpdate?: boolean } = {},
): Promise<StudyRow | null> {
  if (!UUID.test(orderId)) return null;
  if (forUpdate) {
    await client.query('select 1 from imaging_studies where order_id = $1 for update', [orderId]);
  }
  const { rows } = await client.query<StudyRow>(
    `select ${STUDY_COLUMNS} from imaging_studies st ${STUDY_JOINS} where st.order_id = $1`,
    [orderId],
  );
  return rows[0] ?? null;
}

export async function studiesByIds(
  client: pg.ClientBase,
  ids: readonly string[],
): Promise<Map<string, StudyRow>> {
  const byId = new Map<string, StudyRow>();
  if (ids.length === 0) return byId;
  const { rows } = await client.query<StudyRow>(
    `select ${STUDY_COLUMNS} from imaging_studies st ${STUDY_JOINS} where st.id = any($1::uuid[])`,
    [ids],
  );
  for (const row of rows) byId.set(row.id, row);
  return byId;
}

/** The modality of an imaging service, `other` when it has none. */
export async function modalityOfService(
  client: pg.ClientBase,
  serviceId: string,
): Promise<ImagingModalityValue> {
  const { rows } = await client.query<{ modality: ImagingModalityValue | null }>(
    'select modality from services where id = $1',
    [serviceId],
  );
  return rows[0]?.modality ?? 'other';
}

/**
 * The end of the window a study may be scheduled in: midnight at the hospital after the last of
 * `days` days ahead, so the whole of the last day is open, as the form offers it.
 */
export async function scheduleWindowEnd(client: pg.ClientBase, days: number): Promise<Date> {
  const { rows } = await client.query<{ window_end: Date }>(
    `select ((date_trunc('day', now() at time zone t.timezone) + make_interval(days => $1 + 1))
       at time zone t.timezone) as window_end
     from tenants t where t.id = app_tenant_id()`,
    [days],
  );
  const row = rows[0];
  if (!row) throw new Error('no hospital');
  return row.window_end;
}

export interface NewStudy {
  orderId: string;
  encounterId: string;
  patientId: string;
  serviceId: string;
  modality: ImagingModalityValue;
  scheduledAt: string;
}

export async function insertStudy(
  client: pg.ClientBase,
  study: NewStudy,
  userId: string,
): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `insert into imaging_studies
       (tenant_id, order_id, encounter_id, patient_id, service_id, modality, scheduled_at, scheduled_by)
     values (app_tenant_id(), $1, $2, $3, $4, $5, $6, $7)
     returning id`,
    [
      study.orderId,
      study.encounterId,
      study.patientId,
      study.serviceId,
      study.modality,
      study.scheduledAt,
      userId,
    ],
  );
  const row = rows[0];
  if (!row) throw new Error('study was not created');
  return row.id;
}

export async function scheduleStudy(
  client: pg.ClientBase,
  id: string,
  scheduledAt: string | null,
  userId: string,
): Promise<void> {
  await client.query(
    'update imaging_studies set scheduled_at = $2, scheduled_by = $3 where id = $1',
    [id, scheduledAt, scheduledAt === null ? null : userId],
  );
}

export async function performStudy(client: pg.ClientBase, id: string, userId: string) {
  await client.query(
    'update imaging_studies set performed_at = now(), performed_by = $2 where id = $1',
    [id, userId],
  );
}

export interface WorkItemRow {
  order_id: string;
  tenant_id: string;
  encounter_id: string;
  patient_id: string;
  patient_name: string;
  patient_mrn: string;
  patient_dob: string;
  patient_sex: string;
  service_id: string;
  item_code: string | null;
  item_name: string;
  modality: ImagingModalityValue;
  priority: 'routine' | 'urgent' | 'stat';
  instructions: string | null;
  placed_at: Date;
  ordered_by_name: string;
  order_status: 'placed' | 'accepted' | 'in_progress' | 'completed' | 'cancelled';
  stage: ImagingStageValue;
  study_id: string | null;
  /** The standing mark of an order done outside the hospital (#1265), or none. */
  outside_id?: string | null;
  outside_reason?: OutsideReasonValue | null;
  outside_at?: Date | null;
  outside_by_name?: string | null;
  report_status: 'draft' | 'signed' | null;
  report_signed_at: Date | null;
  report_signed_by_name: string | null;
  rank: number;
  cursor_at: string;
}

interface Cursor {
  r: number;
  a: string;
  i: string;
}

// The sort time in UTC to the microsecond, whatever the session's DateStyle.
const CURSOR_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

const encodeCursor = (row: WorkItemRow) =>
  Buffer.from(
    JSON.stringify({ r: row.rank, a: row.cursor_at, i: row.order_id } satisfies Cursor),
  ).toString('base64url');

/** Null for anything that is not a cursor this module made. */
function decodeCursor(cursor: string): Cursor | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (typeof value !== 'object' || value === null) return null;
    const { r, a, i } = value as Record<string, unknown>;
    if (r !== 0 && r !== 1 && r !== 2 && r !== REPORTED_RANK && r !== OUTSIDE_RANK) return null;
    if (typeof a !== 'string' || !CURSOR_AT.test(a)) return null;
    if (typeof i !== 'string' || !UUID.test(i)) return null;
    return { r, a, i };
  } catch {
    return null;
  }
}

/**
 * The hospital's open imaging orders, each with its study, its stage and its modality (the
 * study's, else the service's as it is now). An order moved in progress before radiology was
 * switched on, with no performed study, counts as performed. To schedule sorts by priority, then
 * the oldest ordered first; scheduled by its slot, the soonest first; performed the longest
 * waiting for its report first. An order marked as done outside the hospital (#1265) is left out.
 * Read through `orders_tenant_imaging_open`.
 */
const WORK_ITEMS = `
  select o.id as order_id, o.tenant_id, o.encounter_id, o.patient_id,
    p.first_name || ' ' || p.last_name as patient_name, p.mrn as patient_mrn,
    p.dob::text as patient_dob, p.gender as patient_sex, o.service_id, o.item_code, o.item_name,
    coalesce(st.modality, sv.modality, 'other') as modality, o.priority, o.instructions,
    o.placed_at, coalesce(u.name, '') as ordered_by_name, o.status as order_status,
    w.stage, st.id as study_id, r.status as report_status, r.signed_at as report_signed_at,
    ru.name as report_signed_by_name,
    case when w.stage = 'to_schedule'
      then case o.priority when 'stat' then 0 when 'urgent' then 1 else 2 end
      else 0 end as rank,
    w.sort_at,
    to_char(w.sort_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at
  from orders o
  join patients p on p.tenant_id = o.tenant_id and p.id = o.patient_id
  join services sv on sv.tenant_id = o.tenant_id and sv.id = o.service_id
  left join users u on u.id = o.ordered_by
  left join imaging_studies st on st.tenant_id = o.tenant_id and st.order_id = o.id
  left join imaging_reports r on r.tenant_id = st.tenant_id and r.study_id = st.id
  left join users ru on ru.id = r.signed_by
  cross join lateral (
    select
      case when st.performed_at is not null or o.status = 'in_progress' then 'performed'
        when st.scheduled_at is not null then 'scheduled'
        else 'to_schedule' end as stage,
      case when st.performed_at is not null or o.status = 'in_progress'
          then coalesce(st.performed_at, o.status_changed_at)
        when st.scheduled_at is not null then st.scheduled_at
        else o.placed_at end as sort_at
  ) w
  where o.type = 'imaging' and o.status not in ('cancelled', 'completed')
    and not exists (
      select from order_outside_marks m
      where m.tenant_id = o.tenant_id and m.order_id = o.id and m.undone_at is null
    )
    and ($1::text is null or o.priority = $1)
    and ($2::text is null or coalesce(st.modality, sv.modality, 'other') = $2)`;

/** The rank in the cursor of the reported stage, which has none of its own. */
const REPORTED_RANK = 3;
/** The same for the stage of the orders done outside. */
const OUTSIDE_RANK = 4;

/**
 * The reported stage: the hospital's signed reports, the newest signed first, read through
 * `imaging_reports_tenant_signed`, with the same columns as `WORK_ITEMS`. A report is signed only
 * for an order radiology moved to completed, so a cancelled one is never here.
 */
const REPORTED_ITEMS = `
  select o.id as order_id, o.tenant_id, o.encounter_id, o.patient_id,
    p.first_name || ' ' || p.last_name as patient_name, p.mrn as patient_mrn,
    p.dob::text as patient_dob, p.gender as patient_sex, o.service_id, o.item_code, o.item_name,
    st.modality, o.priority, o.instructions,
    o.placed_at, coalesce(u.name, '') as ordered_by_name, o.status as order_status,
    'reported' as stage, st.id as study_id, r.status as report_status,
    r.signed_at as report_signed_at, ru.name as report_signed_by_name,
    ${REPORTED_RANK} as rank, r.signed_at as sort_at,
    to_char(r.signed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at
  from imaging_reports r
  join imaging_studies st on st.tenant_id = r.tenant_id and st.id = r.study_id
  join orders o on o.tenant_id = r.tenant_id and o.id = r.order_id
  join patients p on p.tenant_id = o.tenant_id and p.id = o.patient_id
  left join users u on u.id = o.ordered_by
  left join users ru on ru.id = r.signed_by
  where r.status = 'signed'
    and ($1::text is null or o.priority = $1)
    and ($2::text is null or st.modality = $2)`;

/**
 * The stage of the orders marked as done outside the hospital and not cancelled (#1265), the
 * newest marked first, read through `order_outside_marks_tenant_newest`.
 */
const OUTSIDE_ITEMS = `
  select o.id as order_id, o.tenant_id, o.encounter_id, o.patient_id,
    p.first_name || ' ' || p.last_name as patient_name, p.mrn as patient_mrn,
    p.dob::text as patient_dob, p.gender as patient_sex, o.service_id, o.item_code, o.item_name,
    coalesce(st.modality, sv.modality, 'other') as modality, o.priority, o.instructions,
    o.placed_at, coalesce(u.name, '') as ordered_by_name, o.status as order_status,
    'obtained_outside' as stage, st.id as study_id, null as report_status,
    null::timestamptz as report_signed_at, null as report_signed_by_name,
    m.id as outside_id, m.reason as outside_reason, m.marked_at as outside_at,
    coalesce(mu.name, '') as outside_by_name,
    ${OUTSIDE_RANK} as rank, m.marked_at as sort_at,
    to_char(m.marked_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at
  from order_outside_marks m
  join orders o on o.tenant_id = m.tenant_id and o.id = m.order_id
  join patients p on p.tenant_id = o.tenant_id and p.id = o.patient_id
  join services sv on sv.tenant_id = o.tenant_id and sv.id = o.service_id
  left join users u on u.id = o.ordered_by
  left join users mu on mu.id = m.marked_by
  left join imaging_studies st on st.tenant_id = o.tenant_id and st.order_id = o.id
  where m.undone_at is null and o.type = 'imaging' and o.status <> 'cancelled'
    and ($1::text is null or o.priority = $1)
    and ($2::text is null or coalesce(st.modality, sv.modality, 'other') = $2)`;

export interface Worklist {
  rows: WorkItemRow[];
  nextCursor: string | null;
  total?: number;
}

/** One page of the worklist at a stage, with `total` on the first page. Null for a bad cursor. */
export async function listWorklist(
  client: pg.ClientBase,
  filters: {
    stage: ImagingStageValue;
    modality?: string;
    priority?: string;
    cursor?: string;
    limit: number;
  },
): Promise<Worklist | null> {
  const after = filters.cursor === undefined ? undefined : decodeCursor(filters.cursor);
  if (after === null) return null;
  if (filters.stage === 'reported') {
    return listNewestFirst(client, REPORTED_ITEMS, REPORTED_RANK, filters, after);
  }
  if (filters.stage === 'obtained_outside') {
    return listNewestFirst(client, OUTSIDE_ITEMS, OUTSIDE_RANK, filters, after);
  }
  if (after && after.r >= REPORTED_RANK) return null;
  const { rows } = await client.query<WorkItemRow>(
    `select * from (${WORK_ITEMS}) w
     where w.stage = $3
       and ($4::int is null or (w.rank, w.sort_at, w.order_id) > ($4, $5::timestamptz, $6::uuid))
     order by w.rank, w.sort_at, w.order_id
     limit $7`,
    [
      filters.priority ?? null,
      filters.modality ?? null,
      filters.stage,
      after?.r ?? null,
      after?.a ?? null,
      after?.i ?? null,
      filters.limit + 1,
    ],
  );
  const more = rows.length > filters.limit;
  const page = more ? rows.slice(0, filters.limit) : rows;
  const last = page.at(-1);
  const list: Worklist = { rows: page, nextCursor: more && last ? encodeCursor(last) : null };
  if (after === undefined) {
    const counted = await client.query<{ total: number }>(
      `select count(*)::int as total from (${WORK_ITEMS}) w where w.stage = $3`,
      [filters.priority ?? null, filters.modality ?? null, filters.stage],
    );
    list.total = counted.rows[0]?.total ?? 0;
  }
  return list;
}

/** A page of a stage that sorts the newest first: reported, or done outside. */
async function listNewestFirst(
  client: pg.ClientBase,
  items: string,
  rank: number,
  filters: { modality?: string; priority?: string; limit: number },
  after: Cursor | undefined,
): Promise<Worklist | null> {
  if (after && after.r !== rank) return null;
  const { rows } = await client.query<WorkItemRow>(
    `select * from (${items}) w
     where ($3::timestamptz is null or (w.sort_at, w.order_id) < ($3::timestamptz, $4::uuid))
     order by w.sort_at desc, w.order_id desc
     limit $5`,
    [
      filters.priority ?? null,
      filters.modality ?? null,
      after?.a ?? null,
      after?.i ?? null,
      filters.limit + 1,
    ],
  );
  const more = rows.length > filters.limit;
  const page = more ? rows.slice(0, filters.limit) : rows;
  const last = page.at(-1);
  // No total: these stages only grow (reports, and marks never undone), and counting them all on every first page would cost
  // in proportion to the hospital's whole history.
  return { rows: page, nextCursor: more && last ? encodeCursor(last) : null };
}

export interface ReportRow {
  id: string;
  tenant_id: string;
  study_id: string;
  order_id: string;
  encounter_id: string;
  patient_id: string;
  technique: unknown;
  findings: unknown;
  impression: unknown;
  links: unknown;
  template_id: string | null;
  template_version: number | null;
  status: 'draft' | 'signed';
  created_by_name: string | null;
  created_at: Date;
  updated_by_name: string | null;
  updated_at: Date;
  signed_by_name: string | null;
  signed_at: Date | null;
  version: number;
}

export interface AddendumRow {
  id: string;
  body: unknown;
  reason: string;
  signed_by_name: string | null;
  signed_at: Date;
}

/** The report of a study, if it has one; `forUpdate` locks it (its order is locked first). */
export async function reportOf(
  client: pg.ClientBase,
  studyId: string,
  { forUpdate = false }: { forUpdate?: boolean } = {},
): Promise<ReportRow | null> {
  const { rows } = await client.query<ReportRow>(
    `select r.id, r.tenant_id, r.study_id, r.order_id, r.encounter_id, r.patient_id, r.technique,
       r.findings, r.impression, r.links, r.template_id, r.template_version, r.status,
       cu.name as created_by_name, r.created_at, uu.name as updated_by_name, r.updated_at,
       su.name as signed_by_name, r.signed_at, r.version
     from imaging_reports r
     left join users cu on cu.id = r.created_by
     left join users uu on uu.id = r.updated_by
     left join users su on su.id = r.signed_by
     where r.study_id = $1 ${forUpdate ? 'for update of r' : ''}`,
    [studyId],
  );
  return rows[0] ?? null;
}

/** A report's addenda, the oldest first. */
export async function addendaOf(client: pg.ClientBase, reportId: string): Promise<AddendumRow[]> {
  const { rows } = await client.query<AddendumRow>(
    `select a.id, a.body, a.reason, u.name as signed_by_name, a.signed_at
     from imaging_report_addenda a left join users u on u.id = a.signed_by
     where a.report_id = $1 order by a.signed_at, a.id`,
    [reportId],
  );
  return rows;
}

/** The most signed reports one encounter's panel gives. */
export const ENCOUNTER_REPORTS_MAX = 100;

export interface EncounterReportRow extends ReportRow {
  item_name: string;
}

/**
 * The signed reports of an encounter's imaging orders, the newest signed first. A draft is never
 * selected: it does not leave radiology.
 */
export async function signedReportsOfEncounter(
  client: pg.ClientBase,
  encounterId: string,
): Promise<EncounterReportRow[]> {
  if (!UUID.test(encounterId)) return [];
  const { rows } = await client.query<EncounterReportRow>(
    `select r.id, r.tenant_id, r.study_id, r.order_id, r.encounter_id, r.patient_id, r.technique,
       r.findings, r.impression, r.links, r.template_id, r.template_version, r.status,
       cu.name as created_by_name, r.created_at, uu.name as updated_by_name, r.updated_at,
       su.name as signed_by_name, r.signed_at, r.version, o.item_name
     from imaging_reports r
     join orders o on o.id = r.order_id and o.type = 'imaging'
     left join users cu on cu.id = r.created_by
     left join users uu on uu.id = r.updated_by
     left join users su on su.id = r.signed_by
     where r.encounter_id = $1 and r.status = 'signed'
     order by r.signed_at desc, r.id desc
     limit ${ENCOUNTER_REPORTS_MAX}`,
    [encounterId],
  );
  return rows;
}

/** The addenda of several reports, the oldest first, each with the report it belongs to. */
export async function addendaOfReports(
  client: pg.ClientBase,
  reportIds: readonly string[],
): Promise<(AddendumRow & { report_id: string })[]> {
  if (reportIds.length === 0) return [];
  const { rows } = await client.query<AddendumRow & { report_id: string }>(
    `select a.id, a.report_id, a.body, a.reason, u.name as signed_by_name, a.signed_at
     from imaging_report_addenda a left join users u on u.id = a.signed_by
     where a.report_id = any($1::uuid[]) order by a.signed_at, a.id`,
    [reportIds],
  );
  return rows;
}

export interface ReportText {
  technique: unknown;
  findings: unknown;
  impression: unknown;
  links: unknown;
  templateId: string | null;
  templateVersion: number | null;
}

export async function insertReport(
  client: pg.ClientBase,
  study: { id: string; orderId: string; encounterId: string; patientId: string },
  text: ReportText,
  userId: string,
): Promise<void> {
  await client.query(
    `insert into imaging_reports
       (tenant_id, study_id, order_id, encounter_id, patient_id, technique, findings, impression,
        links, template_id, template_version, created_by, updated_by)
     values (app_tenant_id(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)`,
    [
      study.id,
      study.orderId,
      study.encounterId,
      study.patientId,
      JSON.stringify(text.technique),
      JSON.stringify(text.findings),
      JSON.stringify(text.impression),
      JSON.stringify(text.links),
      text.templateId,
      text.templateVersion,
      userId,
    ],
  );
}

export async function updateReport(
  client: pg.ClientBase,
  id: string,
  text: ReportText,
  userId: string,
): Promise<void> {
  await client.query(
    `update imaging_reports set technique = $2, findings = $3, impression = $4, links = $5,
       template_id = $6, template_version = $7, updated_by = $8
     where id = $1`,
    [
      id,
      JSON.stringify(text.technique),
      JSON.stringify(text.findings),
      JSON.stringify(text.impression),
      JSON.stringify(text.links),
      text.templateId,
      text.templateVersion,
      userId,
    ],
  );
}

export async function signReport(client: pg.ClientBase, id: string, userId: string) {
  await client.query(
    `update imaging_reports set status = 'signed', signed_at = now(), signed_by = $2,
       updated_by = $2
     where id = $1`,
    [id, userId],
  );
}

export async function insertAddendum(
  client: pg.ClientBase,
  reportId: string,
  body: unknown,
  reason: string,
  userId: string,
): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `insert into imaging_report_addenda (tenant_id, report_id, body, reason, signed_by)
     values (app_tenant_id(), $1, $2, $3, $4) returning id`,
    [reportId, JSON.stringify(body), reason, userId],
  );
  const row = rows[0];
  if (!row) throw new Error('addendum was not created');
  return row.id;
}
