import type { components } from '@mediflow/contract';
import { http, HttpResponse } from 'msw';
import { isEmptyRichText, sanitizeRichText } from '@/shared/ui/rich-text';
import { PLAIN_LINES, PLAIN_TEXT } from '@/shared/utils/text';
import { todayIn } from '@/shared/utils/timezone';
import { currentPolicy, currentSession, mockTenantTimezone, onMockReset, TENANT_IDS } from '../db';
import { authorize, error } from '../respond';
import { bookMockAppointment, mockAppointment } from './appointments';
import { mockCode } from './codes';
import { mockDepartment } from './departments';
import { mockCredentials, mockDoctor, mockDoctorOfUser } from './doctors';
import { mockDrug } from './drugs';
import { mockOrderableLabTest } from './lab-tests';
import { mockPatient } from './patients';
import { mockQueueToken } from './queue';
import { mockVisitSheets, retireMockDocument, setMockOrderForReport } from './documents';
import { mockOrderableService } from './services';

type Encounter = components['schemas']['Encounter'];
type EncounterPage = components['schemas']['EncounterPage'];
type ClinicalNote = components['schemas']['ClinicalNote'];
type ClinicalNotePage = components['schemas']['ClinicalNotePage'];
type Diagnosis = components['schemas']['Diagnosis'];
type DiagnosisPage = components['schemas']['DiagnosisPage'];
type Order = components['schemas']['Order'];
type Prescription = components['schemas']['Prescription'];
type PrescriptionPage = components['schemas']['PrescriptionPage'];
type MedicationRoute = components['schemas']['MedicationRoute'];
type OrderPage = components['schemas']['OrderPage'];
type Referral = components['schemas']['Referral'];
type ReferralPage = components['schemas']['ReferralPage'];
type FollowUp = components['schemas']['FollowUp'];
type FollowUpPage = components['schemas']['FollowUpPage'];
type PaperVisit = components['schemas']['PaperVisit'];

/** A follow-up as the mock keeps it: its state is read from its appointment, as the API does. */
interface StoredFollowUp {
  id: string;
  tenantId: string;
  encounterId: string;
  patientId: string;
  doctorId: string;
  dueOn: string;
  note?: string;
  appointmentId?: string;
  createdAt: string;
  createdByName: string;
  bookedAt?: string;
  cancelledAt?: string;
  cancelReason?: string;
  version: number;
}

const ORDER_TYPES: readonly Order['type'][] = ['lab', 'imaging', 'procedure', 'medication', 'diet'];
const PRIORITIES: readonly Order['priority'][] = ['routine', 'urgent', 'stat'];

const FEATURE_FLAG = 'clinical';
const REASON_MAX = 200;
const TEXT_MAX = 300;
const LINES_MAX = 30;
const DOSE_MAX = 50;
const INSTRUCTIONS_MAX = 500;
const ADVICE_MAX = 1000;
const ROUTES: readonly MedicationRoute[] = [
  'oral',
  'sublingual',
  'topical',
  'inhaled',
  'nasal',
  'eye',
  'ear',
  'rectal',
  'vaginal',
  'intramuscular',
  'intravenous',
  'subcutaneous',
  'other',
];

/** What the mock keeps of a prescription: its lines are the medication orders naming it. */
type StoredPrescription = Omit<Prescription, 'lines' | 'replacedById'>;

/**
 * What the mock keeps of an encounter: ids, never names. The patient, doctor and department are
 * looked up when it answers, as the API joins them.
 */
interface StoredEncounter {
  id: string;
  tenantId: string;
  patientId: string;
  type?: Encounter['type'];
  status: Encounter['status'];
  appointmentId?: string;
  queueTokenId?: string;
  doctorId: string;
  openedAt: string;
  openedByName: string;
  endedAt?: string;
  endedByName?: string;
  cancelReason?: string;
  /** Opened from the paper OPD sheet (#1202). */
  openedFromPaper?: boolean;
  version: number;
}

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const doc = (text: string) => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
});

/**
 * At the hospital, an open consultation of `pth_00001` (the patient triage has readings and a
 * penicillin allergy for) with `doc_h_01`, with a signed note and a provisional diagnosis, and a
 * closed one of `pth_00002` from yesterday; at the clinic, an open one of `ptc_00001`. The open
 * one at the hospital has a prescription of paracetamol and cetirizine.
 */
function seed() {
  const hospital = TENANT_IDS.hospital;
  const clinic = TENANT_IDS.clinic;
  const encounters: StoredEncounter[] = [
    {
      id: 'enc_h_1',
      tenantId: hospital,
      patientId: 'pth_00001',
      status: 'open',
      doctorId: 'doc_h_01',
      openedAt: minutesAgo(30),
      openedByName: 'Sample Admin',
      version: 1,
    },
    {
      id: 'enc_h_2',
      tenantId: hospital,
      patientId: 'pth_00002',
      status: 'closed',
      doctorId: 'doc_h_02',
      openedAt: minutesAgo(26 * 60),
      openedByName: 'Sample Admin',
      endedAt: minutesAgo(25 * 60),
      endedByName: 'Sample Admin',
      version: 2,
    },
    {
      id: 'enc_c_1',
      tenantId: clinic,
      patientId: 'ptc_00001',
      status: 'open',
      doctorId: 'doc_c_01',
      openedAt: minutesAgo(10),
      openedByName: 'Sample Doctor',
      version: 1,
    },
  ];
  const author = mockDoctor(hospital, 'doc_h_01');
  const notes: ClinicalNote[] = [
    {
      id: 'note_h_1',
      tenantId: hospital,
      encounterId: 'enc_h_1',
      patientId: 'pth_00001',
      status: 'signed',
      body: doc('Cough for a week, no fever. Chest clear on examination.'),
      authorId: author?.userId ?? 'user_doc_h_01',
      authorName: author?.name ?? 'Doctor',
      createdAt: minutesAgo(25),
      updatedAt: minutesAgo(20),
      signedAt: minutesAgo(20),
      version: 2,
    },
  ];
  const diagnoses: Diagnosis[] = [
    {
      id: 'dx_h_1',
      tenantId: hospital,
      encounterId: 'enc_h_1',
      patientId: 'pth_00001',
      codeId: 'icd10_j069',
      code: 'J06.9',
      codeTitle: mockCode('icd10_j069')?.title ?? 'Acute upper respiratory infection, unspecified',
      kind: 'provisional',
      recordedAt: minutesAgo(19),
      recordedByName: author?.name ?? 'Doctor',
      entrySource: 'direct',
    },
  ];
  const prescribedAt = minutesAgo(15);
  const prescriber = {
    id: author?.userId ?? 'user_doc_h_01',
    name: author?.name ?? 'Doctor',
  };
  const prescriptions: StoredPrescription[] = [
    {
      id: 'rx_h_1',
      tenantId: hospital,
      encounterId: 'enc_h_1',
      patientId: 'pth_00001',
      prescribedAt,
      prescribedById: prescriber.id,
      prescribedByName: prescriber.name,
      advice: 'Drink plenty of fluids.\nCome back if the fever rises.',
    },
  ];
  const line = (id: string, lineNumber: number, rest: Partial<Order>): Order => ({
    id,
    tenantId: hospital,
    encounterId: 'enc_h_1',
    patientId: 'pth_00001',
    type: 'medication',
    prescriptionId: 'rx_h_1',
    lineNumber,
    status: 'placed',
    priority: 'routine',
    route: 'oral',
    placedAt: prescribedAt,
    orderedById: prescriber.id,
    orderedByName: prescriber.name,
    version: 1,
    ...rest,
  });
  const orders: Order[] = [
    line('ord_h_1', 1, {
      drugId: 'drg_h_2573',
      itemName: 'Paracetamol 500 mg (ParaCare)',
      dose: '1 tablet',
      frequency: '1-0-1',
      durationDays: 3,
      quantity: 6,
      instructions: 'After food',
    }),
    line('ord_h_2', 2, {
      drugId: 'drg_h_0805',
      itemName: 'Cetirizine 10 mg (CetiCare)',
      dose: '1 tablet',
      frequency: '0-0-1',
      durationDays: 5,
      quantity: 5,
    }),
    // A lab order placed at the start of the visit (#82).
    {
      id: 'ord_h_lab_1',
      tenantId: hospital,
      encounterId: 'enc_h_1',
      patientId: 'pth_00001',
      type: 'lab',
      labTestId: 'lab_h_cbc',
      itemCode: 'CBC',
      itemName: 'Complete blood count',
      status: 'placed',
      priority: 'routine',
      instructions: 'Fasting not needed',
      placedAt: prescribedAt,
      orderedById: prescriber.id,
      orderedByName: prescriber.name,
      version: 1,
    },
    // An imaging study ordered with the blood count (#87).
    {
      id: 'ord_h_img_1',
      tenantId: hospital,
      encounterId: 'enc_h_1',
      patientId: 'pth_00001',
      type: 'imaging',
      serviceId: 'svc_h_24',
      itemCode: 'IMG-001',
      itemName: 'Chest X-ray',
      status: 'placed',
      priority: 'urgent',
      instructions: 'PA view. Cough for three weeks.',
      placedAt: prescribedAt,
      orderedById: prescriber.id,
      orderedByName: prescriber.name,
      version: 1,
    },
    // A lab order of yesterday's closed visit, not started yet: it can still be cancelled.
    {
      id: 'ord_h_lab_2',
      tenantId: hospital,
      encounterId: 'enc_h_2',
      patientId: 'pth_00002',
      type: 'lab',
      labTestId: 'lab_h_hb',
      itemCode: 'HB',
      itemName: 'Haemoglobin',
      status: 'placed',
      priority: 'routine',
      placedAt: minutesAgo(25 * 60 + 30),
      orderedById: prescriber.id,
      orderedByName: prescriber.name,
      version: 1,
    },
  ];
  /** What was printed (#89), as the audit log keeps it: the entity and its id. */
  const prints: MockPrint[] = [];
  const referrals: Referral[] = [];
  // Yesterday's visit asked the patient back tomorrow, not booked yet (#88).
  const followUps: StoredFollowUp[] = [
    {
      id: 'fu_h_1',
      tenantId: hospital,
      encounterId: 'enc_h_2',
      patientId: 'pth_00002',
      doctorId: 'doc_h_02',
      dueOn: todayIn(mockTenantTimezone(hospital), new Date(Date.now() + 86_400_000)),
      note: 'With the haemoglobin result',
      createdAt: minutesAgo(25 * 60),
      createdByName: prescriber.name,
      version: 1,
    },
  ];
  return { encounters, notes, diagnoses, prescriptions, orders, prints, referrals, followUps };
}

/** A print the API would record in the audit log (#89). */
export interface MockPrint {
  tenantId: string;
  entity: 'encounter' | 'prescription' | 'queue_token';
  id: string;
  userId: string;
}

let state = seed();
let counter = 0;
/** Requests already answered, by tenant, user and idempotency key, as the API keeps them. */
let answered = new Map<string, { body: string; status: number; id: string }>();

