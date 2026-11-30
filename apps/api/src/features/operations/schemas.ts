import { Type, type Static, type TSchema } from '@sinclair/typebox';
import {
  CursorPage,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  ref,
  StringEnum,
} from '../../core/http/schemas.js';
import { PLAIN_TEXT } from '../../core/http/text.js';

// The enums carry an $id, so the contract names them for the web app.
function Enum<const Values extends readonly [string, ...string[]]>(
  id: string,
  values: Values,
  description: string,
) {
  return Type.Unsafe<Values[number]>({ $id: id, type: 'string', enum: [...values], description });
}

const Id = Type.String({ maxLength: 64 });
const Version = Type.Integer({
  minimum: 1,
  description: 'The version the change was made from. Another one gives 409 `conflict`.',
});
const When = Type.String({ format: 'date-time' });
const Limit = Type.Optional(
  Type.Integer({ minimum: 1, maximum: MAX_PAGE_SIZE, default: DEFAULT_PAGE_SIZE }),
);
const Cursor = Type.Optional(Type.String({ maxLength: 300 }));

function Obj<T extends Record<string, TSchema>>(id: string, properties: T) {
  return Type.Object(properties, { $id: id, additionalProperties: false });
}

// --- roster ------------------------------------------------------------------------------------

export const SHIFT_KINDS = ['morning', 'evening', 'night', 'day', 'on_call'] as const;
export const ShiftKind = Enum('ShiftKind', SHIFT_KINDS, 'What kind of duty a shift is.');
export const ShiftStatus = Enum(
  'ShiftStatus',
  ['scheduled', 'cancelled'] as const,
  'scheduled -> cancelled, final.',
);

export const RosterShift = Obj('RosterShift', {
  id: Type.String(),
  tenantId: Type.String(),
  userId: Type.String(),
  userName: Type.String(),
  departmentId: Type.Optional(Type.String()),
  departmentName: Type.Optional(Type.String()),
  shiftKind: ref(ShiftKind),
  startsAt: When,
  endsAt: When,
  status: ref(ShiftStatus),
  version: Type.Integer({ minimum: 1 }),
});
export type RosterShift = Static<typeof RosterShift>;
export const RosterShiftPage = CursorPage(ref(RosterShift), { $id: 'RosterShiftPage' });

export const RosterShiftCreate = Type.Object(
  {
    userId: Id,
    departmentId: Type.Optional(Id),
    shiftKind: ref(ShiftKind),
    startsAt: When,
    endsAt: Type.String({
      format: 'date-time',
      description: 'After the start, and at most 24 hours later.',
    }),
  },
  { $id: 'RosterShiftCreate', additionalProperties: false },
);
export type RosterShiftCreate = Static<typeof RosterShiftCreate>;

export const RosterShiftListQuery = Type.Object({
  from: Type.Optional(When),
  to: Type.Optional(When),
  userId: Type.Optional(Id),
  departmentId: Type.Optional(Id),
  includeCancelled: Type.Optional(Type.Boolean()),
  cursor: Cursor,
  limit: Limit,
});

export const VersionBody = Type.Object({ version: Version }, { additionalProperties: false });
export type VersionBody = Static<typeof VersionBody>;
export const ShiftParams = Type.Object({ shiftId: Id });

// --- shift templates, copied weeks and swaps (#592) ---------------------------------------------

const HHMM = Type.String({ pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$', description: 'HH:MM.' });

export const ShiftTemplate = Obj('ShiftTemplate', {
  id: Type.String(),
  tenantId: Type.String(),
  name: Type.String(),
  shiftKind: ref(ShiftKind),
  startTime: HHMM,
  endTime: HHMM,
  departmentId: Type.Optional(Type.String()),
  departmentName: Type.Optional(Type.String()),
  active: Type.Boolean(),
  version: Type.Integer({ minimum: 1 }),
});
export type ShiftTemplate = Static<typeof ShiftTemplate>;
export const ShiftTemplatePage = CursorPage(ref(ShiftTemplate), { $id: 'ShiftTemplatePage' });

export const ShiftTemplateCreate = Type.Object(
  {
    name: Type.String({ minLength: 1, maxLength: 60, pattern: PLAIN_TEXT }),
    shiftKind: ref(ShiftKind),
    startTime: HHMM,
    endTime: Type.String({
      pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$',
      description: 'HH:MM, on the hospital’s clock. At or before the start means the next day.',
    }),
    departmentId: Type.Optional(Id),
  },
  { $id: 'ShiftTemplateCreate', additionalProperties: false },
);
export type ShiftTemplateCreate = Static<typeof ShiftTemplateCreate>;
export const ShiftTemplateListQuery = Type.Object({
  includeInactive: Type.Optional(Type.Boolean()),
  cursor: Cursor,
  limit: Limit,
});
export const TemplateParams = Type.Object({ templateId: Id });

export const CopyWeekBody = Type.Object(
  {
    fromStart: Type.String({
      format: 'date-time',
      description: 'The first instant of the week to copy; seven days from here are read.',
    }),
    toStart: Type.String({
      format: 'date-time',
      description:
        'The first instant of the first week to fill. A whole number of days from `fromStart`, not the same week.',
    }),
    weeks: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: 12,
        default: 1,
        description: 'How many weeks in a row to fill, each a copy of the source week.',
      }),
    ),
    departmentId: Type.Optional(Id),
  },
  { $id: 'CopyWeekBody', additionalProperties: false },
);
export type CopyWeekBody = Static<typeof CopyWeekBody>;

