-- The visit a surgery is linked to is an open one of the same patient (#1246). The link route
-- checks it; this holds every other write to it too. Only a link that is set or changed is
-- checked: a visit closing or being cancelled later leaves the booking as it is.
CREATE FUNCTION ot_bookings_visit_guard() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF NEW.encounter_id IS NULL
     OR (TG_OP = 'UPDATE' AND NEW.encounter_id IS NOT DISTINCT FROM OLD.encounter_id) THEN
    RETURN NEW;
  END IF;
  -- Held, so the visit is not closed or cancelled while it is being linked.
  PERFORM 1 FROM encounters
  WHERE tenant_id = NEW.tenant_id AND id = NEW.encounter_id
    AND patient_id = NEW.patient_id AND status = 'open'
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'A surgery is linked to an open visit of its patient' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER ot_bookings_visit_guard BEFORE INSERT OR UPDATE ON ot_bookings
  FOR EACH ROW EXECUTE FUNCTION ot_bookings_visit_guard();
