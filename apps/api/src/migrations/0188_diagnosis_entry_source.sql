-- #1308: how each diagnosis was entered. 'direct': recorded by the person who holds
-- diagnosis:write, which every earlier row was. 'paper_transcription': typed in by the medical
-- records desk from a scanned OPD sheet, which is then named. recorded_by is who typed it in. A
-- later source (an assistant that reads the sheet) adds a value here. Both columns are set at
-- insert and never changed (encounter_diagnoses_guard_update compares every column it does not
-- list).
ALTER TABLE encounter_diagnoses
  ADD COLUMN entry_source text NOT NULL DEFAULT 'direct',
  ADD COLUMN source_document_id uuid,
  ADD CONSTRAINT encounter_diagnoses_entry_source CHECK (
    (entry_source = 'direct' AND source_document_id IS NULL)
    OR (entry_source = 'paper_transcription' AND source_document_id IS NOT NULL)
  ),
  ADD CONSTRAINT encounter_diagnoses_source_document FOREIGN KEY (tenant_id, source_document_id)
    REFERENCES patient_documents (tenant_id, id);
