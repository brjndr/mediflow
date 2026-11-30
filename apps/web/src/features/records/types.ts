import type { components } from '@mediflow/contract';

type Schemas = components['schemas'];

/** A closed encounter whose record is not complete, and what is missing (MR-04, #192). */
export type IncompleteRecord = Schemas['IncompleteRecord'];
export type IncompleteRecordPage = Schemas['IncompleteRecordPage'];
export type IncompleteRecordAssign = Schemas['IncompleteRecordAssign'];
export type RecordGap = Schemas['RecordGap'];
export type EncounterKind = Schemas['EncounterType'];

/** A diagnosis recorded as text, waiting for a code, or coded. */
export type CodingItem = Schemas['CodingItem'];
export type CodingItemPage = Schemas['CodingItemPage'];
export type CodingState = Schemas['CodingState'];

/** A paper visit whose diagnosis is still only on its scanned OPD sheet (#1308). */
export type OpdSheetToType = Schemas['OpdSheetToType'];
export type OpdSheetToTypePage = Schemas['OpdSheetToTypePage'];
export type DiagnosisTranscribe = Schemas['DiagnosisTranscribe'];
export type DiagnosisTranscribed = Schemas['DiagnosisTranscribed'];

/** A request for a copy of a patient's record, from the patient, an insurer, a court and so on. */
export type RecordRequest = Schemas['RecordRequest'];
export type RecordRequestPage = Schemas['RecordRequestPage'];
export type RecordRequestCreate = Schemas['RecordRequestCreate'];
export type RecordRequestClose = Schemas['RecordRequestClose'];
export type RecordRequestState = Schemas['RecordRequestState'];
export type RecordRequester = Schemas['RecordRequester'];

/** A request to correct a patient's record: author and reason, decided once by a second person (#191, API #556). */
export type CorrectionRequest = Schemas['CorrectionRequest'];
export type CorrectionRequestPage = Schemas['CorrectionRequestPage'];
export type CorrectionRequestCreate = Schemas['CorrectionRequestCreate'];
export type CorrectionRequestDecide = Schemas['CorrectionRequestDecide'];
export type CorrectionStatus = CorrectionRequest['status'];
export type CorrectionTarget = CorrectionRequest['targetKind'];

/** What an approved correction added to a record: text, reason, who asked, who approved (#1181, API #1179). */
export type CorrectionAmendment = Schemas['CorrectionAmendment'];
export type CorrectionAmendmentPage = Schemas['CorrectionAmendmentPage'];
