-- How many units brought back a charge has already been dealt with for (#1271). A return event
-- that is redelivered, or handled after a later one, applies nothing more, so a charge the billing
-- desk has reviewed is not flagged again; units returned since flag it again. Null until a return
-- touches the charge. Charges flagged before this migration start at null.
ALTER TABLE charges ADD COLUMN returns_applied integer CHECK (returns_applied > 0);