export const CopyWeekSkipReason = Enum(
  'CopyWeekSkipReason',
  ['shift_overlap', 'on_leave'] as const,
  'Why a shift was not copied: the person is already on duty then, or on approved leave.',
);
export const CopyWeekResult = Obj('CopyWeekResult', {
  copied: Type.Integer({ minimum: 0 }),
  skipped: Type.Array(
    Type.Object(
      {
        shiftId: Type.String({ description: 'The source shift that was not copied.' }),
        userName: Type.String(),
        startsAt: When,
        reason: ref(CopyWeekSkipReason),
      },
      { additionalProperties: false },
    ),
  ),
});
export type CopyWeekResult = Static<typeof CopyWeekResult>;

export const ShiftSwapBody = Type.Object(
  {
    version: Version,
    userId: Type.Optional(
      Type.String({
        maxLength: 64,
        description: 'Hand the shift to this person. Give this or `withShiftId`.',
      }),
    ),
    withShiftId: Type.Optional(
      Type.String({
        maxLength: 64,
        description: 'Exchange with this scheduled shift of someone else: each takes the other’s.',
      }),
    ),
    withVersion: Type.Optional(Version),
  },
  { $id: 'ShiftSwapBody', additionalProperties: false },
);
export type ShiftSwapBody = Static<typeof ShiftSwapBody>;
export const ShiftSwapResult = Obj('ShiftSwapResult', {
  created: Type.Array(ref(RosterShift), {
    description: 'The new shifts, one for a hand-over and two for an exchange.',
  }),
});

// --- leave -------------------------------------------------------------------------------------

export const LeaveStatus = Enum(
  'LeaveStatus',
  ['requested', 'approved', 'rejected', 'cancelled'] as const,
  'requested -> approved | rejected | cancelled; approved -> cancelled.',
);

export const LEAVE_KINDS = ['annual', 'sick', 'casual', 'unpaid'] as const;
export const LeaveKind = Enum('LeaveKind', LEAVE_KINDS, 'What the leave is taken as.');
export const SelfApproval = Enum(
  'SelfApproval',
  ['never', 'sole_manager'] as const,
  'never: a second person always decides; sole_manager: the only person holding roster:manage may approve their own leave.',
);

export const RosterLeave = Obj('RosterLeave', {
  id: Type.String(),
  tenantId: Type.String(),
  userId: Type.String(),
  userName: Type.String(),
  startsAt: When,
  endsAt: When,
  kind: ref(LeaveKind),
  days: Type.Integer({ minimum: 1, description: 'Whole days, for the allowance.' }),
  status: ref(LeaveStatus),
  selfApproved: Type.Boolean(),
  decidedByName: Type.Optional(Type.String()),
  decidedAt: Type.Optional(When),
  version: Type.Integer({ minimum: 1 }),
});
export type RosterLeave = Static<typeof RosterLeave>;
export const RosterLeavePage = CursorPage(ref(RosterLeave), { $id: 'RosterLeavePage' });

export const RosterLeaveCreate = Type.Object(
  {
    startsAt: When,
    endsAt: Type.String({
      format: 'date-time',
      description: 'After the start, and at most 90 days later.',
    }),
    kind: Type.Optional(ref(LeaveKind)),
  },
  { $id: 'RosterLeaveCreate', additionalProperties: false },
);
export type RosterLeaveCreate = Static<typeof RosterLeaveCreate>;

export const RosterLeaveListQuery = Type.Object({
  from: Type.Optional(When),
  to: Type.Optional(When),
  userId: Type.Optional(Id),
  status: Type.Optional(ref(LeaveStatus)),
  cursor: Cursor,
  limit: Limit,
});
export const LeaveParams = Type.Object({ leaveId: Id });

export const LeaveAllowance = Obj('LeaveAllowance', {
  kind: ref(LeaveKind),
  days: Type.Integer({ minimum: 0, maximum: 366 }),
});
export const LeaveSettings = Obj('LeaveSettings', {
  selfApproval: ref(SelfApproval),
  allowances: Type.Array(ref(LeaveAllowance), {
    maxItems: 4,
    description: 'Days a year for each kind; a kind that is not listed has no limit.',
  }),
});
export type LeaveSettings = Static<typeof LeaveSettings>;

export const LeaveBalanceRow = Obj('LeaveBalanceRow', {
  kind: ref(LeaveKind),
  allowanceDays: Type.Optional(Type.Integer({ minimum: 0 })),
  usedDays: Type.Integer({ minimum: 0, description: 'Approved leave starting in the year.' }),
  pendingDays: Type.Integer({ minimum: 0, description: 'Requested, not yet decided.' }),
  remainingDays: Type.Optional(Type.Integer({ description: 'Allowance less used and pending.' })),
});
export const LeaveBalance = Obj('LeaveBalance', {
  userId: Type.String(),
  year: Type.Integer(),
  items: Type.Array(ref(LeaveBalanceRow)),
});
export const LeaveBalanceQuery = Type.Object({
  userId: Type.Optional(Id),
  year: Type.Optional(Type.Integer({ minimum: 2000, maximum: 2200 })),
});

