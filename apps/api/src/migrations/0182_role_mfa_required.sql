-- #1193: a hospital can require an authenticator of the members of one role, without requiring it
-- of everyone. It counts, like `mfa_required`, only while the hospital's `mfa` switch is on. A
-- change moves the role's version and the hospital's policy revision through the triggers on roles.

ALTER TABLE roles ADD COLUMN mfa_required boolean NOT NULL DEFAULT false;

GRANT UPDATE (mfa_required) ON roles TO mediflow_app;
