-- An order the patient got outside the hospital (#1263, part of #1250): a mark beside the order,
-- never a status of it. What the database itself guarantees:
--
-- * An order has at most one standing mark. A mark is undone once, by who and when, and kept.
-- * A diet order, and one completed or cancelled, is not marked; nor is a lab order with a sample
--   that is not rejected.
-- * While a mark stands the order moves nowhere but to cancelled, so it is never completed and
--   never charged, and no sample is collected for it.
-- * Marking, moving and collecting all take the order's row lock first, so they take turns.
--
-- `quantity` is for a medicine partly dispensed here (#1264): how much of it was got outside, or
-- none for the whole order. The pharmacy (#1264) and radiology (#1265) add their own refusals to
-- order_outside_marks_guard_insert.

CREATE TABLE order_outside_marks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  order_id uuid NOT NULL,
  -- A fixed code, never free text.
  reason text NOT NULL
    CHECK (reason IN ('patient_choice', 'not_in_stock', 'not_offered', 'cost')),
  quantity integer CHECK (quantity BETWEEN 1 AND 10000),
  marked_at timestamptz NOT NULL DEFAULT now(),
  marked_by uuid NOT NULL,
  undone_at timestamptz,
  undone_by uuid,
  CONSTRAINT order_outside_marks_undone CHECK ((undone_at IS NULL) = (undone_by IS NULL)),
  CONSTRAINT order_outside_marks_order FOREIGN KEY (tenant_id, order_id)
    REFERENCES orders (tenant_id, id)
);

CREATE UNIQUE INDEX order_outside_marks_one_standing ON order_outside_marks (tenant_id, order_id)
  WHERE undone_at IS NULL;
-- The history of an order.
CREATE INDEX order_outside_marks_tenant_order
  ON order_outside_marks (tenant_id, order_id, marked_at);
-- The standing marks, newest first, as the laboratory lists them.
CREATE INDEX order_outside_marks_tenant_newest
  ON order_outside_marks (tenant_id, marked_at DESC, order_id DESC) WHERE undone_at IS NULL;

-- No DELETE, and nothing but the undoing is ever written over.
SELECT enable_tenant_rls('order_outside_marks', 'SELECT, INSERT');
GRANT UPDATE (undone_at, undone_by) ON order_outside_marks TO mediflow_app;

CREATE FUNCTION order_outside_marks_guard_insert() RETURNS trigger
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
  RETURN NEW;
END;
$$;

CREATE TRIGGER order_outside_marks_guard_insert BEFORE INSERT ON order_outside_marks
  FOR EACH ROW EXECUTE FUNCTION order_outside_marks_guard_insert();

CREATE FUNCTION order_outside_marks_guard_update() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF OLD.undone_at IS NOT NULL OR NEW.undone_at IS NULL
     OR (to_jsonb(NEW) - ARRAY['undone_at', 'undone_by'])
        IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['undone_at', 'undone_by']) THEN
    RAISE EXCEPTION 'A mark is never changed; it is undone, once' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER order_outside_marks_guard_update BEFORE UPDATE ON order_outside_marks
  FOR EACH ROW EXECUTE FUNCTION order_outside_marks_guard_update();

-- The order's row is locked by the update itself, and a mark takes the same lock.
CREATE FUNCTION orders_refuse_outside() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF EXISTS (
    SELECT FROM order_outside_marks
    WHERE tenant_id = NEW.tenant_id AND order_id = NEW.id AND undone_at IS NULL
  ) THEN
    RAISE EXCEPTION 'An order got outside the hospital does not move on' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER orders_refuse_outside BEFORE UPDATE ON orders
  FOR EACH ROW WHEN (NEW.status IS DISTINCT FROM OLD.status AND NEW.status <> 'cancelled')
  EXECUTE FUNCTION orders_refuse_outside();

CREATE FUNCTION lab_samples_refuse_outside() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  PERFORM 1 FROM orders WHERE tenant_id = NEW.tenant_id AND id = NEW.order_id FOR UPDATE;
  IF EXISTS (
    SELECT FROM order_outside_marks
    WHERE tenant_id = NEW.tenant_id AND order_id = NEW.order_id AND undone_at IS NULL
  ) THEN
    RAISE EXCEPTION 'No sample is collected for an order got outside the hospital'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER lab_samples_refuse_outside BEFORE INSERT ON lab_samples
  FOR EACH ROW EXECUTE FUNCTION lab_samples_refuse_outside();
