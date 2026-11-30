-- The records desk asks of every closed OPD visit without a diagnosis whether a scanned sheet
-- stands on it (#1215), and the paper visit asks the same of one visit.
CREATE INDEX patient_documents_tenant_visit_sheet
  ON patient_documents (tenant_id, encounter_id)
  WHERE category = 'opd_sheet' AND retired_at IS NULL;