// --- blood bank --------------------------------------------------------------------------------

export const BLOOD_GROUPS = ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'] as const;
export const BloodGroup = Enum('BloodGroup', BLOOD_GROUPS, 'ABO and Rh group.');
export const BLOOD_COMPONENTS = [
  'whole_blood',
  'red_cells',
  'plasma',
  'platelets',
  'cryo',
] as const;
export const BloodComponent = Enum('BloodComponent', BLOOD_COMPONENTS, 'What the unit holds.');
export const BLOOD_UNIT_STATUSES = [
  'collected',
  'testing',
  'available',
  'reserved',
  'issued',
  'transfused',
  'discarded',
  'expired',
] as const;
export type BloodUnitStatusValue = (typeof BLOOD_UNIT_STATUSES)[number];
export const BloodUnitStatus = Enum(
  'BloodUnitStatus',
  BLOOD_UNIT_STATUSES,
  'collected -> testing -> available -> reserved -> issued -> transfused. Discarded from any state before transfusion; available or reserved units past their date are expired; reserved goes back to available when released.',
);

export const ScreeningStatus = Enum(
  'ScreeningStatus',
  ['pending', 'cleared', 'reactive'] as const,
  'pending until the unit is screened; only cleared goes on to stock.',
);

export const BloodUnit = Obj('BloodUnit', {
  id: Type.String(),
  tenantId: Type.String(),
  unitNumber: Type.String(),
  bloodGroup: ref(BloodGroup),
  component: ref(BloodComponent),
  volumeMl: Type.Integer(),
  collectedAt: When,
  expiresAt: When,
  status: ref(BloodUnitStatus),
  screeningStatus: ref(ScreeningStatus),
  patientId: Type.Optional(
    Type.String({ description: 'The patient it is held for, issued to or went to.' }),
  ),
  version: Type.Integer({ minimum: 1 }),
});
export type BloodUnit = Static<typeof BloodUnit>;
export const BloodUnitPage = CursorPage(ref(BloodUnit), { $id: 'BloodUnitPage' });

export const BloodUnitEntry = Obj('BloodUnitEntry', {
  fromStatus: Type.Optional(ref(BloodUnitStatus)),
  toStatus: ref(BloodUnitStatus),
  patientId: Type.Optional(Type.String()),
  reason: Type.Optional(Type.String()),
  actorId: Type.String(),
  occurredAt: When,
});
export const BloodUnitDetail = Obj('BloodUnitDetail', {
  unit: ref(BloodUnit),
  history: Type.Array(ref(BloodUnitEntry), { description: 'Every move, oldest first.' }),
});

export const BloodUnitCreate = Type.Object(
  {
    unitNumber: Type.String({ minLength: 1, maxLength: 40, pattern: PLAIN_TEXT }),
    bloodGroup: ref(BloodGroup),
    component: ref(BloodComponent),
    volumeMl: Type.Integer({ minimum: 10, maximum: 1000 }),
    collectedAt: When,
    expiresAt: Type.String({ format: 'date-time', description: 'After the collection.' }),
  },
  { $id: 'BloodUnitCreate', additionalProperties: false },
);
export type BloodUnitCreate = Static<typeof BloodUnitCreate>;

export const BloodUnitMove = Type.Object(
  {
    to: StringEnum(
      ['testing', 'available', 'reserved', 'issued', 'transfused', 'discarded', 'expired'] as const,
      { description: 'The status to move to.' },
    ),
    version: Version,
    patientId: Type.Optional(
      Type.String({ maxLength: 64, description: 'Required to reserve a unit.' }),
    ),
    encounterId: Type.Optional(
      Type.String({
        maxLength: 64,
        description: 'Issuing only: the visit the unit goes to, and is charged to with a service.',
      }),
    ),
    serviceId: Type.Optional(
      Type.String({
        maxLength: 64,
        description:
          'Issuing only: the priced service the unit is charged as. Billing posts it to the visit.',
      }),
    ),
    reason: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 500,
        pattern: PLAIN_TEXT,
        description:
          'Required to discard, and for a unit that failed its tests. Kept with the move.',
      }),
    ),
  },
  { $id: 'BloodUnitMove', additionalProperties: false },
);
export type BloodUnitMove = Static<typeof BloodUnitMove>;

export const BloodUnitListQuery = Type.Object({
  status: Type.Optional(ref(BloodUnitStatus)),
  bloodGroup: Type.Optional(ref(BloodGroup)),
  component: Type.Optional(ref(BloodComponent)),
  patientId: Type.Optional(Id),
  cursor: Cursor,
  limit: Limit,
});
export const BloodUnitParams = Type.Object({ unitId: Id });

export const BloodStockRow = Obj('BloodStockRow', {
  bloodGroup: ref(BloodGroup),
  component: ref(BloodComponent),
  available: Type.Integer({ description: 'Units cleared and not past their date.' }),
  reserved: Type.Integer(),
  nextExpiry: Type.Optional(When),
});
export const BloodStock = Obj('BloodStock', { items: Type.Array(ref(BloodStockRow)) });

