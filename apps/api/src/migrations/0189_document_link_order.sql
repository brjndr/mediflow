-- Linking an outside report already on the record to the order it answers (#1309). Until now
-- order_id was set only when the document was asked for (0184). It may now be set once later, on
-- a report that names no order; a report with no visit then takes the order's. A visit already
-- named never changes, and a wrong link is still corrected by retiring the document. Which order
-- a document may name is the rule of 0184 and 0187, fired for the update too.

GRANT UPDATE (order_id, encounter_id) ON patient_documents TO mediflow_app;

-- The reports a merge moved off a record that can still be linked. Those still on their own record
-- are found by patient_documents_tenant_patient.
CREATE INDEX patient_documents_tenant_linkable
  ON patient_documents (tenant_id, original_patient_id)
  WHERE original_patient_id IS NOT NULL AND order_id IS NULL AND category = 'outside_report'
    AND retired_at IS NULL;

CREATE TRIGGER patient_documents_guard_link BEFORE UPDATE OF order_id ON patient_documents
  FOR EACH ROW WHEN (NEW.order_id IS DISTINCT FROM OLD.order_id)
  EXECUTE FUNCTION patient_documents_guard_order();

CREATE OR REPLACE FUNCTION patient_documents_guard_update() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  -- Only a merge moves a document, to the record the old one was merged into; only an unmerge
  -- (marked in this transaction) moves it back, to the record unmerged, when the document came
  -- from it or from a record merged into it.
  IF NEW.patient_id <> OLD.patient_id THEN
    IF EXISTS (
      SELECT 1 FROM patient_merges m
      WHERE m.tenant_id = OLD.tenant_id AND m.source_patient_id = NEW.patient_id
        AND m.target_patient_id = OLD.patient_id AND m.unmerged_at = now()
    ) AND OLD.original_patient_id IN (SELECT id FROM merged_family(NEW.patient_id)) THEN
      NEW.original_patient_id := NULLIF(OLD.original_patient_id, NEW.patient_id);
    ELSIF NOT EXISTS (
      SELECT 1 FROM patients
      WHERE tenant_id = OLD.tenant_id AND id = OLD.patient_id AND merged_into_id = NEW.patient_id
    ) THEN
      RAISE EXCEPTION 'A document moves only when its patient record is merged'
        USING ERRCODE = '42501';
    ELSE
      NEW.original_patient_id := COALESCE(OLD.original_patient_id, OLD.patient_id);
    END IF;
  END IF;
  -- An order is named once, never on a retired document. The visit changes only with it, and
  -- only from none.
  IF NEW.order_id IS DISTINCT FROM OLD.order_id
     AND (OLD.order_id IS NOT NULL OR OLD.retired_at IS NOT NULL) THEN
    RAISE EXCEPTION 'A document is linked to an order once' USING ERRCODE = '42501';
  END IF;
  IF NEW.encounter_id IS DISTINCT FROM OLD.encounter_id
     AND (OLD.encounter_id IS NOT NULL OR NEW.order_id IS NOT DISTINCT FROM OLD.order_id) THEN
    RAISE EXCEPTION 'A document keeps its visit' USING ERRCODE = '42501';
  END IF;
  -- A retirement is given once.
  IF OLD.retired_at IS NOT NULL AND NEW.retired_at IS DISTINCT FROM OLD.retired_at THEN
    RAISE EXCEPTION 'A document is retired once' USING ERRCODE = '42501';
  END IF;
  -- The version counts what a person changes (a retirement, a merge move, a link), not the scan.
  IF NEW.retired_at IS DISTINCT FROM OLD.retired_at OR NEW.patient_id <> OLD.patient_id
     OR NEW.order_id IS DISTINCT FROM OLD.order_id THEN
    NEW.version := OLD.version + 1;
  END IF;
  RETURN NEW;
END;
$$;
