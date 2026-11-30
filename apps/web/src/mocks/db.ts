import type { components } from '@mediflow/contract';

type Schemas = components['schemas'];
type TenantDto = Schemas['Tenant'];
type PermissionGrantDto = Schemas['PermissionGrant'];
export type SessionDto = Schemas['Session'];
export type AccessPolicyDto = Schemas['AccessPolicy'];

/**
 * In-memory mock backend data. Synthetic only: never copy real hospital, staff or patient data
 * here. Two hospitals differ in locale, timezone, currency, theme and enabled modules, so tenant
 * isolation and tenant-aware formatting can be exercised without a backend.
 */
export const TENANT_IDS = { hospital: 'tenant_1', clinic: 'tenant_2' } as const;

const initialTenants: Record<string, TenantDto> = {
  [TENANT_IDS.hospital]: {
    id: TENANT_IDS.hospital,
    slug: 'sample-hospital',
    name: 'Sample Hospital',
    locale: 'en-IN',
    timezone: 'Asia/Kolkata',
    currency: 'INR',
    theme: { primary: '#0f766e' },
    // Printed on the letterhead. Not a real place.
    address: '12 Sample Road, Indiranagar\nBengaluru 560038, Karnataka',
    phone: '+91 80 4000 0000',
    registrationNumber: 'KA-CE-0000',
    gstin: '29ABCDE1234F1Z5',
    features: {
      patients: true,
      appointments: true,
      queue: true,
      triage: true,
      clinical: true,
      laboratory: true,
      radiology: true,
      documents: true,
      consents: true,
      records: true,
      roster: true,
      pharmacy: true,
      inventory: true,
      purchasing: true,
      billing: true,
      reports: true,
      audit_log: true,
      notices: true,
      departments: true,
      doctors: true,
      drugs: true,
      lab_tests: true,
      codes: true,
      services: true,
      staff: true,
      roles: true,
      templates: true,
      wards: true,
      admissions: true,
      housekeeping: true,
      nursing: true,
      ambulance: true,
      theatre: true,
      emergency: true,
      bloodbank: true,
      insurance: true,
      imports: true,
      ui_examples: true,
    },
    auth: { mode: 'password', idleTimeoutMinutes: 30 },
    status: 'active',
  },
  // A small OPD clinic: diagnostics and pharmacy are switched off.
  [TENANT_IDS.clinic]: {
    id: TENANT_IDS.clinic,
    slug: 'riverside-clinic',
    name: 'Riverside Clinic',
    locale: 'en-GB',
    timezone: 'Asia/Dubai',
    currency: 'AED',
    theme: { primary: '#4338ca', logoUrl: '/favicon.svg' },
    // No registration number: a clinic's letterhead may have less.
    address: 'Unit 4, Riverside Walk, Dubai',
    phone: '+971 4 000 0000',
    features: {
      patients: true,
      appointments: true,
      queue: true,
      triage: true,
      clinical: true,
      laboratory: false,
      radiology: false,
      pharmacy: false,
      inventory: false,
      purchasing: false,
      billing: true,
      reports: false,
      notices: false,
      departments: true,
      doctors: true,
      drugs: true,
      lab_tests: true,
      codes: true,
      services: true,
      staff: true,
      roles: true,
      templates: true,
      wards: true,
    },
    // A shared front-desk PC: the clinic asks for a shorter idle time.
    auth: { mode: 'password', idleTimeoutMinutes: 15 },
    status: 'active',
  },
};

