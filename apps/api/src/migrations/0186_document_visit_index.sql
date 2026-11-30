-- The documents of one visit are found by the visit, also after a merge moved them to the
-- surviving record (#1307), so the patient index alone no longer serves that list.
CREATE INDEX patient_documents_tenant_visit
  ON patient_documents (tenant_id, encounter_id, created_at DESC, id DESC)
  WHERE encounter_id IS NOT NULL;