// --- donors, screening, patient blood group and cross-match (#585) ------------------------------

export const DonorSex = Enum(
  'DonorSex',
  ['female', 'male', 'other'] as const,
  'As on the donor form.',
);
export const DonorStatus = Enum(
  'DonorStatus',
  ['active', 'deferred'] as const,
  'deferred while a temporary deferral runs, or for good.',
);
export const ScreeningResult = Enum(
  'ScreeningResult',
  ['negative', 'reactive'] as const,
  'The result of one infection test.',
);
export const CrossmatchResult = Enum(
  'CrossmatchResult',
  ['compatible', 'incompatible'] as const,
  'The result of a cross-match.',
);

const DONOR_FIELDS = {
  id: Type.String(),
  tenantId: Type.String(),
  donorNumber: Type.String(),
  sex: ref(DonorSex),
  bloodGroup: ref(BloodGroup),
  status: ref(DonorStatus),
  deferredUntil: Type.Optional(When),
  deferredPermanent: Type.Boolean(),
  lastDonatedAt: Type.Optional(When),
  version: Type.Integer({ minimum: 1 }),
};

/** In a list: the name and phone masked, the birth date left out. */
export const BloodDonorSummary = Obj('BloodDonorSummary', {
  ...DONOR_FIELDS,
  maskedName: Type.String({ description: 'Initials and dots, never the full name.' }),
  maskedPhone: Type.Optional(Type.String()),
});
export const BloodDonorPage = CursorPage(ref(BloodDonorSummary), { $id: 'BloodDonorPage' });

export const BloodCollection = Obj('BloodCollection', {
  id: Type.String(),
  donorId: Type.String(),
  collectedAt: When,
  volumeMl: Type.Integer(),
  unitIds: Type.Array(Type.String()),
});
export const BloodDonor = Obj('BloodDonor', {
  ...DONOR_FIELDS,
  fullName: Type.String(),
  dateOfBirth: Type.String({ format: 'date' }),
  phone: Type.Optional(Type.String()),
  deferralReason: Type.Optional(Type.String()),
  collections: Type.Array(ref(BloodCollection), { description: 'Newest first.' }),
});

export const BloodDonorCreate = Type.Object(
  {
    fullName: Type.String({ minLength: 1, maxLength: 100, pattern: PLAIN_TEXT }),
    dateOfBirth: Type.String({ format: 'date', description: 'Age 18 to 65 (422 `donor_age`).' }),
    sex: ref(DonorSex),
    bloodGroup: ref(BloodGroup),
    phone: Type.Optional(Type.String({ minLength: 4, maxLength: 20, pattern: PLAIN_TEXT })),
  },
  { $id: 'BloodDonorCreate', additionalProperties: false },
);
export type BloodDonorCreate = Static<typeof BloodDonorCreate>;

export const BloodDonorUpdate = Type.Object(
  {
    expectedVersion: Type.Integer({ minimum: 1, description: 'The version the caller read.' }),
    fullName: Type.Optional(Type.String({ minLength: 1, maxLength: 100, pattern: PLAIN_TEXT })),
    dateOfBirth: Type.Optional(Type.String({ format: 'date' })),
    sex: Type.Optional(ref(DonorSex)),
    phone: Type.Optional(
      Type.Unsafe<string | null>({
        type: ['string', 'null'],
        minLength: 4,
        maxLength: 20,
        pattern: PLAIN_TEXT,
        description: 'Null clears the phone.',
      }),
    ),
  },
  { $id: 'BloodDonorUpdate', additionalProperties: false },
);
export type BloodDonorUpdate = Static<typeof BloodDonorUpdate>;

export const BloodDonorSearch = Type.Object(
  {
    q: Type.Optional(
      Type.String({ maxLength: 100, description: 'Part of the name, or the donor number.' }),
    ),
    bloodGroup: Type.Optional(ref(BloodGroup)),
    status: Type.Optional(ref(DonorStatus)),
    cursor: Cursor,
    limit: Limit,
  },
  { $id: 'BloodDonorSearch', additionalProperties: false },
);
export type BloodDonorSearch = Static<typeof BloodDonorSearch>;
export const BloodDonorParams = Type.Object({ donorId: Id });

export const BloodDonorDefer = Type.Object(
  {
    reason: Type.String({ minLength: 1, maxLength: 500, pattern: PLAIN_TEXT }),
    until: Type.Optional(
      Type.String({
        format: 'date-time',
        description: 'When the deferral ends. Without it the deferral is permanent.',
      }),
    ),
  },
  { $id: 'BloodDonorDefer', additionalProperties: false },
);
export type BloodDonorDefer = Static<typeof BloodDonorDefer>;

export const BloodCollectionCreate = Type.Object(
  {
    donorId: Id,
    collectedAt: Type.Optional(When),
    volumeMl: Type.Integer({ minimum: 50, maximum: 1000 }),
    units: Type.Array(
      Type.Object(
        {
          unitNumber: Type.String({ minLength: 1, maxLength: 40, pattern: PLAIN_TEXT }),
          component: ref(BloodComponent),
          volumeMl: Type.Integer({ minimum: 10, maximum: 1000 }),
          expiresAt: When,
        },
        { additionalProperties: false },
      ),
      { minItems: 1, maxItems: 4 },
    ),
  },
  { $id: 'BloodCollectionCreate', additionalProperties: false },
);
export type BloodCollectionCreate = Static<typeof BloodCollectionCreate>;