const ADMIN: PermissionGrantDto[] = [
  { permission: 'patient:read' },
  // Field-level: full phone, email and address. Without it they are masked or left out.
  { permission: 'patient.contact:read' },
  { permission: 'patient:create' },
  { permission: 'patient:update' },
  { permission: 'patient:delete' },
  // Patients loaded in bulk from a file, in the import centre.
  { permission: 'patient:import' },
  // Merges a duplicate record into another (#558); the admin's alone by default.
  { permission: 'patient:merge' },
  // Undoes a merge within the hospital's window (#870); the admin's alone by default.
  { permission: 'patient:unmerge' },
  { permission: 'appointment:read' },
  { permission: 'appointment:create' },
  { permission: 'appointment:update' },
  { permission: 'queue:read' },
  { permission: 'queue:create' },
  { permission: 'queue:call' },
  { permission: 'queue:cancel' },
  { permission: 'vitals:read' },
  { permission: 'vitals:record' },
  // Editing the normal ranges is the hospital admin's alone, as the API's defaults give it.
  { permission: 'vitals:configure' },
  { permission: 'allergy:read' },
  { permission: 'allergy:update' },
  { permission: 'clinical:read' },
  { permission: 'clinical:write' },
  // The consultation (#80): the admin holds all of it, as the API's defaults give it.
  { permission: 'encounter:read' },
  { permission: 'encounter:create' },
  { permission: 'encounter:update' },
  { permission: 'clinicalNote:read' },
  { permission: 'clinicalNote:write' },
  { permission: 'diagnosis:read' },
  { permission: 'diagnosis:write' },
  { permission: 'prescription:read' },
  { permission: 'prescription:create' },
  { permission: 'encounter:print' },
  { permission: 'opdSheet:print' },
  { permission: 'encounter:recordPaper' },
  { permission: 'order:read' },
  { permission: 'order:create' },
  { permission: 'order:update' },
  { permission: 'order:cancel' },
  { permission: 'order:markOutside' },
  // What happens next (#88): referrals, and the follow-up and its due list.
  { permission: 'referral:read' },
  { permission: 'referral:create' },
  { permission: 'followUp:read' },
  { permission: 'followUp:create' },
  // Prescription sets and favourite medicines (#394), as the API's defaults give them.
  { permission: 'prescriptionSet:read' },
  { permission: 'prescriptionSet:manage' },
  { permission: 'prescriptionSet:manageShared' },
  // The laboratory (#90): the admin holds all of it, as the clinical defaults give it.
  { permission: 'labSample:read' },
  { permission: 'labSample:collect' },
  { permission: 'labSample:receive' },
  { permission: 'labSample:reject' },
  // Outsourced tests (#94): sent to a partner laboratory and its report back.
  { permission: 'labSample:outsource' },
  { permission: 'labSample:markOutside' },
  // Its results (#91): entered, verified and corrected.
  { permission: 'labResult:read' },
  { permission: 'labResult:enter' },
  { permission: 'labResult:verify' },
  { permission: 'labResult:acknowledge' },
  { permission: 'labReport:print' },
  // Radiology (#96): the worklist, scheduling and performing studies.
  { permission: 'imagingStudy:read' },
  { permission: 'imagingStudy:schedule' },
  { permission: 'imagingStudy:perform' },
  { permission: 'imagingStudy:markOutside' },
  { permission: 'imagingReport:read' },
  { permission: 'imagingReport:write' },
  { permission: 'imagingReport:sign' },
  // Patient documents (#189), as the API's defaults give them to the admin.
  { permission: 'document:read' },
  { permission: 'document:upload' },
  { permission: 'document:retire' },
  { permission: 'documentRetention:read' },
  { permission: 'documentRetention:manage' },
  // Consents and certificates (MR-02).
  { permission: 'consent:read' },
  { permission: 'consent:sign' },
  { permission: 'consent:withdraw' },
  { permission: 'certificate:read' },
  { permission: 'certificate:issue' },
  { permission: 'certificate:configure' },
  // Duty roster (OP-01).
  { permission: 'roster:read' },
  { permission: 'roster:manage' },
  { permission: 'roster:requestLeave' },
  // The records desk (MR-04).
  { permission: 'medicalRecord:read' },
  { permission: 'medicalRecord:code' },
  { permission: 'medicalRecord:transcribe' },
  { permission: 'medicalRecord:assign' },
  { permission: 'recordRequest:read' },
  { permission: 'recordRequest:manage' },
  { permission: 'correction:read' },
  { permission: 'correction:request' },
  { permission: 'correction:decide' },
  // Inventory (#102): stock, adjustments asked for and approved, and the places.
  { permission: 'stock:read' },
  { permission: 'stock:adjust' },
  { permission: 'stock:approve' },
  { permission: 'stockLocation:manage' },
  // Indents (#105): a place asks a store, someone else approves, the store issues.
  { permission: 'indent:read' },
  { permission: 'indent:create' },
  { permission: 'indent:approve' },
  { permission: 'indent:issue' },
  // Purchasing (#103): suppliers, orders approved by a second person, goods received and returned.
  { permission: 'supplier:read' },
  { permission: 'supplier:manage' },
  { permission: 'purchaseOrder:read' },
  { permission: 'purchaseOrder:create' },
  { permission: 'purchaseOrder:approve' },
  { permission: 'goodsReceipt:create' },
  { permission: 'purchaseReturn:create' },
  // The pharmacy (#100): the queue and dispensing; counter sales and the drug register (#101);
  // returns of dispenses (#104).
  { permission: 'dispense:read' },
  { permission: 'dispense:create' },
  { permission: 'dispense:markOutside' },
  { permission: 'dispense:return' },
  { permission: 'sale:read' },
  { permission: 'sale:create' },
  { permission: 'sale:return' },
  { permission: 'drugRegister:read' },
  { permission: 'billing:read' },
  { permission: 'billing:create' },
  { permission: 'billing:refund' },
  // The invoice builder (#109): the admin holds all of it, as the billing API's defaults will.
  { permission: 'charge:read' },
  { permission: 'charge:create' },
  { permission: 'invoice:read' },
  { permission: 'invoice:create' },
  { permission: 'invoice:issue' },
  { permission: 'invoice:print' },
  { permission: 'invoice:adjust' },
  { permission: 'charge:void' },
  { permission: 'invoice:discard' },
  { permission: 'dischargePolicy:manage' },
  { permission: 'dischargeBill:override' },
  // Payments (#111).
  { permission: 'payment:read' },
  { permission: 'payment:create' },
  { permission: 'payment:refund' },
  // Credit notes (#112).
  { permission: 'creditNote:create' },
  // The cash register (#118): the admin sees every session and works a drawer too.
  { permission: 'cashRegister:read' },
  { permission: 'cashRegister:manage' },
  // Tax rates (#119).
  { permission: 'taxRate:manage' },
  // Package contents (#117).
  { permission: 'package:manage' },
  // Discounts (#116): the admin gives, approves and sets the limit.
  { permission: 'discount:apply' },
  { permission: 'discount:approve' },
  { permission: 'discount:manage' },
  { permission: 'report:read' },
  { permission: 'report:export' },
  // The hospital's own audit log (#1066).
  { permission: 'auditLog:read' },
  { permission: 'auditLog:export' },
  { permission: 'user:manage' },
  { permission: 'role:read' },
  { permission: 'role:manage' },
  { permission: 'hospitalProfile:read' },
  { permission: 'hospitalProfile:manage' },
  { permission: 'notice:read' },
  { permission: 'notice:manage' },
  { permission: 'department:read' },
  { permission: 'department:manage' },
  { permission: 'doctor:read' },
  { permission: 'doctor:manage' },
  { permission: 'service:read' },
  { permission: 'service:manage' },
  { permission: 'drug:read' },
  { permission: 'drug:manage' },
  { permission: 'labTest:read' },
  { permission: 'labTest:manage' },
  { permission: 'ward:read' },
  { permission: 'ward:manage' },
  { permission: 'admission:read' },
  { permission: 'admission:create' },
  { permission: 'admission:transfer' },
  { permission: 'admission:discharge' },
  { permission: 'discharge:clearNursing' },
  { permission: 'discharge:clearPharmacy' },
  { permission: 'discharge:clearLab' },
  { permission: 'dischargeSummary:read' },
  { permission: 'dischargeSummary:create' },
  { permission: 'dischargeSummary:sign' },
  { permission: 'admission:configure' },
  { permission: 'bed:update' },
  { permission: 'bed:reserve' },
  { permission: 'cleaningTask:read' },
  { permission: 'cleaningTask:work' },
  { permission: 'cleaningTask:manage' },
  // Emergency (ER-01).
  { permission: 'emergency:read' },
  { permission: 'emergency:register' },
  { permission: 'emergency:triage' },
  { permission: 'emergency:care' },
  { permission: 'emergency:dispose' },
  { permission: 'medicoLegal:read' },
  { permission: 'medicoLegal:manage' },
  // Nursing and ward care (NR-01).
  { permission: 'nursingVitals:read' },
  { permission: 'nursingVitals:record' },
  { permission: 'mar:read' },
  { permission: 'mar:record' },
  { permission: 'progressNote:read' },
  { permission: 'progressNote:write' },
  { permission: 'fluidBalance:read' },
  { permission: 'fluidBalance:record' },
  { permission: 'carePlan:read' },
  { permission: 'carePlan:write' },
  // Ambulances (OP-03).
  { permission: 'ambulance:read' },
  { permission: 'ambulance:manage' },
  { permission: 'ambulance:dispatch' },
  // Operation theatre (OT-01).
  { permission: 'theatre:read' },
  { permission: 'theatre:manage' },
  { permission: 'surgery:schedule' },
  { permission: 'surgery:perform' },
  { permission: 'bloodUnit:read' },
  { permission: 'bloodUnit:manage' },
  { permission: 'bloodUnit:issue' },
  { permission: 'bloodUnit:test' },
  { permission: 'bloodDonor:read' },
  { permission: 'bloodDonor:manage' },
  { permission: 'patient.bloodGroup:read' },
  { permission: 'patient.bloodGroup:update' },
  { permission: 'transfusionReaction:read' },
  { permission: 'transfusionReaction:record' },
  // Insurers, TPAs and corporates (IN-01).
  { permission: 'payer:read' },
  { permission: 'payer:manage' },
  // Policy capture and pre-authorization (IN-02).
  { permission: 'policy:read' },
  { permission: 'policy:manage' },
  { permission: 'preauth:read' },
  { permission: 'preauth:manage' },
  // Claims (IN-04).
  { permission: 'claim:read' },
  { permission: 'claim:manage' },
  { permission: 'claim:writeoff' },
  // Corporate credit (IN-05).
  { permission: 'receivable:read' },
  { permission: 'receivable:manage' },
  { permission: 'receivable:receipt' },
  { permission: 'code:read' },
  { permission: 'code:manage' },
  { permission: 'template:read' },
  { permission: 'template:manage' },
  { permission: 'template:redact' },
  { permission: 'staff:read' },
  { permission: 'staff:invite' },
  { permission: 'staff:manage' },
  { permission: 'import:read' },
  { permission: 'import:run' },
];