onMockReset(() => {
  state = seed();
  counter = 0;
  answered = new Map();
});

const nextId = (prefix: string) => `${prefix}_mock_${++counter}`;
const now = () => new Date().toISOString();
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const reasonOf = (value: unknown) =>
  typeof value === 'string' &&
  value.trim().length > 0 &&
  value.trim().length <= REASON_MAX &&
  PLAIN_TEXT.test(value)
    ? value.trim()
    : null;

function caller() {
  const user = currentSession()?.user;
  return { id: user?.id ?? '', name: user?.name ?? '' };
}

/** Whether the caller reaches the encounter with the scope they hold the permission with. */
function inScope(encounter: StoredEncounter, permission: string): boolean {
  const grant = currentPolicy()?.permissions.find((each) => each.permission === permission);
  if (!grant) return false;
  if (!grant.scope || grant.scope === 'all') return true;
  const doctor = mockDoctor(encounter.tenantId, encounter.doctorId);
  if (grant.scope === 'own') return doctor?.userId === caller().id;
  // `department`: the departments of the caller's own doctor profile.
  const own = mockDoctorOfUser(encounter.tenantId, caller().id);
  return own !== undefined && doctor?.departmentId === own.departmentId;
}

function viewOf(stored: StoredEncounter): Encounter {
  const patient = mockPatient(stored.tenantId, stored.patientId);
  const doctor = mockDoctor(stored.tenantId, stored.doctorId);
  return {
    id: stored.id,
    tenantId: stored.tenantId,
    patientId: stored.patientId,
    patientName: patient?.name ?? '',
    patientMrn: patient?.mrn ?? '',
    type: stored.type ?? 'opd',
    status: stored.status,
    ...(stored.appointmentId ? { appointmentId: stored.appointmentId } : {}),
    ...(stored.queueTokenId ? { queueTokenId: stored.queueTokenId } : {}),
    attendingDoctorId: stored.doctorId,
    ...(doctor ? { attendingDoctorName: doctor.name } : {}),
    ...(doctor
      ? {
          attendingDoctorCredentials: mockCredentials(stored.tenantId, {
            doctorId: stored.doctorId,
          }),
        }
      : {}),
    ...(doctor ? { departmentId: doctor.departmentId, departmentName: doctor.departmentName } : {}),
    openedAt: stored.openedAt,
    openedByName: stored.openedByName,
    ...(stored.endedAt ? { endedAt: stored.endedAt, endedByName: stored.endedByName } : {}),
    ...(stored.cancelReason ? { cancelReason: stored.cancelReason } : {}),
    version: stored.version,
  };
}

const notFound = () => error(404, 'encounter_not_found', 'Encounter not found');
const notPrintable = () => error(409, 'not_printable', 'Replaced or cancelled: not printed');

/** The encounter of this hospital the caller reaches with the permission, or null. */
function encounterFor(tenantId: string, id: string, permission: string) {
  const found = state.encounters.find((each) => each.id === id && each.tenantId === tenantId);
  return found && inScope(found, permission) ? found : null;
}

function page<T extends { id: string }>(items: T[], request: Request, withTotal = true) {
  const query = new URL(request.url).searchParams;
  const limit = Number(query.get('limit') ?? 25);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    return { refused: error(400, 'validation_failed', 'Bad limit') };
  }
  const cursor = query.get('cursor');
  const first = cursor ? items.findIndex((each) => each.id === cursor) : 0;
  if (first < 0) return { refused: error(400, 'invalid_cursor', 'Unknown cursor') };
  const next = items[first + limit];
  return {
    page: {
      items: items.slice(first, first + limit),
      nextCursor: next ? next.id : null,
      ...(cursor || !withTotal ? {} : { total: items.length }),
    },
  };
}

/**
 * The idempotency key of a POST: required, kept per hospital and user. A repeat with the same
 * body answers again with what is true now; the same key with another body is refused.
 */
async function idempotent(
  request: Request,
  tenantId: string,
): Promise<
  { refused: Response } | { body: unknown; keyOf: string; replay?: { status: number; id: string } }
> {
  const key = request.headers.get('Idempotency-Key');
  if (!key) return { refused: error(400, 'validation_failed', 'Idempotency-Key is required') };
  const body: unknown = await request.json().catch(() => null);
  const keyOf = `${tenantId}:${caller().id}:${new URL(request.url).pathname}:${key}`;
  const replay = answered.get(keyOf);
  if (replay) {
    if (replay.body !== JSON.stringify(body)) {
      return {
        refused: error(422, 'idempotency_key_reuse', 'This key was used for a different request'),
      };
    }
    return { body, keyOf, replay };
  }
  return { body, keyOf };
}

const remember = (keyOf: string, body: unknown, status: number, id: string) =>
  answered.set(keyOf, { body: JSON.stringify(body), status, id });

/** A note the caller may see: signed, or their own draft. */
const visibleNote = (note: ClinicalNote) =>
  note.status === 'signed' || note.authorId === caller().id;

function noteFor(tenantId: string, id: string, permission: string) {
  const note = state.notes.find((each) => each.id === id && each.tenantId === tenantId);
  if (!note || !visibleNote(note) || !encounterFor(tenantId, note.encounterId, permission))
    return null;
  return note;
}
/** A prescription as the API answers: its lines in place, and the one that replaced it. */
function prescriptionView(stored: StoredPrescription): Prescription {
  const replacement = state.prescriptions.find((each) => each.replacesId === stored.id);
  const credentials = mockCredentials(stored.tenantId, { userId: stored.prescribedById });
  return {
    ...stored,
    ...(credentials ? { prescribedByCredentials: credentials } : {}),
    ...(replacement ? { replacedById: replacement.id } : {}),
    lines: state.orders
      .filter((order) => order.prescriptionId === stored.id)
      .sort((a, b) => (a.lineNumber ?? 0) - (b.lineNumber ?? 0)),
  };
}

const prescriptionNotFound = () => error(404, 'prescription_not_found', 'Prescription not found');

/** Plain text within a limit, trimmed; undefined when absent and null when refused. */
function plainOf(value: unknown, max: number, pattern = PLAIN_TEXT) {
  if (value === undefined) return undefined;
  return typeof value === 'string' &&
    value.trim() !== '' &&
    value.trim().length <= max &&
    pattern.test(value)
    ? value.trim()
    : null;
}

/** A whole number within the limits; undefined when absent and null when refused. */
function countOf(value: unknown, max: number) {
  if (value === undefined) return undefined;
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max
    ? value
    : null;
}

/** One line of a prescription as the API checks it, or null. */
function lineOf(value: unknown) {
  if (!isObject(value) || typeof value.drugId !== 'string') return null;
  const dose = plainOf(value.dose, DOSE_MAX);
  const frequency = plainOf(value.frequency, DOSE_MAX);
  const route = ROUTES.find((each) => each === value.route);
  const durationDays = countOf(value.durationDays, 365);
  const quantity = countOf(value.quantity, 10_000);
  const instructions = plainOf(value.instructions, INSTRUCTIONS_MAX, PLAIN_LINES);
  if (!dose || !frequency || !route) return null;
  if (durationDays === null || quantity === null || instructions === null) return null;
  return { drugId: value.drugId, dose, frequency, route, durationDays, quantity, instructions };
}

/** How the API names a medicine on an order: generic name, strength and brand. */
const itemNameOf = (drug: { genericName: string; strength?: string; brandName?: string }) =>
  [drug.genericName, drug.strength].filter(Boolean).join(' ') +
  (drug.brandName ? ` (${drug.brandName})` : '');

const noteNotFound = () => error(404, 'note_not_found', 'Note not found');
const notOpen = () => error(409, 'encounter_not_open', 'The encounter is not open');

/** A document the API would take: the app's rich text, not empty. */
function documentOf(value: unknown) {
  if (!isObject(value)) return null;
  const document = sanitizeRichText(value);
  return isEmptyRichText(document) ? null : document;
}

// ----- Referrals and follow-ups (#88) ----------------------------------------------------------

const referralNotFound = () => error(404, 'referral_not_found', 'Referral not found');
const followUpNotFound = () => error(404, 'follow_up_not_found', 'Follow-up not found');
const URGENCIES: readonly Referral['urgency'][] = ['routine', 'urgent'];
const DAY = /^\d{4}-\d{2}-\d{2}$/;

function shiftDay(day: string, by: number) {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + by);
  return date.toISOString().slice(0, 10);
}

/** Its state, read from its appointment: due again when that was cancelled or missed. */
function followUpView(stored: StoredFollowUp): FollowUp {
  const patient = mockPatient(stored.tenantId, stored.patientId);
  const doctor = mockDoctor(stored.tenantId, stored.doctorId);
  const appointment = stored.appointmentId
    ? mockAppointment(stored.tenantId, stored.appointmentId)
    : undefined;
  const followUpState: FollowUp['state'] = stored.cancelledAt
    ? 'cancelled'
    : appointment?.status === 'scheduled'
      ? 'booked'
      : appointment?.status === 'completed'
        ? 'attended'
        : 'due';
  return {
    ...stored,
    patientName: patient?.name ?? '',
    patientMrn: patient?.mrn ?? '',
    doctorName: doctor?.name ?? '',
    state: followUpState,
    ...(appointment ? { appointmentStartsAt: appointment.startsAt } : {}),
  };
}

/** The follow-up of this hospital, in an encounter the caller reaches with followUp:read. */
function followUpFor(tenantId: string, id: string) {
  const found = state.followUps.find((each) => each.id === id && each.tenantId === tenantId);
  return found && encounterFor(tenantId, found.encounterId, 'followUp:read') ? found : null;
}

const bySoonest = (a: FollowUp, b: FollowUp) =>
  a.dueOn.localeCompare(b.dueOn) || a.id.localeCompare(b.id);