export const BloodScreeningCreate = Type.Object(
  {
    hiv: ref(ScreeningResult),
    hbv: ref(ScreeningResult),
    hcv: ref(ScreeningResult),
    syphilis: ref(ScreeningResult),
    malaria: ref(ScreeningResult),
  },
  { $id: 'BloodScreeningCreate', additionalProperties: false },
);
export type BloodScreeningCreate = Static<typeof BloodScreeningCreate>;
export const BloodScreening = Obj('BloodScreening', {
  id: Type.String(),
  unitId: Type.String(),
  hiv: ref(ScreeningResult),
  hbv: ref(ScreeningResult),
  hcv: ref(ScreeningResult),
  syphilis: ref(ScreeningResult),
  malaria: ref(ScreeningResult),
  outcome: Type.Union([Type.Literal('cleared'), Type.Literal('reactive')]),
  screenedBy: Type.String(),
  screenedAt: When,
});

export const PatientBloodGroupEntry = Obj('PatientBloodGroupEntry', {
  bloodGroup: ref(BloodGroup),
  reason: Type.Optional(Type.String()),
  recordedBy: Type.String(),
  recordedAt: When,
  fromPatientId: Type.Optional(
    Type.String({
      description:
        'Present when the entry was recorded on a record merged into this patient (#936): that record.',
    }),
  ),
});
export const PatientBloodGroup = Obj('PatientBloodGroup', {
  patientId: Type.String(),
  bloodGroup: Type.Optional(ref(BloodGroup)),
  history: Type.Array(ref(PatientBloodGroupEntry), { description: 'Newest first.' }),
});
export const PatientBloodGroupSet = Type.Object(
  {
    bloodGroup: ref(BloodGroup),
    reason: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 500,
        pattern: PLAIN_TEXT,
        description: 'Required when the group differs from the one on record.',
      }),
    ),
  },
  { $id: 'PatientBloodGroupSet', additionalProperties: false },
);
export type PatientBloodGroupSet = Static<typeof PatientBloodGroupSet>;
export const PatientParams = Type.Object({ patientId: Id });

export const BloodCrossmatchCreate = Type.Object(
  {
    patientId: Id,
    result: ref(CrossmatchResult),
  },
  { $id: 'BloodCrossmatchCreate', additionalProperties: false },
);
export type BloodCrossmatchCreate = Static<typeof BloodCrossmatchCreate>;
export const BloodCrossmatch = Obj('BloodCrossmatch', {
  id: Type.String(),
  unitId: Type.String(),
  patientId: Type.String(),
  result: ref(CrossmatchResult),
  performedBy: Type.String(),
  performedAt: When,
  validUntil: When,
});

export const CompatibleUnitsRequest = Type.Object(
  {
    patientId: Id,
    component: ref(BloodComponent),
  },
  { $id: 'CompatibleUnitsRequest', additionalProperties: false },
);
export type CompatibleUnitsRequest = Static<typeof CompatibleUnitsRequest>;
export const CompatibleUnit = Obj('CompatibleUnit', {
  unit: ref(BloodUnit),
  crossmatch: Type.Optional(ref(BloodCrossmatch)),
  crossmatchValid: Type.Boolean({
    description:
      'A compatible cross-match for this patient is on record and still within 72 hours.',
  }),
});
export const CompatibleUnits = Obj('CompatibleUnits', {
  patientBloodGroup: Type.Optional(ref(BloodGroup)),
  items: Type.Array(ref(CompatibleUnit), { description: 'Soonest expiry first.' }),
});

export type BloodDonor = Static<typeof BloodDonor>;
export type BloodDonorSummary = Static<typeof BloodDonorSummary>;
export type BloodCollection = Static<typeof BloodCollection>;
export type PatientBloodGroup = Static<typeof PatientBloodGroup>;
export type BloodCrossmatch = Static<typeof BloodCrossmatch>;

// --- transfusion reactions and the trace (#585, part B) --------------------------------------

export const REACTION_SEVERITIES = ['mild', 'moderate', 'severe'] as const;
export const ReactionSeverity = Enum(
  'ReactionSeverity',
  REACTION_SEVERITIES,
  'How bad a transfusion reaction is. It can be raised later, never lowered.',
);
export const ReactionKind = Enum(
  'ReactionKind',
  ['febrile', 'allergic', 'hemolytic', 'trali', 'taco', 'other'] as const,
  'The kind of reaction: febrile, allergic, hemolytic, transfusion-related acute lung injury (trali), transfusion-associated circulatory overload (taco) or other.',
);
const ActionsText = Type.String({ minLength: 1, maxLength: 2000, pattern: PLAIN_TEXT });