const DOCTOR: PermissionGrantDto[] = [
  { permission: 'dischargeSummary:read' },
  { permission: 'dischargeSummary:create' },
  { permission: 'dischargeSummary:sign' },
  { permission: 'fluidBalance:read' },
  { permission: 'carePlan:read' },
  { permission: 'progressNote:read' },
  { permission: 'progressNote:write' },
  { permission: 'patient:read' },
  { permission: 'patient.contact:read' },
  { permission: 'patient:update' },
  // The whole hospital's: the list opens on the doctor's own schedule, which they can widen.
  { permission: 'appointment:read' },
  // Calls the next patient of their own queue, which the board opens on.
  { permission: 'queue:read' },
  { permission: 'queue:call' },
  // The defaults give recording to nurses (docs/PRODUCT.md); the mock has none, so its doctors
  // record too, as a hospital may let them.
  { permission: 'vitals:read' },
  { permission: 'vitals:record' },
  { permission: 'allergy:read' },
  { permission: 'allergy:update' },
  { permission: 'clinical:read' },
  { permission: 'clinical:write' },
  { permission: 'encounter:read' },
  { permission: 'encounter:create' },
  { permission: 'encounter:update' },
  { permission: 'clinicalNote:read' },
  { permission: 'clinicalNote:write' },
  { permission: 'diagnosis:read' },
  { permission: 'diagnosis:write' },
  { permission: 'prescription:read' },
  { permission: 'prescription:create' },
  { permission: 'encounter:print' },
  { permission: 'opdSheet:print' },
  { permission: 'encounter:recordPaper' },
  { permission: 'order:read' },
  { permission: 'order:create' },
  { permission: 'order:update' },
  { permission: 'order:cancel' },
  { permission: 'order:markOutside' },
  // What happens next (#88): referrals, and the follow-up and its due list.
  { permission: 'referral:read' },
  { permission: 'referral:create' },
  { permission: 'followUp:read' },
  { permission: 'followUp:create' },
  { permission: 'prescriptionSet:read' },
  { permission: 'prescriptionSet:manage' },
  // Lab results once verified (#91), acknowledging a critical one and printing reports (#92), as
  // the API's defaults give the doctor.
  { permission: 'labResult:read' },
  { permission: 'labResult:acknowledge' },
  { permission: 'labReport:print' },
  // The signed imaging report in the consultation (#1187), as the API's defaults give the doctor.
  { permission: 'imagingReport:read' },
  { permission: 'notice:read' },
  { permission: 'department:read' },
  { permission: 'doctor:read' },
  { permission: 'drug:read' },
  { permission: 'labTest:read' },
  { permission: 'ward:read' },
  { permission: 'code:read' },
  { permission: 'template:read' },
  { permission: 'service:read' },
  { permission: 'billing:read' },
  { permission: 'report:read', scope: 'own' },
];