function referralHandlers() {
  return [
    http.get('*/api/encounters/:encounterId/referrals', ({ request, params }) => {
      const access = authorize(request, { permission: 'referral:read', featureFlag: FEATURE_FLAG });
      if ('denied' in access) return access.denied;
      const found = encounterFor(access.tenantId, String(params.encounterId), 'referral:read');
      if (!found) return notFound();
      const shown = state.referrals
        .filter((each) => each.encounterId === found.id)
        .sort((a, b) => a.referredAt.localeCompare(b.referredAt) || a.id.localeCompare(b.id));
      const result = page(shown, request);
      return 'refused' in result ? result.refused : HttpResponse.json<ReferralPage>(result.page);
    }),

    http.post('*/api/encounters/:encounterId/referrals', async ({ request, params }) => {
      const access = authorize(request, {
        permission: 'referral:create',
        featureFlag: FEATURE_FLAG,
      });
      if ('denied' in access) return access.denied;
      if (!currentPolicy()?.permissions.some((grant) => grant.permission === 'referral:read')) {
        return error(403, 'permission_denied', 'referral:read is needed');
      }
      const { tenantId } = access;
      const sent = await idempotent(request, tenantId);
      if ('refused' in sent) return sent.refused;
      const found = encounterFor(tenantId, String(params.encounterId), 'referral:create');
      if (!found) return notFound();
      if (sent.replay) {
        const again = state.referrals.find((each) => each.id === sent.replay?.id);
        return again ? HttpResponse.json<Referral>(again, { status: 201 }) : referralNotFound();
      }
      const body = sent.body;
      const reason = isObject(body) ? plainOf(body.reason, 1000, PLAIN_LINES) : null;
      const urgency = isObject(body) ? URGENCIES.find((each) => each === body.urgency) : undefined;
      if (!isObject(body) || !reason || !urgency) {
        return error(400, 'validation_failed', 'The request is not valid');
      }
      const departmentId = typeof body.departmentId === 'string' ? body.departmentId : undefined;
      const doctorId = typeof body.doctorId === 'string' ? body.doctorId : undefined;
      if (!departmentId && !doctorId) {
        return error(400, 'validation_failed', 'A department or a doctor is needed');
      }
      if (found.status !== 'open') return notOpen();
      const doctor = doctorId ? mockDoctor(tenantId, doctorId) : undefined;
      if (doctorId && !doctor?.active) return error(422, 'unknown_doctor', 'No such doctor');
      const department = mockDepartment(tenantId, departmentId ?? doctor?.departmentId ?? '');
      if (!department || department.archived) {
        return error(422, 'unknown_department', 'No such department');
      }
      if (doctor && doctor.departmentId !== department.id) {
        return error(422, 'doctor_not_in_department', 'The doctor is of another department');
      }
      const referral: Referral = {
        id: nextId('ref'),
        tenantId,
        encounterId: found.id,
        patientId: found.patientId,
        departmentId: department.id,
        departmentName: department.name,
        ...(doctor ? { doctorId: doctor.id, doctorName: doctor.name } : {}),
        urgency,
        reason,
        referredAt: now(),
        referredByName: caller().name,
      };
      state.referrals.push(referral);
      remember(sent.keyOf, body, 201, referral.id);
      return HttpResponse.json<Referral>(referral, { status: 201 });
    }),

    http.post('*/api/referrals/:referralId/cancel', async ({ request, params }) => {
      const access = authorize(request, {
        permission: 'referral:create',
        featureFlag: FEATURE_FLAG,
      });
      if ('denied' in access) return access.denied;
      if (!currentPolicy()?.permissions.some((grant) => grant.permission === 'referral:read')) {
        return error(403, 'permission_denied', 'referral:read is needed');
      }
      const { tenantId } = access;
      const sent = await idempotent(request, tenantId);
      if ('refused' in sent) return sent.refused;
      const referral = state.referrals.find(
        (each) => each.id === String(params.referralId) && each.tenantId === tenantId,
      );
      if (!referral || !encounterFor(tenantId, referral.encounterId, 'referral:create')) {
        return referralNotFound();
      }
      if (sent.replay) return HttpResponse.json<Referral>(referral);
      const reason = isObject(sent.body) ? reasonOf(sent.body.reason) : null;
      if (!reason) return error(400, 'validation_failed', 'A reason is required');
      if (referral.cancelledAt) return error(409, 'already_cancelled', 'Already cancelled');
      referral.cancelledAt = now();
      referral.cancelledByName = caller().name;
      referral.cancelReason = reason;
      remember(sent.keyOf, sent.body, 200, referral.id);
      return HttpResponse.json<Referral>(referral);
    }),
  ];
}

function followUpHandlers() {
  return [
    http.get('*/api/follow-ups', ({ request }) => {
      const access = authorize(request, { permission: 'followUp:read', featureFlag: FEATURE_FLAG });
      if ('denied' in access) return access.denied;
      const query = new URL(request.url).searchParams;
      const wanted = query.get('state');
      const dueFrom = query.get('dueFrom');
      const dueTo = query.get('dueTo');
      const doctorId = query.get('doctorId');
      const shown = state.followUps
        .filter((each) => each.tenantId === access.tenantId)
        .filter((each) => encounterFor(access.tenantId, each.encounterId, 'followUp:read'))
        .filter((each) => !dueFrom || each.dueOn >= dueFrom)
        .filter((each) => !dueTo || each.dueOn <= dueTo)
        .filter((each) => !doctorId || each.doctorId === doctorId)
        .map(followUpView)
        .filter((each) => !wanted || each.state === wanted)
        .sort(bySoonest);
      const result = page(shown, request);
      return 'refused' in result ? result.refused : HttpResponse.json<FollowUpPage>(result.page);
    }),

    http.get('*/api/encounters/:encounterId/follow-ups', ({ request, params }) => {
      const access = authorize(request, { permission: 'followUp:read', featureFlag: FEATURE_FLAG });
      if ('denied' in access) return access.denied;
      const found = encounterFor(access.tenantId, String(params.encounterId), 'followUp:read');
      if (!found) return notFound();
      const shown = state.followUps
        .filter((each) => each.encounterId === found.id)
        .map(followUpView)
        .sort(bySoonest);
      const result = page(shown, request);
      return 'refused' in result ? result.refused : HttpResponse.json<FollowUpPage>(result.page);
    }),

    http.post('*/api/encounters/:encounterId/follow-ups', async ({ request, params }) => {
      const access = authorize(request, {
        permission: 'followUp:create',
        featureFlag: FEATURE_FLAG,
      });
      if ('denied' in access) return access.denied;
      if (!currentPolicy()?.permissions.some((grant) => grant.permission === 'followUp:read')) {
        return error(403, 'permission_denied', 'followUp:read is needed');
      }
      const { tenantId } = access;
      const sent = await idempotent(request, tenantId);
      if ('refused' in sent) return sent.refused;
      const found = encounterFor(tenantId, String(params.encounterId), 'followUp:create');
      if (!found) return notFound();
      if (sent.replay) {
        const again = followUpFor(tenantId, sent.replay.id);
        return again
          ? HttpResponse.json<FollowUp>(followUpView(again), { status: 201 })
          : followUpNotFound();
      }
      const body = sent.body;
      const note = isObject(body) ? plainOf(body.note, 500, PLAIN_LINES) : null;
      if (
        !isObject(body) ||
        typeof body.dueOn !== 'string' ||
        !DAY.test(body.dueOn) ||
        note === null
      ) {
        return error(400, 'validation_failed', 'The request is not valid');
      }
      if (found.status !== 'open') return notOpen();
      const doctorId = typeof body.doctorId === 'string' ? body.doctorId : found.doctorId;
      if (!mockDoctor(tenantId, doctorId)?.active) {
        return error(422, 'unknown_doctor', 'No such doctor');
      }
      const today = todayIn(mockTenantTimezone(tenantId));
      if (body.dueOn < today || body.dueOn > shiftDay(today, 366)) {
        return error(422, 'outside_window', 'Not a day from today to a year ahead');
      }
      if (state.followUps.some((each) => each.encounterId === found.id && !each.cancelledAt)) {
        return error(409, 'follow_up_exists', 'The encounter has a follow-up');
      }
      const stored: StoredFollowUp = {
        id: nextId('fu'),
        tenantId,
        encounterId: found.id,
        patientId: found.patientId,
        doctorId,
        dueOn: body.dueOn,
        ...(note ? { note } : {}),
        createdAt: now(),
        createdByName: caller().name,
        version: 1,
      };
      state.followUps.push(stored);
      remember(sent.keyOf, body, 201, stored.id);
      return HttpResponse.json<FollowUp>(followUpView(stored), { status: 201 });
    }),

    http.post('*/api/follow-ups/:followUpId/book', async ({ request, params }) => {
      const access = authorize(request, { permission: 'followUp:read', featureFlag: FEATURE_FLAG });
      if ('denied' in access) return access.denied;
      const { tenantId } = access;
      const policy = currentPolicy();
      if (!policy?.permissions.some((grant) => grant.permission === 'appointment:create')) {
        return error(403, 'permission_denied', 'appointment:create is needed');
      }
      if (policy.features.appointments !== true) {
        return error(403, 'feature_disabled', 'Appointments are switched off');
      }
      const sent = await idempotent(request, tenantId);
      if ('refused' in sent) return sent.refused;
      const stored = followUpFor(tenantId, String(params.followUpId));
      if (!stored) return followUpNotFound();
      if (sent.replay) return HttpResponse.json<FollowUp>(followUpView(stored));
      const body = sent.body;
      if (
        !isObject(body) ||
        typeof body.startsAt !== 'string' ||
        typeof body.version !== 'number'
      ) {
        return error(400, 'validation_failed', 'The request is not valid');
      }
      if (body.version !== stored.version) return error(409, 'conflict', 'Changed meanwhile');
      const view = followUpView(stored);
      if (view.state !== 'due') return error(409, 'invalid_transition', `It is ${view.state}`);
      const made = bookMockAppointment(tenantId, {
        patientId: stored.patientId,
        doctorId: typeof body.doctorId === 'string' ? body.doctorId : stored.doctorId,
        startsAt: body.startsAt,
      });
      if ('refused' in made) return made.refused;
      stored.appointmentId = made.appointment.id;
      stored.bookedAt = now();
      stored.version += 1;
      remember(sent.keyOf, body, 200, stored.id);
      return HttpResponse.json<FollowUp>(followUpView(stored));
    }),

    http.post('*/api/follow-ups/:followUpId/cancel', async ({ request, params }) => {
      const access = authorize(request, {
        permission: 'followUp:create',
        featureFlag: FEATURE_FLAG,
      });
      if ('denied' in access) return access.denied;
      if (!currentPolicy()?.permissions.some((grant) => grant.permission === 'followUp:read')) {
        return error(403, 'permission_denied', 'followUp:read is needed');
      }
      const { tenantId } = access;
      const sent = await idempotent(request, tenantId);
      if ('refused' in sent) return sent.refused;
      const stored = followUpFor(tenantId, String(params.followUpId));
      if (!stored) return followUpNotFound();
      if (sent.replay) return HttpResponse.json<FollowUp>(followUpView(stored));
      const body = sent.body;
      const reason = isObject(body) ? reasonOf(body.reason) : null;
      if (!isObject(body) || !reason || typeof body.version !== 'number') {
        return error(400, 'validation_failed', 'The request is not valid');
      }
      if (body.version !== stored.version) return error(409, 'conflict', 'Changed meanwhile');
      const view = followUpView(stored);
      if (view.state !== 'due') return error(409, 'invalid_transition', `It is ${view.state}`);
      stored.cancelledAt = now();
      stored.cancelReason = reason;
      stored.version += 1;
      remember(sent.keyOf, body, 200, stored.id);
      return HttpResponse.json<FollowUp>(followUpView(stored));
    }),
  ];
}