export const TransfusionReactionUpdate = Obj('TransfusionReactionUpdate', {
  id: Type.String(),
  note: Type.String(),
  severity: Type.Optional(ref(ReactionSeverity)),
  recordedBy: Type.String(),
  recordedAt: When,
});
export const TransfusionReaction = Obj('TransfusionReaction', {
  id: Type.String(),
  unitId: Type.String(),
  patientId: Type.String(),
  encounterId: Type.Optional(Type.String()),
  transfusedAt: When,
  onsetAt: When,
  kind: ref(ReactionKind),
  severity: ref(ReactionSeverity),
  currentSeverity: ref(ReactionSeverity),
  actions: Type.String(),
  reportedBy: Type.String(),
  createdAt: When,
  updates: Type.Array(ref(TransfusionReactionUpdate), { description: 'Oldest first.' }),
  heldUnitIds: Type.Optional(
    Type.Array(Type.String(), {
      description:
        'Only in the answer to recording or updating: the sibling units of the same collection that were discarded by this call.',
    }),
  ),
});
export const TransfusionReactionPage = CursorPage(ref(TransfusionReaction), {
  $id: 'TransfusionReactionPage',
});
export const TransfusionReactionCreate = Type.Object(
  {
    unitId: Id,
    patientId: Id,
    encounterId: Type.Optional(Id),
    transfusedAt: When,
    onsetAt: Type.String({ format: 'date-time', description: 'Not before `transfusedAt`.' }),
    kind: ref(ReactionKind),
    severity: ref(ReactionSeverity),
    actions: ActionsText,
  },
  { $id: 'TransfusionReactionCreate', additionalProperties: false },
);
export type TransfusionReactionCreate = Static<typeof TransfusionReactionCreate>;
export const TransfusionReactionUpdateCreate = Type.Object(
  { note: ActionsText, severity: Type.Optional(ref(ReactionSeverity)) },
  { $id: 'TransfusionReactionUpdateCreate', additionalProperties: false },
);
export type TransfusionReactionUpdateCreate = Static<typeof TransfusionReactionUpdateCreate>;
export const TransfusionReactionListQuery = Type.Object({
  unitId: Type.Optional(Id),
  patientId: Type.Optional(Id),
  severity: Type.Optional(ref(ReactionSeverity)),
  cursor: Cursor,
  limit: Limit,
});
export const ReactionParams = Type.Object({ reactionId: Id });

export const TraceDonor = Obj('TraceDonor', {
  id: Type.String(),
  donorNumber: Type.String(),
  bloodGroup: ref(BloodGroup),
  fullName: Type.Optional(
    Type.String({ description: 'Only for a caller who holds bloodDonor:read.' }),
  ),
});
export const BloodUnitTrace = Obj('BloodUnitTrace', {
  unit: ref(BloodUnit),
  donor: Type.Optional(ref(TraceDonor)),
  collectionId: Type.Optional(Type.String()),
  collectedAt: Type.Optional(When),
  screeningOutcome: Type.Optional(Type.Union([Type.Literal('cleared'), Type.Literal('reactive')])),
  history: Type.Array(ref(BloodUnitEntry), { description: 'Every move, oldest first.' }),
  crossmatches: Type.Array(ref(BloodCrossmatch), { description: 'Newest first.' }),
  recipientPatientId: Type.Optional(
    Type.String({ description: 'The patient the unit went to: an id, never a name.' }),
  ),
  reactions: Type.Array(ref(TransfusionReaction), { description: 'Oldest first.' }),
});
export const TraceUnit = Obj('TraceUnit', {
  unit: ref(BloodUnit),
  collectionId: Type.Optional(Type.String()),
  recipientPatientId: Type.Optional(Type.String()),
  reactionCount: Type.Integer({ minimum: 0 }),
  worstSeverity: Type.Optional(ref(ReactionSeverity)),
});
export const BloodDonorTrace = Obj('BloodDonorTrace', {
  donor: ref(TraceDonor),
  units: Type.Array(ref(TraceUnit), { description: 'Newest collection first, at most 200.' }),
});
export type TransfusionReaction = Static<typeof TransfusionReaction>;

// --- ambulances --------------------------------------------------------------------------------

export const AmbulanceKind = Enum(
  'AmbulanceKind',
  ['basic', 'advanced', 'neonatal'] as const,
  'How well equipped an ambulance is.',
);
export const AmbulanceStatus = Enum(
  'AmbulanceStatus',
  ['available', 'on_trip', 'out_of_service'] as const,
  'on_trip is set by dispatching and cleared when the trip ends; out_of_service is set by hand.',
);
export const Ambulance = Obj('Ambulance', {
  id: Type.String(),
  tenantId: Type.String(),
  registration: Type.String(),
  kind: ref(AmbulanceKind),
  status: ref(AmbulanceStatus),
  version: Type.Integer({ minimum: 1 }),
});
export type Ambulance = Static<typeof Ambulance>;
export const AmbulancePage = CursorPage(ref(Ambulance), { $id: 'AmbulancePage' });

export const AmbulanceCreate = Type.Object(
  {
    registration: Type.String({ minLength: 1, maxLength: 20, pattern: PLAIN_TEXT }),
    kind: ref(AmbulanceKind),
  },
  { $id: 'AmbulanceCreate', additionalProperties: false },
);
export type AmbulanceCreate = Static<typeof AmbulanceCreate>;