/** Roles are per tenant: the same role id can carry different permissions in each hospital. */
const initialRoles: Record<string, Record<string, PermissionGrantDto[]>> = {
  [TENANT_IDS.hospital]: {
    admin: ADMIN,
    doctor: DOCTOR,
    // Keeps the stock and asks for adjustments, which someone else approves (#102); buys from
    // suppliers, receives goods and sends them back (#103).
    store_keeper: [
      { permission: 'drug:read' },
      { permission: 'stock:read' },
      { permission: 'stock:adjust' },
      { permission: 'stock:approve' },
      { permission: 'indent:read' },
      { permission: 'indent:create' },
      { permission: 'indent:approve' },
      { permission: 'indent:issue' },
      { permission: 'supplier:read' },
      { permission: 'supplier:manage' },
      { permission: 'purchaseOrder:read' },
      { permission: 'purchaseOrder:create' },
      { permission: 'purchaseOrder:approve' },
      { permission: 'goodsReceipt:create' },
      { permission: 'purchaseReturn:create' },
    ],
    // Dispenses prescriptions (#100), reading the stock, the drugs and the patient's allergies;
    // sells at the counter, to a patient found by search, and keeps the drug register (#101).
    pharmacist: [
      { permission: 'patient:read' },
      { permission: 'drug:read' },
      { permission: 'stock:read' },
      { permission: 'allergy:read' },
      { permission: 'dispense:read' },
      { permission: 'dispense:create' },
      { permission: 'dispense:markOutside' },
      { permission: 'dispense:return' },
      { permission: 'sale:read' },
      { permission: 'sale:create' },
      { permission: 'sale:return' },
      { permission: 'drugRegister:read' },
      // Asks the main store for the counter's stock (#105).
      { permission: 'indent:read' },
      { permission: 'indent:create' },
    ],
  },
  [TENANT_IDS.clinic]: {
    admin: ADMIN,
    // This clinic's admin removed ordering and billing access from its doctors.
    doctor: DOCTOR.filter((grant) => !/^(order|billing):/.test(grant.permission)),
    receptionist: [
      { permission: 'patient:read' },
      { permission: 'patient.contact:read' },
      { permission: 'patient:create' },
      { permission: 'patient:update' },
      { permission: 'appointment:read' },
      { permission: 'appointment:create' },
      { permission: 'appointment:update' },
      // Issues tokens at the desk; the doctors call them.
      { permission: 'queue:read' },
      { permission: 'queue:create' },
      { permission: 'queue:cancel' },
      { permission: 'opdSheet:print' },
      // Books the follow-ups the doctors set, from the due list (#88).
      { permission: 'followUp:read' },
      { permission: 'billing:read' },
      { permission: 'billing:create' },
    ],
    // A custom role created by the clinic.
    billing_clerk: [
      { permission: 'patient:read' },
      { permission: 'billing:read' },
      { permission: 'billing:create' },
      { permission: 'invoice:read' },
    ],
  },
};

