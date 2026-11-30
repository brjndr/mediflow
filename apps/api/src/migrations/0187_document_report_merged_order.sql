-- An outside report of an order whose record has since been merged (#1310). The old record takes
-- no new file, so the report is kept on the surviving record, with original_patient_id naming the
-- order's patient: the old record's order lists it, and an unmerge moves it back (0112). A new
-- document names an original_patient_id only in this case.
--
-- Also: an unmerge in a chain of merges (S into M, M into L, then M unmerged) gives M everything
-- of M's family, so S's documents are not left on L. They keep original_patient_id = S, and go on
-- to S when S is unmerged.

CREATE OR REPLACE FUNCTION patient_documents_guard_order() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
DECLARE
  named record;
BEGIN
  SELECT type, status, patient_id, encounter_id INTO named FROM orders
  WHERE tenant_id = NEW.tenant_id AND id = NEW.order_id
  FOR UPDATE;
  IF NOT FOUND OR named.type NOT IN ('lab', 'imaging', 'procedure') OR named.status = 'cancelled'
     OR named.patient_id <> COALESCE(NEW.original_patient_id, NEW.patient_id)
     OR named.encounter_id IS DISTINCT FROM NEW.encounter_id
     OR (NEW.original_patient_id IS NOT NULL AND (
       NEW.original_patient_id = NEW.patient_id
       -- Only the record at the end of the chain takes it (0107 does not guard this table).
       OR EXISTS (
         SELECT FROM patients
         WHERE tenant_id = NEW.tenant_id AND id = NEW.patient_id AND merged_into_id IS NOT NULL
       )
       OR NOT EXISTS (
         SELECT FROM merged_family(NEW.patient_id) f WHERE f.id = NEW.original_patient_id
       )
     ))
     OR NOT EXISTS (
       SELECT FROM order_outside_marks
       WHERE tenant_id = NEW.tenant_id AND order_id = NEW.order_id AND undone_at IS NULL
     ) THEN
    RAISE EXCEPTION 'A report is linked only to an order got outside the hospital'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

-- Also fired for an original_patient_id with no order, which finds no order and is refused.
DROP TRIGGER patient_documents_guard_order ON patient_documents;
CREATE TRIGGER patient_documents_guard_order BEFORE INSERT ON patient_documents
  FOR EACH ROW WHEN (NEW.order_id IS NOT NULL OR NEW.original_patient_id IS NOT NULL)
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
  -- A retirement is given once.
  IF OLD.retired_at IS NOT NULL AND NEW.retired_at IS DISTINCT FROM OLD.retired_at THEN
    RAISE EXCEPTION 'A document is retired once' USING ERRCODE = '42501';
  END IF;
  -- The version counts what a person changes (a retirement, a merge move), not the scan.
  IF NEW.retired_at IS DISTINCT FROM OLD.retired_at OR NEW.patient_id <> OLD.patient_id THEN
    NEW.version := OLD.version + 1;
  END IF;
  RETURN NEW;
END;
$$;
