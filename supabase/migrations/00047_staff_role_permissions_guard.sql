-- Staff role and permission administration hardening (#159).
-- Rollout: additive and backward-compatible. Apply before deploying updated app code.
-- Rollback: restore previous rpc_update_staff_member definition; permissions_version column
-- can remain safely unused (no destructive drops required).

ALTER TABLE public.restaurant_members
  ADD COLUMN IF NOT EXISTS permissions_version INT NOT NULL DEFAULT 1
    CHECK (permissions_version >= 1);

-- Drop previous 15-arg overload only if re-creating with optional trailing p_expected_version
-- so PostgREST resolves the single canonical RPC cleanly.
DROP FUNCTION IF EXISTS public.rpc_update_staff_member(
  UUID, UUID, UUID, UUID, UUID, TEXT, member_role, TEXT, BOOLEAN, TEXT, BOOLEAN, JSONB, member_status, JSONB, TEXT
);

CREATE OR REPLACE FUNCTION public.rpc_update_staff_member(
  p_restaurant_id UUID,
  p_actor_user_id UUID,
  p_actor_member_id UUID,
  p_target_member_id UUID,
  p_target_user_id UUID,
  p_full_name TEXT,
  p_role member_role,
  p_department TEXT,
  p_update_department BOOLEAN,
  p_assigned_section TEXT,
  p_update_section BOOLEAN,
  p_permissions JSONB,
  p_status member_status,
  p_audit_metadata JSONB,
  p_ip_address TEXT DEFAULT NULL,
  p_expected_version INT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_target public.restaurant_members%ROWTYPE;
  v_updated public.restaurant_members%ROWTYPE;
  v_next_role member_role;
  v_next_status member_status;
  v_next_permissions JSONB;
  v_role_or_perm_changed BOOLEAN := false;
  v_version_changed BOOLEAN := false;
  v_other_active_owners INT := 0;
  v_action TEXT;
  v_audit JSONB;
BEGIN
  -- Serialize membership role/status mutations per restaurant so concurrent owners
  -- cannot demote, suspend, or revoke each other and leave zero active owners.
  PERFORM pg_advisory_xact_lock(hashtextextended('staff_role_guard:' || p_restaurant_id::text, 0));

  SELECT * INTO v_target
  FROM public.restaurant_members
  WHERE id = p_target_member_id
    AND restaurant_id = p_restaurant_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RESTRO_ERR:404:Staff member not found.' USING ERRCODE = 'P0001';
  END IF;

  IF p_expected_version IS NOT NULL AND v_target.permissions_version <> p_expected_version THEN
    RAISE EXCEPTION 'RESTRO_ERR:409:This staff member''s role or permissions changed concurrently. Refresh and try again.'
      USING ERRCODE = 'P0001';
  END IF;

  v_next_role := COALESCE(p_role, v_target.role);
  v_next_status := COALESCE(p_status, v_target.status);
  v_next_permissions := COALESCE(p_permissions, v_target.permissions, '[]'::jsonb);

  -- Last-owner protection: never allow removing, suspending, revoking, or demoting
  -- the final active OWNER of a restaurant.
  IF v_target.role = 'OWNER'
     AND v_target.status = 'ACTIVE'
     AND (v_next_role <> 'OWNER' OR v_next_status <> 'ACTIVE') THEN
    SELECT COUNT(*)::int INTO v_other_active_owners
    FROM public.restaurant_members
    WHERE restaurant_id = p_restaurant_id
      AND role = 'OWNER'
      AND status = 'ACTIVE'
      AND id <> v_target.id;

    IF v_other_active_owners < 1 THEN
      RAISE EXCEPTION 'RESTRO_ERR:409:Cannot remove, suspend, or demote the last active owner of this restaurant.'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  IF p_full_name IS NOT NULL AND p_full_name <> '' THEN
    UPDATE public.profiles
    SET full_name = p_full_name, updated_at = NOW()
    WHERE id = v_target.user_id;
  END IF;

  v_role_or_perm_changed :=
    (v_next_role IS DISTINCT FROM v_target.role)
    OR (v_next_permissions IS DISTINCT FROM COALESCE(v_target.permissions, '[]'::jsonb));

  v_version_changed := v_role_or_perm_changed OR (v_next_status IS DISTINCT FROM v_target.status);

  UPDATE public.restaurant_members
  SET role = v_next_role,
      department = CASE WHEN p_update_department THEN p_department ELSE department END,
      assigned_section = CASE WHEN p_update_section THEN p_assigned_section ELSE assigned_section END,
      permissions = v_next_permissions,
      status = v_next_status,
      permissions_version = CASE WHEN v_version_changed THEN permissions_version + 1 ELSE permissions_version END,
      updated_at = NOW()
  WHERE id = v_target.id
    AND restaurant_id = p_restaurant_id
  RETURNING * INTO v_updated;

  IF v_next_status IN ('SUSPENDED', 'REVOKED') THEN
    UPDATE public.staff_pin_sessions
    SET revoked_at = NOW()
    WHERE member_id = v_target.id
      AND restaurant_id = p_restaurant_id
      AND revoked_at IS NULL;
  END IF;

  v_action := CASE
    WHEN v_role_or_perm_changed THEN 'STAFF_ROLE_PERMISSIONS_UPDATED'
    WHEN p_status IS NOT NULL AND p_status IS DISTINCT FROM v_target.status THEN 'STAFF_STATUS_' || p_status::text
    ELSE 'STAFF_MEMBER_UPDATED'
  END;

  v_audit := COALESCE(p_audit_metadata, '{}'::jsonb) || jsonb_build_object(
    'targetMemberId', v_target.id::text,
    'previousRole', v_target.role::text,
    'role', v_updated.role::text,
    'previousStatus', v_target.status::text,
    'status', v_updated.status::text,
    'previousPermissions', COALESCE(v_target.permissions, '[]'::jsonb),
    'permissions', COALESCE(v_updated.permissions, '[]'::jsonb),
    'previousVersion', v_target.permissions_version,
    'permissionsVersion', v_updated.permissions_version
  );

  INSERT INTO public.staff_audit_logs (
    restaurant_id, actor_user_id, actor_member_id, action, entity_type, entity_id, metadata, ip_address
  ) VALUES (
    p_restaurant_id,
    p_actor_user_id,
    p_actor_member_id,
    v_action,
    'restaurant_member',
    v_target.id::text,
    v_audit,
    p_ip_address
  );

  RETURN to_jsonb(v_updated);
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_update_staff_member(
  UUID, UUID, UUID, UUID, UUID, TEXT, member_role, TEXT, BOOLEAN, TEXT, BOOLEAN, JSONB, member_status, JSONB, TEXT, INT
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_update_staff_member(
  UUID, UUID, UUID, UUID, UUID, TEXT, member_role, TEXT, BOOLEAN, TEXT, BOOLEAN, JSONB, member_status, JSONB, TEXT, INT
) TO service_role;