export const clinicalHandlers = [
  http.get('*/api/encounters', ({ request }) => {
    const access = authorize(request, { permission: 'encounter:read', featureFlag: FEATURE_FLAG });
    if ('denied' in access) return access.denied;
    const query = new URL(request.url).searchParams;
    const patientId = query.get('patientId');
    const doctorId = query.get('attendingDoctorId');
    const status = query.get('status');
    const type = query.get('type');
    if (type && !['opd', 'ipd', 'er', 'daycare'].includes(type)) {
      return error(400, 'validation_failed', 'Unknown type');
    }
    const shown = state.encounters
      .filter((each) => each.tenantId === access.tenantId && inScope(each, 'encounter:read'))
      .filter((each) => !patientId || each.patientId === patientId)
      .filter((each) => !doctorId || each.doctorId === doctorId)
      .filter((each) => !status || each.status === status)
      // Only `opd` is opened, as by the API.
      .filter(() => !type || type === 'opd')
      .sort((a, b) => b.openedAt.localeCompare(a.openedAt) || b.id.localeCompare(a.id))
      .map(viewOf);
    // Counted only for one patient or one doctor, as the API counts.
    const result = page(shown, request, Boolean(patientId || doctorId));
    return 'refused' in result ? result.refused : HttpResponse.json<EncounterPage>(result.page);
  }),

  http.get('*/api/encounters/:encounterId', ({ request, params }) => {
    const access = authorize(request, { permission: 'encounter:read', featureFlag: FEATURE_FLAG });
    if ('denied' in access) return access.denied;
    const found = encounterFor(access.tenantId, String(params.encounterId), 'encounter:read');
    return found ? HttpResponse.json<Encounter>(viewOf(found)) : notFound();
  }),

  http.post('*/api/encounters', async ({ request }) => {
    const access = authorize(request, {
      permission: 'encounter:create',
      featureFlag: FEATURE_FLAG,
    });
    if ('denied' in access) return access.denied;
    const { tenantId } = access;
    const sent = await idempotent(request, tenantId);
    if ('refused' in sent) return sent.refused;
    if (sent.replay) {
      const again = encounterFor(tenantId, sent.replay.id, 'encounter:create');
      return again
        ? HttpResponse.json<Encounter>(viewOf(again), { status: sent.replay.status })
        : notFound();
    }
    const body = sent.body;
    if (!isObject(body) || typeof body.patientId !== 'string') {
      return error(400, 'validation_failed', 'patientId is required');
    }
    const policy = currentPolicy();
    const holds = (permission: string) =>
      policy?.permissions.some((grant) => grant.permission === permission) === true;
    if (!holds('patient:read') || !mockPatient(tenantId, body.patientId)) {
      return error(422, 'unknown_patient', 'No such patient');
    }
    let tokenDoctor: string | undefined;
    let tokenAppointment: string | undefined;
    if (typeof body.queueTokenId === 'string') {
      const token = policy?.features.queue === true ? mockQueueToken(body.queueTokenId) : undefined;
      if (
        !token ||
        token.tenantId !== tenantId ||
        token.patientId !== body.patientId ||
        token.day !== todayIn(mockTenantTimezone(tenantId))
      ) {
        return error(422, 'token_not_for_patient', 'Not this patient’s token today');
      }
      if (
        token.appointmentId &&
        typeof body.appointmentId === 'string' &&
        body.appointmentId !== token.appointmentId
      ) {
        return error(422, 'unknown_appointment', 'Not the appointment of the token');
      }
      tokenDoctor = token.doctorId;
      tokenAppointment = token.appointmentId;
    }
    let appointmentDoctor: string | undefined;
    if (typeof body.appointmentId === 'string') {
      const appointment =
        holds('appointment:read') && policy?.features.appointments === true
          ? mockAppointment(tenantId, body.appointmentId)
          : undefined;
      if (!appointment || appointment.patientId !== body.patientId) {
        return error(422, 'unknown_appointment', 'No such appointment');
      }
      if (appointment.status === 'cancelled' || appointment.status === 'no_show') {
        return error(409, 'invalid_transition', `The appointment is ${appointment.status}`);
      }
      appointmentDoctor = appointment.doctorId;
    }
    const queueTokenId = typeof body.queueTokenId === 'string' ? body.queueTokenId : undefined;
    const appointmentId =
      typeof body.appointmentId === 'string' ? body.appointmentId : tokenAppointment;
    if (queueTokenId || appointmentId) {
      const existing = state.encounters.filter(
        (each) =>
          each.tenantId === tenantId &&
          each.status !== 'cancelled' &&
          ((queueTokenId && each.queueTokenId === queueTokenId) ||
            (appointmentId && each.appointmentId === appointmentId)),
      );
      const reached =
        existing.length === 1 && existing[0] && inScope(existing[0], 'encounter:create')
          ? existing[0]
          : null;
      if (existing.length > 0 && !reached) {
        return error(409, 'already_open', 'An encounter exists for it');
      }
      if (reached) {
        remember(sent.keyOf, body, 200, reached.id);
        return HttpResponse.json<Encounter>(viewOf(reached), { status: 200 });
      }
    }
    const doctorId =
      (typeof body.attendingDoctorId === 'string' ? body.attendingDoctorId : undefined) ??
      tokenDoctor ??
      appointmentDoctor ??
      mockDoctorOfUser(tenantId, caller().id)?.id;
    const doctor = doctorId ? mockDoctor(tenantId, doctorId) : undefined;
    const stored: StoredEncounter | null =
      doctor && doctor.active
        ? {
            id: nextId('enc'),
            tenantId,
            patientId: body.patientId,
            status: 'open',
            ...(queueTokenId ? { queueTokenId } : {}),
            ...(appointmentId ? { appointmentId } : {}),
            doctorId: doctor.id,
            openedAt: now(),
            openedByName: caller().name,
            version: 1,
          }
        : null;
    if (!stored || !inScope(stored, 'encounter:create')) {
      return error(422, 'unknown_doctor', 'No such doctor');
    }
    state.encounters.push(stored);
    remember(sent.keyOf, body, 201, stored.id);
    return HttpResponse.json<Encounter>(viewOf(stored), { status: 201 });
  }),

  ...(['close', 'cancel'] as const).map((action) =>
    http.post(`*/api/encounters/:encounterId/${action}`, async ({ request, params }) => {
      const access = authorize(request, {
        permission: 'encounter:update',
        featureFlag: FEATURE_FLAG,
      });
      if ('denied' in access) return access.denied;
      const { tenantId } = access;
      const sent = await idempotent(request, tenantId);
      if ('refused' in sent) return sent.refused;
      const found = encounterFor(tenantId, String(params.encounterId), 'encounter:update');
      if (!found) return notFound();
      if (sent.replay) return HttpResponse.json<Encounter>(viewOf(found));
      const body = sent.body;
      const reason = action === 'cancel' && isObject(body) ? reasonOf(body.reason) : '';
      if (!isObject(body) || typeof body.version !== 'number' || reason === null) {
        return error(400, 'validation_failed', 'The request is not valid');
      }
      if (found.status !== 'open') return error(409, 'invalid_transition', 'Not open');
      if (body.version !== found.version) return error(409, 'conflict', 'Changed meanwhile');
      const ofIt = <T extends { encounterId: string }>(items: T[]) =>
        items.filter((each) => each.encounterId === found.id);
      if (ofIt(state.notes).some((note) => note.status === 'draft')) {
        return error(409, 'unsigned_notes', 'A note is a draft');
      }
      if (
        action === 'cancel' &&
        (ofIt(state.notes).length > 0 ||
          ofIt(state.diagnoses).some((each) => !each.retractedAt) ||
          ofIt(state.orders).length > 0 ||
          ofIt(state.referrals).some((each) => !each.cancelledAt) ||
          ofIt(state.followUps).some((each) => !each.cancelledAt))
      ) {
        return error(409, 'has_records', 'Something is on the record');
      }
      // The mock knows of files only; the API asks about billing and bookings too (#1223).
      const files = mockVisitSheets(found.tenantId, found.id);
      if (
        action === 'cancel' &&
        files.some((one) => ['pending', 'scanning', 'clean'].includes(one.status))
      ) {
        return error(409, 'visit_not_empty', 'Something is on the visit');
      }
      found.status = action === 'close' ? 'closed' : 'cancelled';
      found.endedAt = now();
      found.endedByName = caller().name;
      if (reason) found.cancelReason = reason;
      found.version += 1;
      remember(sent.keyOf, body, 200, found.id);
      return HttpResponse.json<Encounter>(viewOf(found));
    }),
  ),

  http.get('*/api/encounters/:encounterId/notes', ({ request, params }) => {
    const access = authorize(request, {
      permission: 'clinicalNote:read',
      featureFlag: FEATURE_FLAG,
    });
    if ('denied' in access) return access.denied;
    const found = encounterFor(access.tenantId, String(params.encounterId), 'clinicalNote:read');
    if (!found) return notFound();
    const shown = state.notes
      .filter((note) => note.encounterId === found.id && visibleNote(note))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    const result = page(shown, request);
    return 'refused' in result ? result.refused : HttpResponse.json<ClinicalNotePage>(result.page);
  }),

  http.post('*/api/encounters/:encounterId/notes', async ({ request, params }) => {
    const access = authorize(request, {
      permission: 'clinicalNote:write',
      featureFlag: FEATURE_FLAG,
    });
    if ('denied' in access) return access.denied;
    const { tenantId } = access;
    const sent = await idempotent(request, tenantId);
    if ('refused' in sent) return sent.refused;
    const found = encounterFor(tenantId, String(params.encounterId), 'clinicalNote:write');
    if (!found) return notFound();
    if (sent.replay) {
      const again = noteFor(tenantId, sent.replay.id, 'clinicalNote:write');
      return again ? HttpResponse.json<ClinicalNote>(again, { status: 201 }) : noteNotFound();
    }
    const document = isObject(sent.body) ? documentOf(sent.body.body) : null;
    if (!document) return error(400, 'validation_failed', 'A note cannot be empty');
    if (found.status !== 'open') return notOpen();
    const at = now();
    const note: ClinicalNote = {
      id: nextId('note'),
      tenantId,
      encounterId: found.id,
      patientId: found.patientId,
      status: 'draft',
      body: { ...document },
      authorId: caller().id,
      authorName: caller().name,
      createdAt: at,
      updatedAt: at,
      version: 1,
    };
    state.notes.push(note);
    remember(sent.keyOf, sent.body, 201, note.id);
    return HttpResponse.json<ClinicalNote>(note, { status: 201 });
  }),

  http.get('*/api/notes/:noteId', ({ request, params }) => {
    const access = authorize(request, {
      permission: 'clinicalNote:read',
      featureFlag: FEATURE_FLAG,
    });
    if ('denied' in access) return access.denied;
    const note = noteFor(access.tenantId, String(params.noteId), 'clinicalNote:read');
    return note ? HttpResponse.json<ClinicalNote>(note) : noteNotFound();
  }),

  http.patch('*/api/notes/:noteId', async ({ request, params }) => {
    const access = authorize(request, {
      permission: 'clinicalNote:write',
      featureFlag: FEATURE_FLAG,
    });
    if ('denied' in access) return access.denied;
    const note = noteFor(access.tenantId, String(params.noteId), 'clinicalNote:write');
    if (!note) return noteNotFound();
    const body: unknown = await request.json().catch(() => null);
    const document = isObject(body) ? documentOf(body.body) : null;
    if (!isObject(body) || !document || typeof body.version !== 'number') {
      return error(400, 'validation_failed', 'The request is not valid');
    }
    if (note.status === 'signed') return error(409, 'note_signed', 'A signed note is amended');
    if (state.encounters.find((each) => each.id === note.encounterId)?.status !== 'open') {
      return notOpen();
    }
    if (body.version !== note.version) return error(409, 'conflict', 'Changed meanwhile');
    note.body = { ...document };
    note.version += 1;
    note.updatedAt = now();
    return HttpResponse.json<ClinicalNote>(note);
  }),

  http.delete('*/api/notes/:noteId', ({ request, params }) => {
    const access = authorize(request, {
      permission: 'clinicalNote:write',
      featureFlag: FEATURE_FLAG,
    });
    if ('denied' in access) return access.denied;
    const note = noteFor(access.tenantId, String(params.noteId), 'clinicalNote:write');
    if (!note) return noteNotFound();
    if (note.status === 'signed')
      return error(409, 'note_signed', 'A signed note is never removed');
    state.notes = state.notes.filter((each) => each.id !== note.id);
    return new HttpResponse(null, { status: 204 });
  }),

  http.post('*/api/notes/:noteId/sign', async ({ request, params }) => {
    const access = authorize(request, {
      permission: 'clinicalNote:write',
      featureFlag: FEATURE_FLAG,
    });
    if ('denied' in access) return access.denied;
    const sent = await idempotent(request, access.tenantId);
    if ('refused' in sent) return sent.refused;
    const note = noteFor(access.tenantId, String(params.noteId), 'clinicalNote:write');
    if (!note) return noteNotFound();
    if (sent.replay) return HttpResponse.json<ClinicalNote>(note);
    if (!isObject(sent.body) || typeof sent.body.version !== 'number') {
      return error(400, 'validation_failed', 'version is required');
    }
    if (note.status === 'signed') return error(409, 'note_signed', 'Already signed');
    if (state.encounters.find((each) => each.id === note.encounterId)?.status !== 'open') {
      return notOpen();
    }
    if (sent.body.version !== note.version) return error(409, 'conflict', 'Changed meanwhile');
    note.status = 'signed';
    note.signedAt = now();
    note.updatedAt = note.signedAt;
    note.version += 1;
    remember(sent.keyOf, sent.body, 200, note.id);
    return HttpResponse.json<ClinicalNote>(note);
  }),

  http.post('*/api/notes/:noteId/amendments', async ({ request, params }) => {
    const access = authorize(request, {
      permission: 'clinicalNote:write',
      featureFlag: FEATURE_FLAG,
    });
    if ('denied' in access) return access.denied;
    const { tenantId } = access;
    const sent = await idempotent(request, tenantId);
    if ('refused' in sent) return sent.refused;
    const note = noteFor(tenantId, String(params.noteId), 'clinicalNote:write');
    if (!note) return noteNotFound();
    if (sent.replay) {
      const again = noteFor(tenantId, sent.replay.id, 'clinicalNote:write');
      return again ? HttpResponse.json<ClinicalNote>(again, { status: 201 }) : noteNotFound();
    }
    const body = sent.body;
    const document = isObject(body) ? documentOf(body.body) : null;
    const reason = isObject(body) ? reasonOf(body.reason) : null;
    if (!document || !reason) return error(400, 'validation_failed', 'The request is not valid');
    if (note.status !== 'signed') return error(409, 'note_not_signed', 'A draft is edited');
    if (state.encounters.find((each) => each.id === note.encounterId)?.status === 'cancelled') {
      return notOpen();
    }
    if (note.amendedById) return error(409, 'already_amended', 'Already amended');
    const at = now();
    const amendment: ClinicalNote = {
      id: nextId('note'),
      tenantId,
      encounterId: note.encounterId,
      patientId: note.patientId,
      status: 'signed',
      body: { ...document },
      authorId: caller().id,
      authorName: caller().name,
      createdAt: at,
      updatedAt: at,
      signedAt: at,
      amendsId: note.id,
      amendmentReason: reason,
      version: 1,
    };
    note.amendedById = amendment.id;
    state.notes.push(amendment);
    remember(sent.keyOf, body, 201, amendment.id);
    return HttpResponse.json<ClinicalNote>(amendment, { status: 201 });
  }),

  http.get('*/api/encounters/:encounterId/diagnoses', ({ request, params }) => {
    const access = authorize(request, { permission: 'diagnosis:read', featureFlag: FEATURE_FLAG });
    if ('denied' in access) return access.denied;
    const found = encounterFor(access.tenantId, String(params.encounterId), 'diagnosis:read');
    if (!found) return notFound();
    const shown = state.diagnoses
      .filter((each) => each.encounterId === found.id)
      .sort((a, b) => a.recordedAt.localeCompare(b.recordedAt) || a.id.localeCompare(b.id));
    const result = page(shown, request);
    return 'refused' in result ? result.refused : HttpResponse.json<DiagnosisPage>(result.page);
  }),

  http.post('*/api/encounters/:encounterId/diagnoses', async ({ request, params }) => {
    const access = authorize(request, { permission: 'diagnosis:write', featureFlag: FEATURE_FLAG });
    if ('denied' in access) return access.denied;
    const { tenantId } = access;
    const sent = await idempotent(request, tenantId);
    if ('refused' in sent) return sent.refused;
    const found = encounterFor(tenantId, String(params.encounterId), 'diagnosis:write');
    if (!found) return notFound();
    if (sent.replay) {
      const again = state.diagnoses.find((each) => each.id === sent.replay?.id);
      return again
        ? HttpResponse.json<Diagnosis>(again, { status: 201 })
        : error(404, 'diagnosis_not_found', 'Diagnosis not found');
    }
    const body = sent.body;
    if (!isObject(body) || (body.kind !== 'provisional' && body.kind !== 'final')) {
      return error(400, 'validation_failed', 'kind is required');
    }
    const text =
      typeof body.text === 'string' && body.text.trim() !== '' ? body.text.trim() : undefined;
    if (text !== undefined && (text.length > TEXT_MAX || !PLAIN_TEXT.test(text))) {
      return error(400, 'validation_failed', 'Bad text');
    }
    const codeId = typeof body.codeId === 'string' ? body.codeId : undefined;
    if (!codeId && !text) return error(400, 'validation_failed', 'A code or text is required');
    if (found.status !== 'open') return notOpen();
    const code = codeId ? mockCode(codeId) : undefined;
    if (codeId && (!code || code.system !== 'icd10')) {
      return error(422, 'unknown_code', 'No such ICD-10 code');
    }
    const diagnosis: Diagnosis = {
      id: nextId('dx'),
      tenantId,
      encounterId: found.id,
      patientId: found.patientId,
      ...(code ? { codeId: code.id, code: code.code, codeTitle: code.title } : {}),
      ...(text ? { text } : {}),
      kind: body.kind,
      recordedAt: now(),
      recordedByName: caller().name,
      entrySource: 'direct',
    };
    state.diagnoses.push(diagnosis);
    remember(sent.keyOf, body, 201, diagnosis.id);
    return HttpResponse.json<Diagnosis>(diagnosis, { status: 201 });
  }),

  http.post('*/api/diagnoses/:diagnosisId/retract', async ({ request, params }) => {
    const access = authorize(request, { permission: 'diagnosis:write', featureFlag: FEATURE_FLAG });
    if ('denied' in access) return access.denied;
    const { tenantId } = access;
    const sent = await idempotent(request, tenantId);
    if ('refused' in sent) return sent.refused;
    const diagnosis = state.diagnoses.find(
      (each) => each.id === String(params.diagnosisId) && each.tenantId === tenantId,
    );
    if (!diagnosis || !encounterFor(tenantId, diagnosis.encounterId, 'diagnosis:write')) {
      return error(404, 'diagnosis_not_found', 'Diagnosis not found');
    }
    if (sent.replay) return HttpResponse.json<Diagnosis>(diagnosis);
    const reason = isObject(sent.body) ? reasonOf(sent.body.reason) : null;
    if (!reason) return error(400, 'validation_failed', 'A reason is required');
    if (diagnosis.retractedAt) return error(409, 'already_retracted', 'Already retracted');
    diagnosis.retractedAt = now();
    diagnosis.retractedByName = caller().name;
    diagnosis.retractionReason = reason;
    remember(sent.keyOf, sent.body, 200, diagnosis.id);
    return HttpResponse.json<Diagnosis>(diagnosis);
  }),

  http.get('*/api/encounters/:encounterId/prescriptions', ({ request, params }) => {
    const access = authorize(request, {
      permission: 'prescription:read',
      featureFlag: FEATURE_FLAG,
    });
    if ('denied' in access) return access.denied;
    const found = encounterFor(access.tenantId, String(params.encounterId), 'prescription:read');
    if (!found) return notFound();
    const shown = state.prescriptions
      .filter((each) => each.encounterId === found.id)
      .sort((a, b) => a.prescribedAt.localeCompare(b.prescribedAt) || a.id.localeCompare(b.id))
      .map(prescriptionView);
    const result = page(shown, request);
    return 'refused' in result ? result.refused : HttpResponse.json<PrescriptionPage>(result.page);
  }),

  http.get('*/api/prescriptions/:prescriptionId', ({ request, params }) => {
    const access = authorize(request, {
      permission: 'prescription:read',
      featureFlag: FEATURE_FLAG,
    });
    if ('denied' in access) return access.denied;
    const stored = state.prescriptions.find(
      (each) => each.id === String(params.prescriptionId) && each.tenantId === access.tenantId,
    );
    if (!stored || !encounterFor(access.tenantId, stored.encounterId, 'prescription:read')) {
      return prescriptionNotFound();
    }
    return HttpResponse.json<Prescription>(prescriptionView(stored));
  }),

  http.post('*/api/encounters/:encounterId/prescriptions', async ({ request, params }) => {
    const access = authorize(request, {
      permission: 'prescription:create',
      featureFlag: FEATURE_FLAG,
    });
    if ('denied' in access) return access.denied;
    const { tenantId } = access;
    const sent = await idempotent(request, tenantId);
    if ('refused' in sent) return sent.refused;
    const found = encounterFor(tenantId, String(params.encounterId), 'prescription:create');
    if (!found) return notFound();
    if (sent.replay) {
      const again = state.prescriptions.find((each) => each.id === sent.replay?.id);
      return again
        ? HttpResponse.json<Prescription>(prescriptionView(again), { status: 201 })
        : prescriptionNotFound();
    }
    const body = sent.body;
    if (!isObject(body) || !Array.isArray(body.lines)) {
      return error(400, 'validation_failed', 'lines are required');
    }
    const lines = body.lines.map(lineOf);
    if (lines.length < 1 || lines.length > LINES_MAX || lines.includes(null)) {
      return error(400, 'validation_failed', '1 to 30 valid lines');
    }
    // Advice of spaces only is tidied to none, as the API does.
    const advice =
      typeof body.advice === 'string' && body.advice.trim() === ''
        ? undefined
        : plainOf(body.advice, ADVICE_MAX, PLAIN_LINES);
    if (advice === null) return error(400, 'validation_failed', 'Bad advice');
    const replacesId = typeof body.replacesId === 'string' ? body.replacesId : undefined;
    const reason = body.replaceReason === undefined ? undefined : reasonOf(body.replaceReason);
    if (reason === null || (replacesId !== undefined) !== (reason !== undefined)) {
      return error(400, 'validation_failed', 'A reason goes with replacesId, and only with it');
    }
    if (found.status !== 'open') return notOpen();
    const replaced = replacesId
      ? state.prescriptions.find((each) => each.id === replacesId && each.encounterId === found.id)
      : undefined;
    if (replacesId && !replaced) {
      return error(422, 'unknown_prescription', 'No such prescription in this encounter');
    }
    if (replaced && state.prescriptions.some((each) => each.replacesId === replaced.id)) {
      return error(409, 'already_replaced', 'This prescription was replaced');
    }
    const drugs = lines.map((each) => {
      const drug = each ? mockDrug(tenantId, each.drugId) : undefined;
      return drug && drug.type === 'medicine' && !drug.archived ? drug : undefined;
    });
    if (drugs.includes(undefined)) return error(422, 'unknown_drug', 'No such medicine');
    const who = caller();
    const at = now();
    const prescription: StoredPrescription = {
      id: nextId('rx'),
      tenantId,
      encounterId: found.id,
      patientId: found.patientId,
      prescribedAt: at,
      prescribedById: who.id,
      prescribedByName: who.name,
      ...(advice ? { advice } : {}),
      ...(replaced && reason ? { replacesId: replaced.id, replaceReason: reason } : {}),
    };
    state.prescriptions.push(prescription);
    lines.forEach((each, index) => {
      const drug = drugs[index];
      if (!each || !drug) return;
      state.orders.push({
        id: nextId('ord'),
        tenantId,
        encounterId: found.id,
        patientId: found.patientId,
        type: 'medication',
        drugId: drug.id,
        prescriptionId: prescription.id,
        lineNumber: index + 1,
        itemName: itemNameOf(drug),
        status: 'placed',
        priority: 'routine',
        dose: each.dose,
        route: each.route,
        frequency: each.frequency,
        ...(each.durationDays === undefined ? {} : { durationDays: each.durationDays }),
        ...(each.quantity === undefined ? {} : { quantity: each.quantity }),
        ...(each.instructions === undefined ? {} : { instructions: each.instructions }),
        placedAt: at,
        orderedById: who.id,
        orderedByName: who.name,
        version: 1,
      });
    });
    // The replaced one's lines not yet started are cancelled with the revision's reason.
    if (replaced && reason) {
      for (const order of state.orders) {
        if (
          order.prescriptionId === replaced.id &&
          (order.status === 'placed' || order.status === 'accepted')
        ) {
          order.status = 'cancelled';
          order.cancelReason = reason;
          order.statusChangedAt = at;
          order.version += 1;
        }
      }
    }
    remember(sent.keyOf, body, 201, prescription.id);
    return HttpResponse.json<Prescription>(prescriptionView(prescription), { status: 201 });
  }),

  // Orders (#82): the encounter's orders of every type or of one, placing one, cancelling one.
  http.get('*/api/encounters/:encounterId/orders', ({ request, params }) => {
    const access = authorize(request, { permission: 'order:read', featureFlag: FEATURE_FLAG });
    if ('denied' in access) return access.denied;
    const found = encounterFor(access.tenantId, String(params.encounterId), 'order:read');
    if (!found) return notFound();
    const type = new URL(request.url).searchParams.get('type');
    if (type !== null && !ORDER_TYPES.includes(type as Order['type'])) {
      return error(400, 'validation_failed', 'Bad type');
    }
    const shown = state.orders
      .filter((each) => each.encounterId === found.id && (type === null || each.type === type))
      .sort((a, b) => a.placedAt.localeCompare(b.placedAt) || a.id.localeCompare(b.id));
    const result = page(shown, request);
    return 'refused' in result ? result.refused : HttpResponse.json<OrderPage>(result.page);
  }),

  http.post('*/api/encounters/:encounterId/orders', async ({ request, params }) => {
    const access = authorize(request, { permission: 'order:create', featureFlag: FEATURE_FLAG });
    if ('denied' in access) return access.denied;
    const { tenantId } = access;
    const sent = await idempotent(request, tenantId);
    if ('refused' in sent) return sent.refused;
    if (sent.replay) {
      const again = state.orders.find((each) => each.id === sent.replay?.id);
      return again
        ? HttpResponse.json<Order>(again, { status: 201 })
        : error(404, 'order_not_found', 'Order not found');
    }
    const body = sent.body;
    // Lab, imaging and procedure (#87); a diet order has no screen yet, so the mock refuses it.
    const type = isObject(body) ? body.type : undefined;
    if (!isObject(body) || (type !== 'lab' && type !== 'imaging' && type !== 'procedure')) {
      return error(400, 'validation_failed', 'A lab, imaging or procedure order is placed here');
    }
    const wants = type === 'lab' ? 'labTestId' : 'serviceId';
    const other = type === 'lab' ? 'serviceId' : 'labTestId';
    if (typeof body[wants] !== 'string' || body[other] !== undefined) {
      return error(400, 'validation_failed', `A ${type} order needs ${wants} only`);
    }
    const priority = body.priority ?? 'routine';
    if (!PRIORITIES.includes(priority as Order['priority'])) {
      return error(400, 'validation_failed', 'Bad priority');
    }
    const instructions =
      typeof body.instructions === 'string' && body.instructions.trim() === ''
        ? undefined
        : plainOf(body.instructions, INSTRUCTIONS_MAX, PLAIN_LINES);
    if (instructions === null) return error(400, 'validation_failed', 'Bad instructions');
    // The body is checked before the encounter is looked for, as the API does.
    const found = encounterFor(tenantId, String(params.encounterId), 'order:create');
    if (!found) return notFound();
    if (found.status !== 'open') return notOpen();
    const item =
      type === 'lab'
        ? mockOrderableLabTest(tenantId, String(body.labTestId))
        : mockOrderableService(tenantId, String(body.serviceId), type);
    if (!item) {
      return type === 'lab'
        ? error(422, 'unknown_lab_test', 'No such lab test')
        : error(422, 'unknown_service', `No such ${type} service`);
    }
    const who = caller();
    const order: Order = {
      id: nextId('ord'),
      tenantId,
      encounterId: found.id,
      patientId: found.patientId,
      type,
      ...(type === 'lab' ? { labTestId: item.id } : { serviceId: item.id }),
      itemCode: item.code,
      itemName: item.name,
      status: 'placed',
      priority: priority as Order['priority'],
      ...(instructions ? { instructions } : {}),
      placedAt: now(),
      orderedById: who.id,
      orderedByName: who.name,
      version: 1,
    };
    state.orders.push(order);
    remember(sent.keyOf, body, 201, order.id);
    return HttpResponse.json<Order>(order, { status: 201 });
  }),

  // Got outside the hospital (#1263): marked beside the order, undone by the mark's id.
  http.post('*/api/orders/:orderId/outside', async ({ request, params }) => {
    const readable = authorize(request, { permission: 'order:read', featureFlag: FEATURE_FLAG });
    if ('denied' in readable) return readable.denied;
    const access = authorize(request, {
      permission: 'order:markOutside',
      featureFlag: FEATURE_FLAG,
    });
    if ('denied' in access) return access.denied;
    const { tenantId } = access;
    const sent = await idempotent(request, tenantId);
    if ('refused' in sent) return sent.refused;
    const order = state.orders.find(
      (each) => each.id === String(params.orderId) && each.tenantId === tenantId,
    );
    if (!order || !encounterFor(tenantId, order.encounterId, 'order:markOutside')) {
      return error(404, 'order_not_found', 'Order not found');
    }
    if (sent.replay) return HttpResponse.json<Order>(order);
    const body = sent.body;
    const refusal = markMockOutside(order.id, isObject(body) ? body.reason : undefined);
    if (refusal) return refusal;
    remember(sent.keyOf, body, 200, order.id);
    return HttpResponse.json<Order>(order);
  }),

  http.post('*/api/orders/:orderId/outside/undo', async ({ request, params }) => {
    const readable = authorize(request, { permission: 'order:read', featureFlag: FEATURE_FLAG });
    if ('denied' in readable) return readable.denied;
    const access = authorize(request, {
      permission: 'order:markOutside',
      featureFlag: FEATURE_FLAG,
    });
    if ('denied' in access) return access.denied;
    const { tenantId } = access;
    const sent = await idempotent(request, tenantId);
    if ('refused' in sent) return sent.refused;
    const order = state.orders.find(
      (each) => each.id === String(params.orderId) && each.tenantId === tenantId,
    );
    if (!order || !encounterFor(tenantId, order.encounterId, 'order:markOutside')) {
      return error(404, 'order_not_found', 'Order not found');
    }
    if (sent.replay) return HttpResponse.json<Order>(order);
    const body = sent.body;
    const refusal = undoMockOutside(order.id, isObject(body) ? body.markId : undefined);
    if (refusal) return refusal;
    remember(sent.keyOf, body, 200, order.id);
    return HttpResponse.json<Order>(order);
  }),

  http.post('*/api/orders/:orderId/cancel', async ({ request, params }) => {
    const access = authorize(request, { permission: 'order:cancel', featureFlag: FEATURE_FLAG });
    if ('denied' in access) return access.denied;
    const { tenantId } = access;
    const sent = await idempotent(request, tenantId);
    if ('refused' in sent) return sent.refused;
    const order = state.orders.find(
      (each) => each.id === String(params.orderId) && each.tenantId === tenantId,
    );
    if (!order || !encounterFor(tenantId, order.encounterId, 'order:cancel')) {
      return error(404, 'order_not_found', 'Order not found');
    }
    if (sent.replay) return HttpResponse.json<Order>(order);
    const body = sent.body;
    const reason = isObject(body) ? reasonOf(body.reason) : null;
    if (!isObject(body) || !Number.isInteger(body.version) || !reason) {
      return error(400, 'validation_failed', 'A version and a reason are required');
    }
    if (body.version !== order.version) return error(409, 'conflict', 'Changed meanwhile');
    if (order.status !== 'placed' && order.status !== 'accepted') {
      return error(409, 'invalid_transition', `A ${order.status} order is not cancelled`);
    }
    order.status = 'cancelled';
    order.cancelReason = reason;
    order.statusChangedAt = now();
    order.version += 1;
    remember(sent.keyOf, body, 200, order.id);
    return HttpResponse.json<Order>(order);
  }),

  // Printing (#89): an audit entry per print, nothing else.
  http.post('*/api/encounters/:encounterId/print', async ({ request, params }) => {
    for (const permission of ['encounter:read', 'encounter:print']) {
      const access = authorize(request, { permission, featureFlag: FEATURE_FLAG });
      if ('denied' in access) return access.denied;
    }
    const access = { tenantId: currentPolicy()?.tenantId ?? '' };
    const sent = await idempotent(request, access.tenantId);
    if ('refused' in sent) return sent.refused;
    const id = String(params.encounterId);
    const found =
      encounterFor(access.tenantId, id, 'encounter:read') &&
      encounterFor(access.tenantId, id, 'encounter:print');
    if (!found) return notFound();
    if (found.status === 'cancelled') return notPrintable();
    if (!sent.replay) {
      state.prints.push({
        tenantId: access.tenantId,
        entity: 'encounter',
        id: found.id,
        userId: caller().id,
      });
      remember(sent.keyOf, sent.body, 204, found.id);
    }
    return new HttpResponse(null, { status: 204 });
  }),

  // The paper OPD sheet of a token (#1201): the head of the page, and the print.
  http.post('*/api/queue/tokens/:tokenId/opd-sheet', async ({ request, params }) => {
    const access = authorize(request, {
      permission: 'opdSheet:print',
      featureFlag: FEATURE_FLAG,
    });
    if ('denied' in access) return access.denied;
    const queue = authorize(request, { permission: 'queue:read', featureFlag: 'queue' });
    if ('denied' in queue) return queue.denied;
    const sent = await idempotent(request, access.tenantId);
    if ('refused' in sent) return sent.refused;
    const token = mockQueueToken(String(params.tokenId));
    const patient = token && mockPatient(access.tenantId, token.patientId);
    const department = token && mockDepartment(access.tenantId, token.departmentId);
    if (!token || token.tenantId !== access.tenantId || !patient || !department) {
      return error(404, 'token_not_found', 'No such token today');
    }
    if (token.status === 'cancelled') return notPrintable();
    if (!sent.replay) {
      state.prints.push({
        tenantId: access.tenantId,
        entity: 'queue_token',
        id: token.id,
        userId: caller().id,
      });
      remember(sent.keyOf, sent.body, 200, token.id);
    }
    const doctor = token.doctorId ? mockDoctor(access.tenantId, token.doctorId) : undefined;
    const credentials = token.doctorId
      ? mockCredentials(access.tenantId, { doctorId: token.doctorId })
      : undefined;
    return HttpResponse.json({
      tokenNumber: token.number,
      day: token.day,
      patientName: patient.name,
      patientMrn: patient.mrn,
      departmentName: department.name,
      ...(doctor ? { doctorName: doctor.name } : {}),
      ...(credentials ? { doctorCredentials: credentials } : {}),
    });
  }),

  http.post('*/api/prescriptions/:prescriptionId/print', async ({ request, params }) => {
    for (const permission of ['prescription:read', 'encounter:print']) {
      const access = authorize(request, { permission, featureFlag: FEATURE_FLAG });
      if ('denied' in access) return access.denied;
    }
    const tenantId = currentPolicy()?.tenantId ?? '';
    const sent = await idempotent(request, tenantId);
    if ('refused' in sent) return sent.refused;
    const stored = state.prescriptions.find(
      (each) => each.id === String(params.prescriptionId) && each.tenantId === tenantId,
    );
    if (
      !stored ||
      !encounterFor(tenantId, stored.encounterId, 'prescription:read') ||
      !encounterFor(tenantId, stored.encounterId, 'encounter:print')
    ) {
      return prescriptionNotFound();
    }
    const replaced = state.prescriptions.some((each) => each.replacesId === stored.id);
    const lines = state.orders.filter((order) => order.prescriptionId === stored.id);
    if (replaced || lines.every((order) => order.status === 'cancelled')) return notPrintable();
    if (!sent.replay) {
      state.prints.push({ tenantId, entity: 'prescription', id: stored.id, userId: caller().id });
      remember(sent.keyOf, sent.body, 204, stored.id);
    }
    return new HttpResponse(null, { status: 204 });
  }),
  ...paperVisitHandlers(),
  ...referralHandlers(),
  ...followUpHandlers(),
];

