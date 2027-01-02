-- Table maintenance and temporary out of service states (#180).
-- Rollout: additive. Apply after 00002, 00003 and 00034. Existing tables
-- default to IN_SERVICE, so table and order history is preserved. Apply
-- before deploying the matching application code.

ALTER TABLE public.restaurant_tables
  ADD COLUMN IF NOT EXISTS availability_status TEXT NOT NULL DEFAULT 'IN_SERVICE',
  ADD COLUMN IF NOT EXISTS out_of_service_reason TEXT,
  ADD COLUMN IF NOT EXISTS availability_changed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS availability_changed_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS availability_changed_by_member_id UUID REFERENCES public.restaurant_members(id) ON DELETE SET NULL;

ALTER TABLE public.restaurant_tables
  DROP CONSTRAINT IF EXISTS chk_restaurant_tables_availability;
ALTER TABLE public.restaurant_tables
  ADD CONSTRAINT chk_restaurant_tables_availability CHECK (
    (
      availability_status = 'IN_SERVICE'
      AND out_of_service_reason IS NULL
    )
    OR (
      availability_status = 'OUT_OF_SERVICE'
      AND out_of_service_reason IS NOT NULL
      AND btrim(out_of_service_reason) <> ''
      AND char_length(out_of_service_reason) <= 300
      AND availability_changed_at IS NOT NULL
    )
  );

-- Atomically change a table availability state and record who changed it,
-- when, and why. An active dining session is never terminated or altered:
-- marking its table out of service is refused until staff explicitly close
-- or transfer the session through the existing workflows.
CREATE OR REPLACE FUNCTION public.rpc_set_table_availability(
  p_restaurant_id UUID,
  p_actor_user_id UUID,
  p_actor_member_id UUID,
  p_table_id UUID,
  p_status TEXT,
  p_reason TEXT DEFAULT NULL,
  p_ip_address TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_table public.restaurant_tables%ROWTYPE;
  v_updated public.restaurant_tables%ROWTYPE;
  v_reason TEXT := NULLIF(btrim(COALESCE(p_reason, '')), '');
BEGIN
  IF p_status NOT IN ('IN_SERVICE', 'OUT_OF_SERVICE') THEN
    RAISE EXCEPTION 'RESTRO_ERR:400:Table availability status is invalid.' USING ERRCODE = 'P0001';
  END IF;

  IF p_status = 'OUT_OF_SERVICE' AND v_reason IS NULL THEN
    RAISE EXCEPTION 'RESTRO_ERR:400:A reason is required to take a table out of service.' USING ERRCODE = 'P0001';
  END IF;

  IF v_reason IS NOT NULL AND char_length(v_reason) > 300 THEN
    RAISE EXCEPTION 'RESTRO_ERR:400:Out of service reason must be 300 characters or fewer.' USING ERRCODE = 'P0001';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.restaurant_members m
    WHERE m.id = p_actor_member_id
      AND m.restaurant_id = p_restaurant_id
      AND m.user_id = p_actor_user_id
      AND m.status = 'ACTIVE'
      AND (
        m.role IN ('OWNER', 'MANAGER')
        OR COALESCE(m.permissions, '[]'::jsonb) @> '["TABLES_MANAGE"]'::jsonb
      )
  ) THEN
    RAISE EXCEPTION 'RESTRO_ERR:403:Not authorized to change table availability.' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_table
  FROM public.restaurant_tables
  WHERE id = p_table_id
    AND restaurant_id = p_restaurant_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RESTRO_ERR:404:Table not found.' USING ERRCODE = 'P0001';
  END IF;

  IF v_table.availability_status = p_status
     AND COALESCE(v_table.out_of_service_reason, '') = COALESCE(
       CASE WHEN p_status = 'OUT_OF_SERVICE' THEN v_reason END, ''
     ) THEN
    RETURN to_jsonb(v_table);
  END IF;

  IF p_status = 'OUT_OF_SERVICE' AND EXISTS (
    SELECT 1 FROM public.table_sessions s
    WHERE s.table_id = v_table.id
      AND s.restaurant_id = p_restaurant_id
      AND s.status = 'ACTIVE'
  ) THEN
    RAISE EXCEPTION 'RESTRO_ERR:409:Close or transfer the active dining session before taking this table out of service.' USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.restaurant_tables
  SET availability_status = p_status,
      out_of_service_reason = CASE WHEN p_status = 'OUT_OF_SERVICE' THEN v_reason END,
      availability_changed_at = NOW(),
      availability_changed_by = p_actor_user_id,
      availability_changed_by_member_id = p_actor_member_id,
      updated_at = NOW()
  WHERE id = v_table.id
    AND restaurant_id = p_restaurant_id
  RETURNING * INTO v_updated;

  INSERT INTO public.staff_audit_logs (
    restaurant_id, actor_user_id, actor_member_id, action, entity_type, entity_id, metadata, ip_address
  ) VALUES (
    p_restaurant_id,
    p_actor_user_id,
    p_actor_member_id,
    CASE WHEN p_status = 'OUT_OF_SERVICE'
      THEN 'TABLE_OUT_OF_SERVICE'
      ELSE 'TABLE_RETURNED_TO_SERVICE'
    END,
    'restaurant_table',
    v_updated.id::text,
    jsonb_build_object(
      'tableNumber', v_updated.table_number,
      'previousStatus', v_table.availability_status,
      'status', p_status,
      'reason', v_updated.out_of_service_reason
    ),
    p_ip_address
  );

  RETURN to_jsonb(v_updated);
END;
$$;

-- Defence in depth for every session start and table assignment path,
-- including QR joins, waitlist seating, reservation assignment, session
-- transfers and activating an existing session by changing only its status.
-- Locking the table row for share serializes against a concurrent
-- availability change, which takes the row for update.
CREATE OR REPLACE FUNCTION public.enforce_table_in_service()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_status TEXT;
  v_table_number TEXT;
BEGIN
  IF NEW.table_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT t.availability_status, t.table_number
    INTO v_status, v_table_number
  FROM public.restaurant_tables t
  WHERE t.id = NEW.table_id
    AND t.restaurant_id = NEW.restaurant_id
  FOR SHARE;

  IF FOUND AND v_status = 'OUT_OF_SERVICE' THEN
    RAISE EXCEPTION 'RESTRO_ERR:409:Table % is temporarily out of service.', v_table_number
      USING ERRCODE = 'P0001';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_table_sessions_table_in_service ON public.table_sessions;
CREATE TRIGGER trg_table_sessions_table_in_service
  BEFORE INSERT OR UPDATE OF table_id, status ON public.table_sessions
  FOR EACH ROW
  WHEN (NEW.status = 'ACTIVE')
  EXECUTE FUNCTION public.enforce_table_in_service();

-- floor_bookings arrives in 00008, which filename order applies before this
-- migration. Guard anyway so partial test schemas can apply this file alone.
DO $$
BEGIN
  IF to_regclass('public.floor_bookings') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_floor_bookings_table_in_service ON public.floor_bookings;
    CREATE TRIGGER trg_floor_bookings_table_in_service
      BEFORE INSERT OR UPDATE OF table_id, status ON public.floor_bookings
      FOR EACH ROW
      WHEN (NEW.table_id IS NOT NULL AND NEW.status IN ('PENDING', 'CONFIRMED', 'SEATED'))
      EXECUTE FUNCTION public.enforce_table_in_service();
  END IF;
END $$;

REVOKE ALL ON FUNCTION public.rpc_set_table_availability(UUID, UUID, UUID, UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_set_table_availability(UUID, UUID, UUID, UUID, TEXT, TEXT, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.enforce_table_in_service() FROM PUBLIC, anon, authenticated;
