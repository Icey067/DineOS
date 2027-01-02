-- Apply after 00010 and before deploying the handover routes. No backfill.
CREATE TABLE public.staff_handover_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES public.restaurants(id) ON DELETE CASCADE,
  author_id uuid NOT NULL,
  shift_id uuid REFERENCES public.staff_shifts(id),
  area text NOT NULL DEFAULT 'GENERAL' CHECK (area IN ('GENERAL','FLOOR','KITCHEN','INVENTORY')),
  content text NOT NULL CHECK (content ~ '[^[:space:]]' AND char_length(content) <= 1000),
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','ACKNOWLEDGED','RESOLVED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  acknowledged_by uuid,
  acknowledged_at timestamptz,
  resolved_by uuid,
  resolved_at timestamptz,
  FOREIGN KEY (restaurant_id, author_id) REFERENCES public.restaurant_members(restaurant_id, id),
  FOREIGN KEY (restaurant_id, acknowledged_by) REFERENCES public.restaurant_members(restaurant_id, id),
  FOREIGN KEY (restaurant_id, resolved_by) REFERENCES public.restaurant_members(restaurant_id, id),
  CHECK ((status <> 'OPEN') = (acknowledged_by IS NOT NULL)),
  CHECK ((status <> 'OPEN') = (acknowledged_at IS NOT NULL)),
  CHECK ((status = 'RESOLVED') = (resolved_by IS NOT NULL)),
  CHECK ((status = 'RESOLVED') = (resolved_at IS NOT NULL))
);
CREATE INDEX handover_recent ON public.staff_handover_notes(restaurant_id, created_at DESC, id DESC);
CREATE INDEX handover_status ON public.staff_handover_notes(restaurant_id, status, created_at DESC, id DESC);
CREATE INDEX handover_area ON public.staff_handover_notes(restaurant_id, area, created_at DESC, id DESC);
ALTER TABLE public.staff_handover_notes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.staff_handover_notes FROM PUBLIC, anon, authenticated, service_role;