/** The visit kept on paper (#1202): who it is for, its scanned sheet, and closing it. */
function paperVisitHandlers() {
  /** Every route needs the permission, patient:read and the documents switch, then its own. */
  const guard = (asked: Request, permissions: string[], features: string[]) => {
    for (const permission of ['encounter:recordPaper', 'patient:read', ...permissions]) {
      for (const featureFlag of [FEATURE_FLAG, 'documents', ...features]) {
        const access = authorize(asked, { permission, featureFlag });
        if ('denied' in access) return access;
      }
    }
    return { tenantId: currentPolicy()?.tenantId ?? '' };
  };
  const sheetsOf = (stored: StoredEncounter) => mockVisitSheets(stored.tenantId, stored.id);
  const ofVisit = <T extends { encounterId: string }>(stored: StoredEncounter, rows: T[]) =>
    rows.filter((row) => row.encounterId === stored.id);
  const written = (stored: StoredEncounter) =>
    ofVisit(stored, state.notes).some((note) => note.status === 'signed') ||
    ofVisit(stored, state.diagnoses).some((each) => !each.retractedAt) ||
    ofVisit(stored, state.orders).some((order) => order.status !== 'cancelled') ||
    ofVisit(stored, state.prescriptions).length > 0;
  const hasDraft = (stored: StoredEncounter) =>
    ofVisit(stored, state.notes).some((note) => note.status === 'draft');
  const hasFile = (sheets: ReturnType<typeof sheetsOf>) =>
    sheets.some((one) => ['pending', 'scanning', 'clean'].includes(one.status));
  const answer = (stored: StoredEncounter): PaperVisit => {
    const view = viewOf(stored);
    const token = stored.queueTokenId ? mockQueueToken(stored.queueTokenId) : undefined;
    const sheets = sheetsOf(stored);
    return {
      patientId: view.patientId,
      patientName: view.patientName,
      patientMrn: view.patientMrn,
      ...(token ? { tokenNumber: token.number } : {}),
      ...(view.attendingDoctorName ? { doctorName: view.attendingDoctorName } : {}),
      encounter: {
        id: stored.id,
        status: stored.status,
        openedAt: stored.openedAt,
        version: stored.version,
      },
      hasSheet: sheets.some((one) => one.status === 'scanning' || one.status === 'clean'),
      canCancel:
        stored.status === 'open' &&
        stored.openedFromPaper === true &&
        !written(stored) &&
        !hasDraft(stored) &&
        !hasFile(sheets),
      sheets: sheets
        .filter((one) => one.createdBy === caller().id)
        .map((one) => ({
          id: one.id,
          fileName: one.fileName,
          status: one.status,
          createdAt: one.createdAt,
          version: one.version,
        })),
    };
  };
  const todays = (tenantId: string, id: string) => {
    const token = mockQueueToken(id);
    const patient = token && mockPatient(tenantId, token.patientId);
    if (!token || !patient || token.tenantId !== tenantId) return null;
    if (token.day !== todayIn(mockTenantTimezone(tenantId))) return null;
    return { token, patient };
  };
  const visitOfToken = (tenantId: string, tokenId: string) =>
    state.encounters.find(
      (each) =>
        each.tenantId === tenantId && each.status !== 'cancelled' && each.queueTokenId === tokenId,
    );
  const noToken = () => error(404, 'token_not_found', 'No such token today');
  const forToken = (tenantId: string, id: string) => {
    const found = todays(tenantId, id);
    if (!found) return noToken();
    const { token, patient } = found;
    const stored = visitOfToken(tenantId, id);
    if (stored) return HttpResponse.json<PaperVisit>(answer(stored));
    const doctor = token.doctorId ? mockDoctor(tenantId, token.doctorId) : undefined;
    return HttpResponse.json<PaperVisit>({
      patientId: token.patientId,
      patientName: patient.name,
      patientMrn: patient.mrn,
      tokenNumber: token.number,
      ...(doctor ? { doctorName: doctor.name } : {}),
      hasSheet: false,
      canCancel: false,
      sheets: [],
    });
  };
  const visitOf = (tenantId: string, id: string) =>
    encounterFor(tenantId, id, 'encounter:recordPaper');

  return [
    http.get('*/api/queue/tokens/:tokenId/paper-visit', ({ request: asked, params }) => {
      const access = guard(asked, ['queue:read', 'document:upload'], ['queue']);
      if ('denied' in access) return access.denied;
      return forToken(access.tenantId, String(params.tokenId));
    }),
    http.post('*/api/queue/tokens/:tokenId/paper-visit', async ({ request: asked, params }) => {
      const access = guard(asked, ['queue:read', 'document:upload'], ['queue']);
      if ('denied' in access) return access.denied;
      const { tenantId } = access;
      const tokenId = String(params.tokenId);
      const found = todays(tenantId, tokenId);
      if (!found) return noToken();
      if (!visitOfToken(tenantId, tokenId)) {
        const { token } = found;
        if (!token.doctorId) {
          return error(422, 'token_without_doctor', 'The token was issued for no doctor');
        }
        state.encounters.push({
          id: nextId('enc'),
          tenantId,
          patientId: token.patientId,
          status: 'open',
          queueTokenId: token.id,
          ...(token.appointmentId ? { appointmentId: token.appointmentId } : {}),
          doctorId: token.doctorId,
          openedAt: now(),
          openedByName: caller().name,
          openedFromPaper: true,
          version: 1,
        });
      }
      return forToken(tenantId, tokenId);
    }),
    http.get('*/api/encounters/:encounterId/paper-visit', ({ request: asked, params }) => {
      const access = guard(asked, [], []);
      if ('denied' in access) return access.denied;
      const stored = visitOf(access.tenantId, String(params.encounterId));
      return stored ? HttpResponse.json<PaperVisit>(answer(stored)) : notFound();
    }),
    http.post(
      '*/api/encounters/:encounterId/paper-visit/close',
      async ({ request: asked, params }) => {
        const access = guard(asked, [], []);
        if ('denied' in access) return access.denied;
        const body = (await asked.json()) as { version?: number };
        const stored = visitOf(access.tenantId, String(params.encounterId));
        if (!stored) return notFound();
        if (stored.status !== 'open') {
          return error(409, 'invalid_transition', 'The visit does not change');
        }
        if (body.version !== stored.version) return error(409, 'conflict', 'It has changed');
        if (written(stored)) return error(409, 'has_records', 'The visit has records');
        if (!answer(stored).hasSheet) {
          return error(409, 'opd_sheet_required', 'Attach the OPD sheet first');
        }
        if (hasDraft(stored)) {
          return error(409, 'unsigned_notes', 'A note of the encounter is a draft');
        }
        stored.status = 'closed';
        stored.endedAt = now();
        stored.endedByName = caller().name;
        stored.version += 1;
        return HttpResponse.json<PaperVisit>(answer(stored));
      },
    ),
    http.post(
      '*/api/encounters/:encounterId/paper-visit/cancel',
      async ({ request: asked, params }) => {
        const access = guard(asked, [], []);
        if ('denied' in access) return access.denied;
        const body = (await asked.json()) as { version?: number; reason?: string };
        const stored = visitOf(access.tenantId, String(params.encounterId));
        if (!stored) return notFound();
        if (stored.status !== 'open') {
          return error(409, 'invalid_transition', 'The visit does not change');
        }
        if (body.version !== stored.version) return error(409, 'conflict', 'It has changed');
        if (!stored.openedFromPaper) {
          return error(409, 'not_paper_visit', 'The visit was not opened from paper');
        }
        if (hasDraft(stored)) return error(409, 'unsigned_notes', 'A note is a draft');
        if (written(stored)) return error(409, 'has_records', 'The visit has records');
        if (hasFile(sheetsOf(stored))) {
          return error(409, 'visit_not_empty', 'Something is on the visit');
        }
        stored.status = 'cancelled';
        stored.cancelReason = body.reason?.trim();
        stored.endedAt = now();
        stored.endedByName = caller().name;
        stored.version += 1;
        return HttpResponse.json<PaperVisit>(answer(stored));
      },
    ),
    http.post(
      '*/api/encounters/:encounterId/paper-visit/sheets/:documentId/retire',
      async ({ request: asked, params }) => {
        const access = guard(asked, ['document:upload'], []);
        if ('denied' in access) return access.denied;
        const body = (await asked.json()) as { reason: string; expectedVersion: number };
        const stored = visitOf(access.tenantId, String(params.encounterId));
        if (!stored) return notFound();
        const sheet = sheetsOf(stored).find(
          (one) => one.id === params.documentId && one.createdBy === caller().id,
        );
        if (!sheet) return error(404, 'document_not_found', 'No such document');
        if (sheet.version !== body.expectedVersion) return error(409, 'conflict', 'Changed');
        retireMockDocument(sheet.id, body.reason);
        return HttpResponse.json<PaperVisit>(answer(stored));
      },
    ),
  ];
}

