-- The visit a blood unit was issued to (#1287). Kept on the move's row, so the visit is not
-- cancelled while the unit stands (issued or transfused). Written once, as the history is.
ALTER TABLE blood_unit_events
  ADD COLUMN encounter_id uuid,
  ADD CONSTRAINT blood_unit_events_encounter FOREIGN KEY (tenant_id, encounter_id)
    REFERENCES encounters (tenant_id, id);
CREATE INDEX blood_unit_events_encounter_idx ON blood_unit_events (tenant_id, encounter_id)
  WHERE encounter_id IS NOT NULL;
