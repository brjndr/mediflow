-- Voiding a package lets go of the charges it held for review (#1291). Each skipped charge keeps
-- which applied packages skipped it (their charges' ids), since a package's contents may be edited
-- afterwards, and the 'service_archived' or 'no_price' that 'package_skipped' replaced (#1274). A
-- charge skipped before this has neither and stays held until the desk reviews it.
ALTER TABLE charges
  ADD COLUMN skipped_by uuid[],
  ADD COLUMN flag_before_skip text,
  ADD CONSTRAINT charges_flag_before_skip_check
    CHECK (flag_before_skip IS NULL OR flag_before_skip IN ('service_archived', 'no_price'));
