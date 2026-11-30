import type { FastifyPluginAsync } from 'fastify';
import { CLINICAL_PERMISSIONS } from './permissions.js';
import { clinicalRoutes } from './routes.js';

/**
 * Clinical: the encounter (the visit every clinical, ordering and billing record attaches to),
 * its notes and diagnoses, and the one table of orders (lab, imaging, procedure, medication,
 * diet) with the prescriptions that place medication orders. Behind the `clinical` module flag.
 * Publishes `encounter.opened`, `encounter.closed`, `encounter.cancelled`, `order.placed`,
 * `order.cancelled` and `order.completed`; the lab, radiology, pharmacy and billing modules act
 * on those, never by a call.
 */
export const clinicalFeature: FastifyPluginAsync = async (app) => {
  app.permissions.register('clinical', CLINICAL_PERMISSIONS);
  app.links.register('encounter', 'encounter_link_owner'); // migration 0158
  await app.register(clinicalRoutes);
};

/**
 * For the laboratory: a lab order, and moving it on as its sample and results go, so the
 * laboratory never writes the orders table. The order's enums, for its own answers.
 */
export { encounterVisibleSql } from './repository.js';
export { labOrder, moveLabOrder, type LabOrder } from './lab.js';
/** For the laboratory, radiology and the pharmacy: marking an order as got outside the hospital, and undoing it (#1263). */
export {
  markOrderOutside,
  orderForReport,
  refuseOutside,
  standingOutsideMark,
  undoOrderOutside,
} from './outside.js';
export {
  OrderOutsideMark,
  OrderOutsideMarkCreate,
  OrderOutsideMarkUndo,
  OutsideReason,
} from './schemas.js';
/** For the medical records desk: a diagnosis typed in from a scanned OPD sheet (#1308). */
export { insertTranscribedDiagnosis, lockVisitToTranscribe } from './transcribe.js';
export { DIAGNOSIS_TEXT_MAX, DiagnosisEntrySource, DiagnosisKind } from './schemas.js';
/** For radiology: an imaging order, and moving it on as it is scheduled, performed and reported. */
export { imagingOrder, moveImagingOrder, type ImagingOrder } from './imaging.js';
/**
 * For the paper OPD sheet (#1202): a visit opened from a token and closed with its scan, or
 * cancelled while empty when it was opened by mistake (#1214).
 */
export {
  cancelPaperVisit,
  closePaperVisit,
  findPaperVisit,
  findPaperVisitOfToken,
  isUnwrittenVisit,
  openPaperVisit,
  type PaperVisitRecord,
} from './paper.js';
/** For the pharmacy: a medication order, and moving it on as it is dispensed (#100). */
export {
  medicationOrder,
  medicationOrdersOf,
  moveMedicationOrder,
  type EncounterMedicationOrder,
  type MedicationOrder,
} from './medication.js';
/** For nursing (BE-24): the diet orders of an inpatient encounter, read only. */
export { currentDietsOf, dietOrdersOf, type DietOrder } from './diet.js';
export { EncounterType, OrderPriority, OrderStatus } from './schemas.js';
export type { OutsideReasonValue } from './schemas.js';

/** For prescription sets (#394): the limits and routes of a prescription line, kept in one place. */
export { DOSE_MAX, INSTRUCTIONS_MAX, LINES_MAX, ROUTES as MEDICATION_ROUTES } from './schemas.js';

/** For admissions (BE-23): the inpatient encounter an admission opens and a discharge closes. */
export {
  admissionSource,
  cancelInpatientEncounter,
  closeInpatientEncounter,
  openInpatientEncounter,
} from './inpatient.js';
/** For emergency (ER-02, #172): the `er` encounter of a case, opened with care and closed at disposition. */
export { closeEmergencyEncounter, openEmergencyEncounter } from './inpatient.js';
