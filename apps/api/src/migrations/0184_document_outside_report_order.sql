-- An outside report linked to the order it answers (#1251): an order the patient got outside the
-- hospital (a mark in order_outside_marks) is named by the document. Additive: one nullable
-- column, set when the document is asked for and never changed (the app role has no UPDATE on
-- it), so typed external values can later point at the same order and document. What the database
-- guarantees:
--
-- * Only an outside report names an order, and then its visit is the order's.
-- * The order is a lab, imaging or procedure order, not cancelled, of that patient, with a
--   standing mark. The order's row is locked, so a mark is not undone meanwhile.
--
-- "Report received" is not stored: it is a linked document that is clean and not retired.

ALTER TABLE patient_documents
  ADD COLUMN order_id uuid,
  ADD CONSTRAINT patient_documents_order FOREIGN KEY (tenant_id, order_id)
    REFERENCES orders (tenant_id, id),
  ADD CONSTRAINT patient_documents_order_report CHECK (
    order_id IS NULL OR (category = 'outside_report' AND encounter_id IS NOT NULL)
  );

CREATE INDEX patient_documents_tenant_order
  ON patient_documents (tenant_id, order_id, created_at DESC, id DESC)
  WHERE order_id IS NOT NULL;

CREATE FUNCTION patient_documents_guard_order() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
DECLARE
  named record;
BEGIN
  SELECT type, status, patient_id, encounter_id INTO named FROM orders
  WHERE tenant_id = NEW.tenant_id AND id = NEW.order_id
  FOR UPDATE;
  IF NOT FOUND OR named.type NOT IN ('lab', 'imaging', 'procedure') OR named.status = 'cancelled'
     OR named.patient_id <> NEW.patient_id OR named.encounter_id IS DISTINCT FROM NEW.encounter_id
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

CREATE TRIGGER patient_documents_guard_order BEFORE INSERT ON patient_documents
  FOR EACH ROW WHEN (NEW.order_id IS NOT NULL) EXECUTE FUNCTION patient_documents_guard_order();
