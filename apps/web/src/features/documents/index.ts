// Public surface of the feature. Other features and core import from here only.
export { documentsFeature } from './manifest';
// The upload, for a module that attaches a file as part of its own work (#1202).
export { useRefreshDocuments, useUploadDocument } from './hooks/use-documents';
// The signed link of one file, for the records desk typing from an OPD sheet (#1308).
export { useDocumentLink } from './hooks/use-documents';
export { DOCUMENT_TYPES, fileProblem } from './schemas';
export { UploadRefused } from './api';