/** An encounter as the mock holds it now, for tests. */
export const mockEncounter = (id: string) => state.encounters.find((each) => each.id === id);

/**
 * Adds `count` closed encounters of a patient, a day apart before the seed's, for tests of a
 * long history. Their ids are `enc_past_<n>`, the newest first.
 */
export function addPastMockEncounters(
  tenantId: string,
  patientId: string,
  doctorId: string,
  count: number,
): void {
  for (let n = 1; n <= count; n += 1) {
    state.encounters.push({
      id: `enc_past_${n}`,
      tenantId,
      patientId,
      status: 'closed',
      doctorId,
      openedAt: minutesAgo((n + 2) * 24 * 60),
      openedByName: 'Sample Admin',
      endedAt: minutesAgo((n + 2) * 24 * 60 - 20),
      endedByName: 'Sample Admin',
      version: 2,
    });
  }
}

/**
 * Opens the emergency encounter of a case, as the emergency API does through the clinical module
 * (ER-02): type `er`, attended by the caller's doctor profile when they have one. Gives its id.
 */
export function openMockEmergencyEncounter(tenantId: string, patientId: string): string {
  const id = `enc_er_${state.encounters.length + 1}`;
  state.encounters.push({
    id,
    tenantId,
    patientId,
    type: 'er',
    status: 'open',
    doctorId: mockDoctorOfUser(tenantId, caller().id)?.id ?? 'doc_h_01',
    openedAt: new Date().toISOString(),
    openedByName: caller().name,
    version: 1,
  });
  return id;
}