// Working copies: tests and the role management screens change them, resetMockDb restores them.
let tenants = structuredClone(initialTenants);
let roles = structuredClone(initialRoles);
/** Bumped on every access change so the policy version (and its ETag) changes with it. */
let revision = 1;

interface MockUser {
  id: string;
  email: string;
  name: string;
  memberships: { tenantId: string; roleId: string }[];
  /** A platform operator: belongs to no hospital. */
  isPlatformAdmin?: boolean;
}

export const USER_IDS = {
  admin: 'user_admin',
  doctor: 'user_doctor',
  receptionist: 'user_receptionist',
  billingClerk: 'user_billing_clerk',
  storeKeeper: 'user_store_keeper',
  platformAdmin: 'user_platform_admin',
  pharmacist: 'user_pharmacist',
} as const;

const initialUsers: Record<string, MockUser> = {
  [USER_IDS.admin]: {
    id: USER_IDS.admin,
    email: 'admin@sample-hospital.test',
    name: 'Sample Admin',
    memberships: [{ tenantId: TENANT_IDS.hospital, roleId: 'admin' }],
  },
  // Works at both hospitals, so starts with no active tenant until one is picked.
  [USER_IDS.doctor]: {
    id: USER_IDS.doctor,
    email: 'doctor@sample-hospital.test',
    name: 'Sample Doctor',
    memberships: [
      { tenantId: TENANT_IDS.hospital, roleId: 'doctor' },
      { tenantId: TENANT_IDS.clinic, roleId: 'doctor' },
    ],
  },
  [USER_IDS.platformAdmin]: {
    id: USER_IDS.platformAdmin,
    email: 'operator@platform.test',
    name: 'Sample Platform Admin',
    memberships: [],
    isPlatformAdmin: true,
  },
  [USER_IDS.storeKeeper]: {
    id: USER_IDS.storeKeeper,
    email: 'stores@sample-hospital.test',
    name: 'Sample Store Keeper',
    memberships: [{ tenantId: TENANT_IDS.hospital, roleId: 'store_keeper' }],
  },
  [USER_IDS.pharmacist]: {
    id: USER_IDS.pharmacist,
    email: 'pharmacy@sample-hospital.test',
    name: 'Sample Pharmacist',
    memberships: [{ tenantId: TENANT_IDS.hospital, roleId: 'pharmacist' }],
  },
  [USER_IDS.receptionist]: {
    id: USER_IDS.receptionist,
    email: 'reception@riverside-clinic.test',
    name: 'Sample Receptionist',
    memberships: [{ tenantId: TENANT_IDS.clinic, roleId: 'receptionist' }],
  },
  [USER_IDS.billingClerk]: {
    id: USER_IDS.billingClerk,
    email: 'billing@riverside-clinic.test',
    name: 'Sample Billing Clerk',
    memberships: [{ tenantId: TENANT_IDS.clinic, roleId: 'billing_clerk' }],
  },
};

