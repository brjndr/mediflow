-- A platform admin joins no hospital (#1242): the policy an accepted invitation creates a
-- membership under (migration 0005) now refuses one too, whatever the application asks.
DROP POLICY auth_accept_invite ON memberships;
CREATE POLICY auth_accept_invite ON memberships FOR INSERT TO mediflow_auth WITH CHECK (
  user_id = app_user_id()
  AND status = 'active'
  AND EXISTS (
    SELECT FROM invites i
    JOIN users u ON u.email = i.email
    WHERE u.id = app_user_id()
      AND NOT u.is_platform_admin
      AND i.tenant_id = memberships.tenant_id
      AND i.role_id = memberships.role_id
      AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()
  )
);