/** Closes an emergency encounter at the disposition. */
export function closeMockEmergencyEncounter(id: string): void {
  const found = state.encounters.find((each) => each.id === id);
  if (!found) return;
  Object.assign(found, {
    status: 'closed',
    endedAt: new Date().toISOString(),
    endedByName: caller().name,
    version: found.version + 1,
  });
}

/** The notes of an encounter as the mock holds them (every author's drafts included), for tests. */
export const mockNotesOf = (encounterId: string): readonly ClinicalNote[] =>
  state.notes.filter((note) => note.encounterId === encounterId);

/** Leaves a draft note on an encounter id, even one only another mock made (an admission's), for tests. */
export function addMockDraftNote(tenantId: string, encounterId: string): void {
  const at = new Date().toISOString();
  state.notes.push({
    id: `note_draft_${state.notes.length + 1}`,
    tenantId,
    encounterId,
    patientId: 'unknown',
    status: 'draft',
    body: { type: 'doc', content: [] },
    authorId: 'unknown',
    authorName: 'Author',
    createdAt: at,
    updatedAt: at,
    version: 1,
  });
}

/** Saves a draft behind the screen, as another window of its author would. */
export function editMockNote(id: string, text: string): void {
  const note = state.notes.find((each) => each.id === id);
  if (!note) return;
  note.body = doc(text);
  note.version += 1;
  note.updatedAt = now();
}

