-- An outside report of an order whose record has since been merged (#1310). The old record takes
-- no new file, so the report is kept on the surviving record, with original_patient_id naming the
-- order's patient: the old record's order lists it, and an unmerge moves it back (0112). A new
-- document names an original_patient_id only in this case.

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
