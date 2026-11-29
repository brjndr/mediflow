-- 'package_skipped' replaces 'service_archived' or 'no_price' on the charge (#1274). The flag it
-- replaced is kept, so voiding the package puts it back (#1291).
ALTER TABLE charges
  ADD COLUMN flag_before_skip text,
  ADD CONSTRAINT charges_flag_before_skip_check
    CHECK (flag_before_skip IS NULL OR flag_before_skip IN ('service_archived', 'no_price'));