export const AmbulanceServiceChange = Type.Object(
  {
    status: StringEnum(['available', 'out_of_service'] as const, {
      description: 'Only these two are set by hand.',
    }),
    version: Version,
  },
  { $id: 'AmbulanceServiceChange', additionalProperties: false },
);
export type AmbulanceServiceChange = Static<typeof AmbulanceServiceChange>;
export const AmbulanceParams = Type.Object({ ambulanceId: Id });
export const AmbulanceListQuery = Type.Object({
  status: Type.Optional(ref(AmbulanceStatus)),
  cursor: Cursor,
  limit: Limit,
});

export const TripStatus = Enum(
  'AmbulanceTripStatus',
  ['requested', 'dispatched', 'picked_up', 'completed', 'cancelled'] as const,
  'requested -> dispatched -> picked_up -> completed; cancelled before the pick-up.',
);
export const CrewRole = Enum(
  'AmbulanceCrewRole',
  ['driver', 'paramedic', 'attendant'] as const,
  'What a crew member does on the trip; at most one driver.',
);
export const AmbulanceCrewMember = Obj('AmbulanceCrewMember', {
  userId: Type.String(),
  userName: Type.String(),
  duty: ref(CrewRole),
});
export const AmbulanceTrip = Obj('AmbulanceTrip', {
  id: Type.String(),
  tenantId: Type.String(),
  patientId: Type.Optional(Type.String()),
  encounterId: Type.Optional(Type.String({ description: 'The visit the trip is charged to.' })),
  serviceId: Type.Optional(
    Type.String({ description: 'The priced service the trip is charged as.' }),
  ),
  serviceName: Type.Optional(Type.String()),
  ambulanceId: Type.Optional(Type.String()),
  ambulanceRegistration: Type.Optional(Type.String()),
  pickup: Type.String(),
  destination: Type.String(),
  status: ref(TripStatus),
  requestedAt: When,
  dispatchedAt: Type.Optional(When),
  pickedUpAt: Type.Optional(When),
  finishedAt: Type.Optional(When),
  crew: Type.Array(ref(AmbulanceCrewMember), {
    description: 'Named when the trip is dispatched; empty before, or when none was named.',
  }),
  version: Type.Integer({ minimum: 1 }),
});
export type AmbulanceTrip = Static<typeof AmbulanceTrip>;
export const AmbulanceTripPage = CursorPage(ref(AmbulanceTrip), { $id: 'AmbulanceTripPage' });

export const AmbulanceTripCreate = Type.Object(
  {
    patientId: Type.Optional(
      Type.String({ maxLength: 64, description: 'Left out for an emergency with no record yet.' }),
    ),
    encounterId: Type.Optional(
      Type.String({ maxLength: 64, description: 'A visit of the patient; needs a patientId.' }),
    ),
    serviceId: Type.Optional(
      Type.String({ maxLength: 64, description: 'Charged to the visit when the trip completes.' }),
    ),
    pickup: Type.String({ minLength: 1, maxLength: 300, pattern: PLAIN_TEXT }),
    destination: Type.String({ minLength: 1, maxLength: 300, pattern: PLAIN_TEXT }),
  },
  { $id: 'AmbulanceTripCreate', additionalProperties: false },
);
export type AmbulanceTripCreate = Static<typeof AmbulanceTripCreate>;

export const AmbulanceTripMove = Type.Object(
  {
    to: StringEnum(['dispatched', 'picked_up', 'completed', 'cancelled'] as const, {
      description: 'The status to move to.',
    }),
    version: Version,
    ambulanceId: Type.Optional(
      Type.String({ maxLength: 64, description: 'Required to dispatch.' }),
    ),
    crew: Type.Optional(
      Type.Array(
        Type.Object(
          {
            userId: Type.String({ maxLength: 64 }),
            duty: StringEnum(['driver', 'paramedic', 'attendant'] as const),
          },
          { additionalProperties: false },
        ),
        { maxItems: 8, description: 'Only when dispatching: who goes. At most one driver.' },
      ),
    ),
  },
  { $id: 'AmbulanceTripMove', additionalProperties: false },
);
export type AmbulanceTripMove = Static<typeof AmbulanceTripMove>;
export const TripParams = Type.Object({ tripId: Id });
export const TripListQuery = Type.Object({
  status: Type.Optional(ref(TripStatus)),
  ambulanceId: Type.Optional(Id),
  cursor: Cursor,
  limit: Limit,
});

// --- cleaning tasks ----------------------------------------------------------------------------

export const CleaningKind = Enum(
  'CleaningKind',
  ['discharge', 'routine'] as const,
  'discharge is made when a patient leaves a bed; routine is asked for.',
);
export const CleaningStatus = Enum(
  'CleaningTaskStatus',
  ['open', 'in_progress', 'done', 'cancelled'] as const,
  'open -> in_progress -> done; cancelled before it is done. Done makes the bed available.',
);
export const CleaningTask = Obj('CleaningTask', {
  id: Type.String(),
  tenantId: Type.String(),
  bedId: Type.String(),
  bedNumber: Type.String(),
  wardId: Type.String(),
  wardName: Type.String(),
  kind: ref(CleaningKind),
  status: ref(CleaningStatus),
  assignedTo: Type.Optional(Type.String()),
  assignedToName: Type.Optional(Type.String()),
  createdAt: When,
  startedAt: Type.Optional(When),
  finishedAt: Type.Optional(When),
  version: Type.Integer({ minimum: 1 }),
});
export type CleaningTask = Static<typeof CleaningTask>;
export const CleaningTaskPage = CursorPage(ref(CleaningTask), { $id: 'CleaningTaskPage' });