let users = structuredClone(initialUsers);

/** Moves a sample account to another role of a hospital, as its next policy shows. */
export function setMockMembershipRole(userId: string, tenantId: string, roleId: string): void {
  const membership = users[userId]?.memberships.find((m) => m.tenantId === tenantId);
  if (membership) membership.roleId = roleId;
}

/** The mock "server-side session": who is signed in and which hospital is active. */
interface MockSessionState {
  userId: string | null;
  activeTenantId: string | null;
}

const state: MockSessionState = { userId: null, activeTenantId: null };

/** Sign in as a mock user. A user with one hospital goes straight in; others have no tenant yet. */
export function signIn(userId: string, tenantId?: string): void {
  const user = users[userId];
  if (!user) throw new Error(`Unknown mock user: ${userId}`);
  const only = user.memberships.length === 1 ? user.memberships[0]?.tenantId : undefined;
  state.userId = userId;
  state.activeTenantId = tenantId ?? only ?? null;
}

export function signOut(): void {
  state.userId = null;
  state.activeTenantId = null;
}

/** Every sample account signs in with this. The same password the API's dev seed uses. */
export const MOCK_PASSWORD = 'sample-staff-local-only';
/** As the real API: this many wrong passwords lock the account. */
export const MOCK_LOGIN_MAX_FAILURES = 5;
/** As the real API: sign-in attempts allowed per minute before it answers 429. */
export const MOCK_LOGIN_RATE_LIMIT = 10;

let failedLogins = new Map<string, number>();
let lockedEmails = new Set<string>();
let loginAttempts: number[] = [];

/**
 * What POST /auth/login does. Like the real API it gives one answer, `invalid`, for an unknown
 * email, a wrong password and a locked account, so the form can be tested against the same
 * behaviour. The lock lasts until the mock is reset.
 */
export function attemptSignIn(
  email: string,
  password: string,
  now = Date.now(),
): 'signed_in' | 'invalid' | 'rate_limited' {
  loginAttempts = loginAttempts.filter((at) => now - at < 60_000);
  if (loginAttempts.length >= MOCK_LOGIN_RATE_LIMIT) return 'rate_limited';
  loginAttempts.push(now);

  const address = email.trim().toLowerCase();
  const user = Object.values(users).find((candidate) => candidate.email === address);
  if (!user || lockedEmails.has(address)) return 'invalid';
  if (password !== MOCK_PASSWORD) {
    const failures = (failedLogins.get(address) ?? 0) + 1;
    failedLogins.set(address, failures);
    if (failures >= MOCK_LOGIN_MAX_FAILURES) lockedEmails.add(address);
    return 'invalid';
  }
  failedLogins.delete(address);
  signIn(user.id);
  return 'signed_in';
}

const linkResolvers = new Map<string, (id: string) => string | null>();

/** Lets a feature's mock handlers say which hospital owns a record that can be linked to. */
export function registerMockLink(kind: string, ownerOf: (id: string) => string | null): void {
  linkResolvers.set(kind, ownerOf);
}

