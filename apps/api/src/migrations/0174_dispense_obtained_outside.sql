-- A medicine the patient got outside the hospital (#1264): what the pharmacy adds to the mark of
-- migration 0173. Both rules take the order's row lock first, so they take turns with a mark.
--
-- * Nothing is dispensed against an order while a mark stands. A dispense moves nothing when the
--   line is already in progress, so the trigger on orders does not catch it.
-- * A mark on a line partly dispensed counts only the remainder.

CREATE FUNCTION dispenses_refuse_outside() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  PERFORM 1 FROM orders WHERE tenant_id = NEW.tenant_id AND id = NEW.order_id FOR UPDATE;
  IF EXISTS (
    SELECT FROM order_outside_marks
    WHERE tenant_id = NEW.tenant_id AND order_id = NEW.order_id AND undone_at IS NULL
  ) THEN
    RAISE EXCEPTION 'Nothing is dispensed for an order got outside the hospital'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER dispenses_refuse_outside BEFORE INSERT ON dispenses
  FOR EACH ROW EXECUTE FUNCTION dispenses_refuse_outside();

-- Runs after order_outside_marks_guard_insert (triggers fire in the order of their names), which
-- holds the order's lock by now.
CREATE FUNCTION order_outside_marks_remainder() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
DECLARE
  given bigint;
  ordered integer;
BEGIN
  SELECT sum(quantity) INTO given FROM dispenses
  WHERE tenant_id = NEW.tenant_id AND order_id = NEW.order_id;
  IF given IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT quantity INTO ordered FROM orders WHERE tenant_id = NEW.tenant_id AND id = NEW.order_id;
  -- Null on both sides for a line with no quantity prescribed.
  IF NEW.quantity IS DISTINCT FROM ordered - given THEN
    RAISE EXCEPTION 'Only what was not dispensed here is got outside' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER order_outside_marks_remainder BEFORE INSERT ON order_outside_marks
  FOR EACH ROW EXECUTE FUNCTION order_outside_marks_remainder();
