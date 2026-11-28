-- An imaging study the patient got done outside the hospital (#1265): what radiology adds to the
-- mark of migration 0173. Every rule takes the order's row lock first, so they take turns with a
-- mark.
--
-- * An order whose study is performed is not marked.
-- * Marking releases the slot booked for the study, whoever marks and from wherever.
-- * While a mark stands no study of the order is scheduled or performed. A booking of an order
--   already accepted moves nothing, so the trigger on orders does not catch it.

CREATE OR REPLACE FUNCTION order_outside_marks_guard_insert() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
DECLARE
  marked record;
BEGIN
  SELECT type, status, quantity INTO marked FROM orders
  WHERE tenant_id = NEW.tenant_id AND id = NEW.order_id
  FOR UPDATE;
  IF NOT FOUND OR marked.type = 'diet' OR marked.status IN ('completed', 'cancelled')
     OR NEW.undone_at IS NOT NULL THEN
    RAISE EXCEPTION 'This order is not marked as got outside' USING ERRCODE = '42501';
  END IF;
  IF NEW.quantity IS NOT NULL
     AND (marked.type <> 'medication' OR NEW.quantity > coalesce(marked.quantity, NEW.quantity))
  THEN
    RAISE EXCEPTION 'Only part of a medicine, no more than ordered, is counted'
      USING ERRCODE = '42501';
  END IF;
  IF marked.type = 'lab' AND EXISTS (
    SELECT FROM lab_samples
    WHERE tenant_id = NEW.tenant_id AND order_id = NEW.order_id AND status <> 'rejected'
  ) THEN
    RAISE EXCEPTION 'A lab order with a sample is not marked as got outside'
      USING ERRCODE = '23514', CONSTRAINT = 'order_outside_marks_sample_stands';
  END IF;
  IF marked.type = 'imaging' AND EXISTS (
    SELECT FROM imaging_studies
    WHERE tenant_id = NEW.tenant_id AND order_id = NEW.order_id AND performed_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'A performed study is not marked as got outside' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION order_outside_marks_release_slot() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  UPDATE imaging_studies SET scheduled_at = NULL, scheduled_by = NULL
  WHERE tenant_id = NEW.tenant_id AND order_id = NEW.order_id
    AND scheduled_at IS NOT NULL AND performed_at IS NULL;
  RETURN NULL;
END;
$$;

CREATE TRIGGER order_outside_marks_release_slot AFTER INSERT ON order_outside_marks
  FOR EACH ROW EXECUTE FUNCTION order_outside_marks_release_slot();

-- The slots still booked for orders marked before this migration, while radiology was off. Row
-- security is lifted for the owner around it, or a migration login that is no superuser sees none.
ALTER TABLE imaging_studies NO FORCE ROW LEVEL SECURITY;
ALTER TABLE order_outside_marks NO FORCE ROW LEVEL SECURITY;

UPDATE imaging_studies s SET scheduled_at = NULL, scheduled_by = NULL
WHERE s.scheduled_at IS NOT NULL AND s.performed_at IS NULL AND EXISTS (
  SELECT FROM order_outside_marks m
  WHERE m.tenant_id = s.tenant_id AND m.order_id = s.order_id AND m.undone_at IS NULL
);

ALTER TABLE imaging_studies FORCE ROW LEVEL SECURITY;
ALTER TABLE order_outside_marks FORCE ROW LEVEL SECURITY;

-- Releasing a slot (no time) is always allowed; a performed study has a time, so it is caught.
CREATE FUNCTION imaging_studies_refuse_outside() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  PERFORM 1 FROM orders WHERE tenant_id = NEW.tenant_id AND id = NEW.order_id FOR UPDATE;
  IF EXISTS (
    SELECT FROM order_outside_marks
    WHERE tenant_id = NEW.tenant_id AND order_id = NEW.order_id AND undone_at IS NULL
  ) THEN
    RAISE EXCEPTION 'No study is scheduled or performed for an order got outside the hospital'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER imaging_studies_refuse_outside BEFORE INSERT OR UPDATE ON imaging_studies
  FOR EACH ROW WHEN (NEW.scheduled_at IS NOT NULL)
  EXECUTE FUNCTION imaging_studies_refuse_outside();