-- Only the server may invoke these functions. Recheck membership at the point of use.
CREATE FUNCTION public.rpc_write_handover(
  p_restaurant_id uuid, p_member_id uuid, p_action text,
  p_note_id uuid DEFAULT NULL, p_area text DEFAULT NULL, p_content text DEFAULT NULL,
  p_shift_id uuid DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  actor_role public.member_role;
  result public.staff_handover_notes%ROWTYPE;
BEGIN
  SELECT m.role INTO actor_role FROM public.restaurant_members m
    JOIN public.restaurants r ON r.id = m.restaurant_id
    WHERE m.restaurant_id = p_restaurant_id AND m.id = p_member_id
      AND m.status = 'ACTIVE' AND m.role IN ('OWNER','MANAGER','WAITER','KITCHEN') AND r.is_active
    FOR SHARE OF m, r;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'RESTRO_ERR:403:Active staff membership required.';
  END IF;

  IF p_action = 'CREATE' THEN
    -- Lock against a concurrent cancellation or swap. Later swaps must not rewrite authorship.
    IF p_shift_id IS NOT NULL THEN
      PERFORM 1 FROM public.staff_shifts
        WHERE restaurant_id = p_restaurant_id AND id = p_shift_id
          AND member_id = p_member_id AND status = 'PUBLISHED' FOR SHARE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'RESTRO_ERR:400:Choose one of your published shifts.';
      END IF;
    END IF;
    INSERT INTO public.staff_handover_notes(restaurant_id, author_id, shift_id, area, content)
      VALUES (p_restaurant_id, p_member_id, p_shift_id, p_area, p_content)
      RETURNING * INTO result;
  ELSE
    IF actor_role NOT IN ('OWNER','MANAGER') THEN
      RAISE EXCEPTION 'RESTRO_ERR:403:Manager access required.';
    END IF;
    IF p_action = 'ACKNOWLEDGE' THEN
      UPDATE public.staff_handover_notes
        SET status = 'ACKNOWLEDGED', acknowledged_by = p_member_id, acknowledged_at = clock_timestamp()
        WHERE restaurant_id = p_restaurant_id AND id = p_note_id AND status = 'OPEN'
        RETURNING * INTO result;
    ELSIF p_action = 'RESOLVE' THEN
      UPDATE public.staff_handover_notes
        SET status = 'RESOLVED', resolved_by = p_member_id, resolved_at = clock_timestamp()
        WHERE restaurant_id = p_restaurant_id AND id = p_note_id AND status = 'ACKNOWLEDGED'
        RETURNING * INTO result;
    ELSE
      RAISE EXCEPTION 'RESTRO_ERR:400:Invalid handover action.';
    END IF;
    IF result.id IS NULL THEN
      IF EXISTS (SELECT FROM public.staff_handover_notes WHERE restaurant_id = p_restaurant_id AND id = p_note_id) THEN
        RAISE EXCEPTION 'RESTRO_ERR:409:This action is unavailable for the current handover status.';
      END IF;
      RAISE EXCEPTION 'RESTRO_ERR:404:Handover note not found.';
    END IF;
  END IF;
  RETURN jsonb_build_object('id', result.id, 'status', result.status);
END $$;

CREATE FUNCTION public.rpc_list_handovers(
  p_restaurant_id uuid, p_member_id uuid, p_status text, p_area text,
  p_from date, p_to date, p_page integer, p_limit integer
) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  zone_name text;
  actor_role public.member_role;
  notes jsonb;
  shifts jsonb;
BEGIN
  SELECT r.timezone, m.role INTO zone_name, actor_role
    FROM public.restaurant_members m JOIN public.restaurants r ON r.id = m.restaurant_id
    WHERE m.restaurant_id = p_restaurant_id AND m.id = p_member_id
      AND m.status = 'ACTIVE' AND m.role IN ('OWNER','MANAGER','WAITER','KITCHEN') AND r.is_active;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'RESTRO_ERR:403:Active staff membership required.';
  END IF;
  IF actor_role NOT IN ('OWNER','MANAGER') AND num_nonnulls(p_status, p_area, p_from, p_to) > 0 THEN
    RAISE EXCEPTION 'RESTRO_ERR:403:Manager access required to filter handovers.';
  END IF;

  -- Use successive local midnights, including on 23- and 25-hour days.
  WITH recent AS (
    SELECT * FROM public.staff_handover_notes
      WHERE restaurant_id = p_restaurant_id
        AND (p_status IS NULL OR status = p_status)
        AND (p_area IS NULL OR area = p_area)
        AND (p_from IS NULL OR created_at >= (p_from::timestamp AT TIME ZONE zone_name))
        AND (p_to IS NULL OR created_at < ((p_to + 1)::timestamp AT TIME ZONE zone_name))
      ORDER BY created_at DESC, id DESC LIMIT p_limit + 1 OFFSET (p_page - 1) * p_limit
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id', n.id, 'content', n.content, 'area', n.area, 'status', n.status,
    'createdAt', n.created_at, 'author', coalesce(nullif(author.full_name, ''), 'Staff member'),
    'shiftStart', s.starts_at,
    'acknowledgedAt', n.acknowledged_at, 'acknowledgedBy', ack.full_name,
    'resolvedAt', n.resolved_at, 'resolvedBy', resolver.full_name
  ) ORDER BY n.created_at DESC, n.id DESC), '[]') INTO notes
  FROM recent n
    JOIN public.restaurant_members a ON a.id = n.author_id AND a.restaurant_id = n.restaurant_id
    JOIN public.profiles author ON author.id = a.user_id
    LEFT JOIN public.restaurant_members b ON b.id = n.acknowledged_by AND b.restaurant_id = n.restaurant_id
    LEFT JOIN public.profiles ack ON ack.id = b.user_id
    LEFT JOIN public.restaurant_members c ON c.id = n.resolved_by AND c.restaurant_id = n.restaurant_id
    LEFT JOIN public.profiles resolver ON resolver.id = c.user_id
    LEFT JOIN public.staff_shifts s ON s.id = n.shift_id AND s.restaurant_id = n.restaurant_id;

  SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'startsAt', starts_at, 'endsAt', ends_at)
    ORDER BY starts_at DESC), '[]') INTO shifts FROM (
      SELECT id, starts_at, ends_at FROM public.staff_shifts
      WHERE restaurant_id = p_restaurant_id AND member_id = p_member_id
        AND status = 'PUBLISHED' AND starts_at <= now()
      ORDER BY starts_at DESC LIMIT 12
    ) own_shifts;
  RETURN jsonb_build_object('timezone', zone_name, 'shifts', shifts,
    'notes', notes - p_limit, 'hasMore', jsonb_array_length(notes) > p_limit);
END $$;

REVOKE ALL ON FUNCTION public.rpc_write_handover(uuid,uuid,text,uuid,text,text,uuid),
  public.rpc_list_handovers(uuid,uuid,text,text,date,date,integer,integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_write_handover(uuid,uuid,text,uuid,text,text,uuid),
  public.rpc_list_handovers(uuid,uuid,text,text,date,date,integer,integer) TO service_role;