/** The prescriptions of an encounter as the API answers them, for tests. */
export const mockPrescriptionsOf = (encounterId: string): Prescription[] =>
  state.prescriptions.filter((each) => each.encounterId === encounterId).map(prescriptionView);

/** The orders of an encounter as the mock holds them, for tests. */
export const mockOrdersOf = (encounterId: string): readonly Order[] =>
  state.orders.filter((each) => each.encounterId === encounterId);

/**
 * The lab orders of a hospital as the mock holds them, which the laboratory's mock works (#90);
 * it moves one on with `moveMockOrder`, as the laboratory API will through the clinical module.
 */
export const mockLabOrders = (tenantId: string): readonly Order[] =>
  state.orders.filter((each) => each.tenantId === tenantId && each.type === 'lab');

/**
 * The imaging orders of a hospital as the mock holds them, which radiology's mock works (#96); it
 * moves one on with `moveMockOrder`, as the radiology API does through the clinical module.
 */
export const mockImagingOrders = (tenantId: string): readonly Order[] =>
  state.orders.filter((each) => each.tenantId === tenantId && each.type === 'imaging');

/**
 * A lab order of an encounter's patient placed behind the screen, as a doctor would, for tests
 * that need a test ordered more than once (a trend, #92). Gives its id.
 */
export function addMockLabOrder(
  encounterId: string,
  test: { labTestId: string; itemCode: string; itemName: string },
): string {
  const encounter = state.encounters.find((each) => each.id === encounterId);
  if (!encounter) throw new Error(`no encounter ${encounterId}`);
  const id = `ord_mock_${state.orders.length + 1}`;
  state.orders.push({
    id,
    tenantId: encounter.tenantId,
    encounterId,
    patientId: encounter.patientId,
    type: 'lab',
    ...test,
    status: 'placed',
    priority: 'routine',
    placedAt: now(),
    orderedById: 'usr_mock',
    orderedByName: 'Dr Mock',
    version: 1,
  });
  return id;
}

/** An imaging order of an encounter's patient placed behind the screen. Gives its id. */
export function addMockImagingOrder(encounterId: string, itemName: string): string {
  const id = addMockLabOrder(encounterId, { labTestId: '', itemCode: '', itemName });
  const order = state.orders.find((each) => each.id === id)!;
  order.type = 'imaging';
  delete order.labTestId;
  return id;
}

/**
 * The prescriptions of a hospital as the API answers them, with their medication lines, which the
 * pharmacy's mock dispenses (#100); it moves a line on with `moveMockOrder`.
 */
export const mockMedicationPrescriptions = (tenantId: string): Prescription[] =>
  state.prescriptions.filter((each) => each.tenantId === tenantId).map(prescriptionView);

/** Whether the laboratory holds a sample of an order; its mock says so. */
let sampleStands: (orderId: string) => boolean = () => false;
export function setMockSampleCheck(check: (orderId: string) => boolean): void {
  sampleStands = check;
}

/** Radiology's mock releases a marked order's slot, as the API's database does (#1265). */
let releaseSlot: (orderId: string) => void = () => {};
export function setMockSlotRelease(release: (orderId: string) => void): void {
  releaseSlot = release;
}

const OUTSIDE_REASONS = ['patient_choice', 'not_in_stock', 'not_offered', 'cost'] as const;

// The documents mock links a report to an order (#1251).
setMockOrderForReport((tenantId, orderId) =>
  state.orders.find((each) => each.id === orderId && each.tenantId === tenantId),
);

/** Marks an order as got outside, as the API does; gives its refusal, or nothing. */
export function markMockOutside(
  orderId: string,
  reason: unknown,
  medicine?: { quantity?: number },
) {
  const order = state.orders.find((each) => each.id === orderId);
  if (!order) return error(404, 'order_not_found', 'Order not found');
  const known = OUTSIDE_REASONS.find((each) => each === reason);
  if (!known) return error(400, 'validation_failed', 'A reason from the list is required');
  if (order.type === 'diet') return error(409, 'diet_order', 'A diet order is not got outside');
  const startedHere = medicine && order.status === 'in_progress';
  if (order.status !== 'placed' && order.status !== 'accepted' && !startedHere) {
    return error(409, 'invalid_transition', `A ${order.status} order is not marked`);
  }
  if (order.obtainedOutside) return error(409, 'already_marked', 'Already marked');
  if (order.type === 'lab' && sampleStands(order.id)) {
    return error(409, 'already_collected', 'The order has a sample');
  }
  order.obtainedOutside = {
    id: nextId('out'),
    reason: known,
    markedAt: now(),
    markedByName: caller().name,
    ...(medicine?.quantity === undefined ? {} : { quantity: medicine.quantity }),
  };
  releaseSlot(order.id);
  return undefined;
}

export function undoMockOutside(orderId: string, markId: unknown) {
  const order = state.orders.find((each) => each.id === orderId);
  if (!order) return error(404, 'order_not_found', 'Order not found');
  if (!order.obtainedOutside || order.obtainedOutside.id !== markId) {
    return error(409, 'not_marked', 'That mark no longer stands');
  }
  delete order.obtainedOutside;
  return undefined;
}

/** Moves an order on behind the screen, as the pharmacy or the laboratory would. */
export function moveMockOrder(id: string, status: Order['status']): void {
  const order = state.orders.find((each) => each.id === id);
  if (!order) return;
  order.status = status;
  order.statusChangedAt = now();
  order.version += 1;
}

/** What the mock recorded as printed, as the API's audit log would, for tests. */
export const mockPrints = (): readonly MockPrint[] => state.prints;

/** The referrals of an encounter as the mock holds them, for tests. */
export const mockReferralsOf = (encounterId: string): readonly Referral[] =>
  state.referrals.filter((each) => each.encounterId === encounterId);

/** The follow-ups as the API answers them, for tests. */
export const mockFollowUps = (): FollowUp[] => state.followUps.map(followUpView);

/** Changes a follow-up behind the screen, as another desk would: a new version. */
export function touchMockFollowUp(id: string): void {
  const stored = state.followUps.find((each) => each.id === id);
  if (stored) stored.version += 1;
}