/**
 * What POST /session/open-link does: find the hospital that owns the record and, only if the
 * signed-in user works there, make it the active one. False for everything else, with no hint
 * of which check failed.
 */
export function openLink(kind: string, id: string): boolean {
  const tenantId = linkResolvers.get(kind)?.(id);
  return tenantId ? switchTenant(tenantId) : false;
}

const resetListeners: (() => void)[] = [];

/** A hospital's timezone, as its config says: for a mock that counts in the hospital's days. */
export function mockTenantTimezone(tenantId: string): string {
  return tenants[tenantId]?.timezone ?? 'UTC';
}

/** A hospital's currency, as its config says. */
export function mockTenantCurrency(tenantId: string): string {
  return tenants[tenantId]?.currency ?? 'INR';
}

/** Lets a feature's mock handlers restore their own data when the mock backend is reset. */
export function onMockReset(listener: () => void): void {
  resetListeners.push(listener);
}

/** The dev app and every test start signed in as the single-hospital admin. */
export function resetMockDb(): void {
  tenants = structuredClone(initialTenants);
  roles = structuredClone(initialRoles);
  users = structuredClone(initialUsers);
  revision = 1;
  failedLogins = new Map();
  lockedEmails = new Set();
  loginAttempts = [];
  mfaUserIds = new Set();
  mfaRoles = new Set();
  userLanguages = new Map();
  signIn(USER_IDS.admin);
  for (const listener of resetListeners) listener();
}

export function isMockUser(userId: string): boolean {
  return userId in users;
}

function policyFor(user: MockUser, tenantId: string): AccessPolicyDto | null {
  const membership = user.memberships.find((m) => m.tenantId === tenantId);
  const tenant = tenants[tenantId];
  if (!membership || !tenant) return null;
  const permissions = roles[tenantId]?.[membership.roleId] ?? [];
  return {
    tenantId,
    roleId: membership.roleId,
    permissions,
    features: tenant.features,
    version: `${tenantId}.${membership.roleId}.${revision}`,
  };
}

export function currentPolicy(): AccessPolicyDto | null {
  const user = state.userId ? users[state.userId] : undefined;
  return user && state.activeTenantId ? policyFor(user, state.activeTenantId) : null;
}

export function activeTenantId(): string | null {
  return state.activeTenantId;
}

let mfaUserIds = new Set<string>();
let userLanguages = new Map<string, 'en' | 'hi'>();

/** Saves (or with null clears) a mock user's own language. */
export function setMockLanguage(userId: string, language: 'en' | 'hi' | null): void {
  if (language) userLanguages.set(userId, language);
  else userLanguages.delete(userId);
}

/** Turns the authenticator on or off for a mock user. */
export function setMockMfa(userId: string, enabled: boolean): void {
  if (enabled) mfaUserIds.add(userId);
  else mfaUserIds.delete(userId);
}

/** Whether the account with this sign-in address has an authenticator. */
export function mockMfaEnabledFor(email: string): boolean {
  const address = email.trim().toLowerCase();
  const user = Object.values(users).find((candidate) => candidate.email === address);
  return user !== undefined && mfaUserIds.has(user.id);
}

/** Null when nobody is signed in. */
export function currentSession(): SessionDto | null {
  const user = state.userId ? users[state.userId] : undefined;
  if (!user) return null;
  return {
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      memberships: user.memberships.map((m) => ({
        ...m,
        tenantName: tenants[m.tenantId]?.name ?? '',
      })),
      mfaEnabled: mfaUserIds.has(user.id),
      language: userLanguages.get(user.id) ?? null,
      isPlatformAdmin: user.isPlatformAdmin === true,
    },
    activeTenant: state.activeTenantId ? (tenants[state.activeTenantId] ?? null) : null,
    policy: currentPolicy(),
  };
}

/** False when the signed-in user is not a member of that hospital. */
export function switchTenant(tenantId: string): boolean {
  const user = state.userId ? users[state.userId] : undefined;
  if (!user?.memberships.some((m) => m.tenantId === tenantId)) return false;
  state.activeTenantId = tenantId;
  return true;
}

/** Whether a role of a hospital holds a permission. */
export function mockRoleHolds(tenantId: string, roleId: string, permission: string): boolean {
  return (roles[tenantId]?.[roleId] ?? []).some((grant) => grant.permission === permission);
}