export const CleaningTaskCreate = Type.Object(
  { bedId: Id, assignedTo: Type.Optional(Id) },
  { $id: 'CleaningTaskCreate', additionalProperties: false },
);
export type CleaningTaskCreate = Static<typeof CleaningTaskCreate>;

export const CleaningTaskMove = Type.Object(
  {
    to: StringEnum(['in_progress', 'done', 'cancelled'] as const, {
      description: 'The status to move to.',
    }),
    version: Version,
  },
  { $id: 'CleaningTaskMove', additionalProperties: false },
);
export type CleaningTaskMove = Static<typeof CleaningTaskMove>;
export const CleaningTaskParams = Type.Object({ taskId: Id });
export const CleaningTaskListQuery = Type.Object({
  status: Type.Optional(ref(CleaningStatus)),
  wardId: Type.Optional(Id),
  cursor: Cursor,
  limit: Limit,
});

export const OPERATIONS_SCHEMAS = [
  ShiftKind,
  ShiftStatus,
  RosterShift,
  RosterShiftPage,
  RosterShiftCreate,
  ShiftTemplate,
  ShiftTemplatePage,
  ShiftTemplateCreate,
  CopyWeekBody,
  CopyWeekSkipReason,
  CopyWeekResult,
  ShiftSwapBody,
  ShiftSwapResult,
  LeaveStatus,
  LeaveKind,
  SelfApproval,
  LeaveAllowance,
  LeaveSettings,
  LeaveBalanceRow,
  LeaveBalance,
  RosterLeave,
  RosterLeavePage,
  RosterLeaveCreate,
  BloodGroup,
  BloodComponent,
  BloodUnitStatus,
  ScreeningStatus,
  BloodUnit,
  BloodUnitPage,
  BloodUnitEntry,
  BloodUnitDetail,
  BloodUnitCreate,
  BloodUnitMove,
  BloodStockRow,
  BloodStock,
  DonorSex,
  DonorStatus,
  ScreeningResult,
  CrossmatchResult,
  BloodDonorSummary,
  BloodDonorPage,
  BloodCollection,
  BloodDonor,
  BloodDonorCreate,
  BloodDonorSearch,
  BloodDonorUpdate,
  BloodDonorDefer,
  BloodCollectionCreate,
  BloodScreeningCreate,
  BloodScreening,
  PatientBloodGroupEntry,
  PatientBloodGroup,
  PatientBloodGroupSet,
  BloodCrossmatchCreate,
  BloodCrossmatch,
  CompatibleUnitsRequest,
  CompatibleUnit,
  CompatibleUnits,
  ReactionSeverity,
  ReactionKind,
  TransfusionReactionUpdate,
  TransfusionReaction,
  TransfusionReactionPage,
  TransfusionReactionCreate,
  TransfusionReactionUpdateCreate,
  TraceDonor,
  BloodUnitTrace,
  TraceUnit,
  BloodDonorTrace,
  AmbulanceKind,
  AmbulanceStatus,
  CrewRole,
  AmbulanceCrewMember,
  Ambulance,
  AmbulancePage,
  AmbulanceCreate,
  AmbulanceServiceChange,
  TripStatus,
  AmbulanceTrip,
  AmbulanceTripPage,
  AmbulanceTripCreate,
  AmbulanceTripMove,
  CleaningKind,
  CleaningStatus,
  CleaningTask,
  CleaningTaskPage,
  CleaningTaskCreate,
  CleaningTaskMove,
] as const;

// --- recall of a reactive donor's cleared units (#935) -----------------------------------------

export const BloodRecall = Obj('BloodRecall', {
  id: Type.String(),
  unitId: Type.String(),
  donorId: Type.String(),
  patientId: Type.Optional(
    Type.String({ description: 'The patient the unit went to: an id, never a name.' }),
  ),
  unitStatus: StringEnum(['issued', 'transfused'] as const),
  triggerUnitId: Type.String({
    description: 'The unit whose reactive screening caused the recall.',
  }),
  reason: Type.String(),
  flaggedBy: Type.String(),
  flaggedAt: When,
  followedUpBy: Type.Optional(Type.String()),
  followedUpAt: Type.Optional(When),
  followUpNote: Type.Optional(Type.String()),
});
export type BloodRecall = Static<typeof BloodRecall>;
export const BloodRecallPage = CursorPage(ref(BloodRecall), { $id: 'BloodRecallPage' });
export const BloodRecallListQuery = Type.Object({
  open: Type.Optional(Type.Boolean({ description: 'True: only recalls not yet followed up.' })),
  donorId: Type.Optional(Id),
  cursor: Cursor,
  limit: Limit,
});
export const BloodRecallParams = Type.Object({ recallId: Id });
export const BloodRecallFollowUp = Type.Object(
  {
    note: ActionsText,
  },
  { $id: 'BloodRecallFollowUp', additionalProperties: false },
);

export const RECALL_SCHEMAS = [BloodRecall, BloodRecallPage, BloodRecallFollowUp];
