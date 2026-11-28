-- A package applied to a visit leaves alone an included charge that is on a bill, or that a line
-- of an invoice not void still names (#1274). It is flagged 'package_skipped', so the billing desk
-- sees what the package did not cover, and no draft bills it before the desk has looked.
ALTER TABLE charges DROP CONSTRAINT charges_flag_check;
ALTER TABLE charges ADD CONSTRAINT charges_flag_check
  CHECK (flag IS NULL OR flag IN ('service_archived', 'no_price', 'return_review', 'package_covered',
    'relink_review', 'visit_cancelled', 'package_skipped'));