/** What a role of a hospital holds. */
export function mockRoleGrants(tenantId: string, roleId: string): PermissionGrantDto[] {
  return roles[tenantId]?.[roleId] ?? [];
}

/** The ids of a hospital's roles. */
export function mockRoleIds(tenantId: string): string[] {
  return Object.keys(roles[tenantId] ?? {});
}

/** The roles that require an authenticator of their members, as `tenantId/roleId`. */
let mfaRoles = new Set<string>();

export const mockRoleRequiresMfa = (tenantId: string, roleId: string) =>
  mfaRoles.has(`${tenantId}/${roleId}`);

/** What the role screen does (#1193). The change moves the policy version, as on the server. */
export function setMockRoleMfa(tenantId: string, roleId: string, required: boolean): void {
  if (required) mfaRoles.add(`${tenantId}/${roleId}`);
  else mfaRoles.delete(`${tenantId}/${roleId}`);
  revision++;
}

/** Removes a role of a hospital (the role screen deletes custom ones). */
export function deleteMockRole(tenantId: string, roleId: string): void {
  const rest = { ...roles[tenantId] };
  delete rest[roleId];
  roles[tenantId] = rest;
  revision++;
}

/** What a hospital admin does on the role screen: replace the permissions of one role. */
export function setRolePermissions(
  tenantId: string,
  roleId: string,
  permissions: PermissionGrantDto[],
): void {
  roles[tenantId] = { ...roles[tenantId], [roleId]: permissions };
  revision++;
}

export function revokePermission(tenantId: string, roleId: string, permission: string): void {
  const current = roles[tenantId]?.[roleId] ?? [];
  setRolePermissions(
    tenantId,
    roleId,
    current.filter((grant) => grant.permission !== permission),
  );
}

export function grantPermission(tenantId: string, roleId: string, permission: string): void {
  const current = roles[tenantId]?.[roleId] ?? [];
  if (current.some((grant) => grant.permission === permission)) return;
  setRolePermissions(tenantId, roleId, [...current, { permission } as PermissionGrantDto]);
}

/** Part of a hospital configuration: how long a session may sit unused. */
export function setTenantIdleTimeout(tenantId: string, minutes: number): void {
  const tenant = tenants[tenantId];
  if (!tenant) throw new Error(`Unknown mock tenant: ${tenantId}`);
  tenant.auth = { ...tenant.auth, idleTimeoutMinutes: minutes };
}

/** What a platform admin does: turn a module on or off for one hospital. */
export function setTenantFeature(tenantId: string, flag: string, enabled: boolean): void {
  const tenant = tenants[tenantId];
  if (!tenant) throw new Error(`Unknown mock tenant: ${tenantId}`);
  tenant.features = { ...tenant.features, [flag]: enabled };
  revision++;
}

/** What a platform admin does: suspend a hospital (data kept, staff locked out) or reactivate it. */
export function setTenantStatus(tenantId: string, status: TenantDto['status']): void {
  const tenant = tenants[tenantId];
  if (!tenant) throw new Error(`Unknown mock tenant: ${tenantId}`);
  tenant.status = status;
}

export function isActiveTenantSuspended(): boolean {
  return state.activeTenantId ? tenants[state.activeTenantId]?.status === 'suspended' : false;
}

/** What a platform admin does: change a hospital's locale, which drives the UI language. */
export function setTenantLocale(tenantId: string, locale: string): void {
  const tenant = tenants[tenantId];
  if (!tenant) throw new Error(`Unknown mock tenant: ${tenantId}`);
  tenant.locale = locale;
}

/** What a platform admin does: change what the letterhead prints. Undefined removes one. */
export function setTenantLetterhead(
  tenantId: string,
  details: Partial<Pick<TenantDto, 'address' | 'phone' | 'registrationNumber' | 'gstin'>>,
): void {
  const tenant = tenants[tenantId];
  if (!tenant) throw new Error(`Unknown mock tenant: ${tenantId}`);
  for (const [key, value] of Object.entries(details) as [keyof typeof details, string?][]) {
    if (value === undefined) delete tenant[key];
    else tenant[key] = value;
  }
}

/** The session a mock user would get, without changing who is signed in. For test fixtures. */
export function sessionFor(userId: string, tenantId?: string): SessionDto {
  const previous = { ...state };
  signIn(userId, tenantId);
  const session = currentSession();
  Object.assign(state, previous);
  if (!session) throw new Error(`Unknown mock user: ${userId}`);
  return session;
}

resetMockDb();
