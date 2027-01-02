-- Date keys in restaurants.opening_hours override the complete local calendar day.
-- Keep the original function signature so booking writes and seating use the new rules.
CREATE OR REPLACE FUNCTION public.floor_within_hours(
  p_start timestamptz, p_minutes integer, p_zone text, p_hours jsonb
) RETURNS boolean LANGUAGE plpgsql STABLE SET search_path = public AS $$
DECLARE
  local_day date := (p_start AT TIME ZONE p_zone)::date;
  d date;
  date_key text;
  hours text;
  opens time;
  closes time;
  opening timestamptz;
  closing timestamptz;
BEGIN
  FOR d IN SELECT local_day UNION ALL SELECT local_day - 1 LOOP
    -- A closure or changed interval overrides even a carry-over from the previous night.
    IF d <> local_day AND p_hours ? to_char(local_day, 'YYYY-MM-DD') THEN EXIT; END IF;
    date_key := to_char(d, 'YYYY-MM-DD');
    hours := CASE WHEN p_hours ? date_key THEN p_hours ->> date_key
      ELSE p_hours ->> (ARRAY['mon','tue','wed','thu','fri','sat','sun'])[extract(isodow FROM d)::int]
    END;
    IF hours IS NULL OR hours !~ '^([01][0-9]|2[0-3]):[0-5][0-9]-([01][0-9]|2[0-3]):[0-5][0-9]$' THEN
      CONTINUE;
    END IF;
    opens := split_part(hours, '-', 1)::time;
    closes := split_part(hours, '-', 2)::time;
    IF opens = closes OR (p_hours ? date_key AND closes < opens) THEN CONTINUE; END IF;
    opening := (d + opens) AT TIME ZONE p_zone;
    closing := ((d + CASE WHEN closes < opens THEN 1 ELSE 0 END) + closes) AT TIME ZONE p_zone;
    -- A booking must fit entirely, including the part after midnight.
    IF closes < opens AND p_hours ? to_char(d + 1, 'YYYY-MM-DD') THEN
      closing := (d + 1)::timestamp AT TIME ZONE p_zone;
    END IF;
    IF p_start >= opening AND p_start + make_interval(mins => p_minutes) <= closing THEN RETURN true; END IF;
  END LOOP;
  RETURN false;
END;
$$;

-- A pending reservation may have been created before a closure was scheduled.
-- Recheck at confirmation without altering existing reservations or their holds.
CREATE FUNCTION public.check_booking_confirmation_hours()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  r public.restaurants%ROWTYPE;
  booking_day date;
BEGIN
  SELECT * INTO r FROM public.restaurants WHERE id = NEW.restaurant_id FOR SHARE;
  booking_day := (NEW.starts_at AT TIME ZONE r.timezone)::date;
  IF (r.opening_hours ? to_char(booking_day, 'YYYY-MM-DD')
      OR r.opening_hours ? to_char(booking_day + 1, 'YYYY-MM-DD'))
    AND NOT public.floor_within_hours(NEW.starts_at, NEW.duration_minutes, r.timezone, r.opening_hours) THEN
    RAISE EXCEPTION 'RESTRO_ERR:409:Reservation no longer fits within opening hours.';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER check_booking_confirmation_hours
  BEFORE UPDATE OF status ON public.floor_bookings
  FOR EACH ROW WHEN (OLD.status = 'PENDING' AND NEW.status = 'CONFIRMED')
  EXECUTE FUNCTION public.check_booking_confirmation_hours();

-- Serialize changes on the tenant row. Compare the original value shown to the editor
-- so stale saves, duplicate creates and stale deletes cannot overwrite another change.
CREATE FUNCTION public.rpc_update_opening_exception(
  p_restaurant_id uuid, p_actor_member_id uuid, p_actor_user_id uuid,
  p_date date, p_zone text, p_previous text, p_window text, p_ip text
) RETURNS jsonb LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  r public.restaurants%ROWTYPE;
  date_key text := to_char(p_date, 'YYYY-MM-DD');
  wall timestamp;
BEGIN
  PERFORM 1 FROM public.restaurant_members
    WHERE id = p_actor_member_id AND user_id = p_actor_user_id AND restaurant_id = p_restaurant_id
      AND role IN ('OWNER', 'MANAGER') AND status = 'ACTIVE' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'RESTRO_ERR:403:Only owners and managers can change opening exceptions.'; END IF;
  SELECT * INTO r FROM public.restaurants WHERE id = p_restaurant_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'RESTRO_ERR:404:Restaurant not found.'; END IF;
  IF p_date IS NULL OR p_date NOT BETWEEN DATE '1000-01-01' AND DATE '9999-12-31'
    OR (p_window IS NULL AND p_previous IS NULL) THEN
    RAISE EXCEPTION 'RESTRO_ERR:400:Invalid opening exception.';
  END IF;
  IF r.timezone IS DISTINCT FROM p_zone OR (r.opening_hours ->> date_key) IS DISTINCT FROM p_previous THEN
    RAISE EXCEPTION 'RESTRO_ERR:409:Opening hours changed. Reload settings and try again.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE lower(name) = lower(r.timezone)) THEN
    RAISE EXCEPTION 'RESTRO_ERR:400:Invalid restaurant timezone.';
  END IF;
  IF p_window IS NOT NULL AND p_window <> 'closed' THEN
    IF p_window !~ '^([01][0-9]|2[0-3]):[0-5][0-9]-([01][0-9]|2[0-3]):[0-5][0-9]$'
      OR left(p_window, 5) >= right(p_window, 5) THEN
      RAISE EXCEPTION 'RESTRO_ERR:400:Opening and closing must be in order on the same day.';
    END IF;
    FOREACH wall IN ARRAY ARRAY[p_date + left(p_window, 5)::time, p_date + right(p_window, 5)::time] LOOP
      IF (wall AT TIME ZONE r.timezone) AT TIME ZONE r.timezone <> wall THEN
        RAISE EXCEPTION 'RESTRO_ERR:400:This local time does not exist.';
      END IF;
    END LOOP;
  END IF;
  UPDATE public.restaurants
    SET opening_hours = CASE WHEN p_window IS NULL THEN opening_hours - date_key
      ELSE jsonb_set(opening_hours, ARRAY[date_key], to_jsonb(p_window)) END,
      updated_at = clock_timestamp()
    WHERE id = p_restaurant_id RETURNING opening_hours INTO r.opening_hours;
  INSERT INTO public.staff_audit_logs (
    restaurant_id, actor_user_id, actor_member_id, action, entity_type, entity_id, metadata, ip_address
  ) VALUES (
    p_restaurant_id, p_actor_user_id, p_actor_member_id, 'RESTAURANT_OPENING_EXCEPTION_UPDATED',
    'restaurant', p_restaurant_id::text,
    jsonb_build_object('date', date_key, 'previous', p_previous, 'window', p_window), p_ip
  );
  RETURN r.opening_hours;
END;
$$;
REVOKE ALL ON FUNCTION public.rpc_update_opening_exception(uuid, uuid, uuid, date, text, text, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_update_opening_exception(uuid, uuid, uuid, date, text, text, text, text)
  TO service_role;

-- Advisory quarter-hour starts. The booking RPC still checks the exact requested time,
-- capacity and table holds under lock, including times entered manually.
CREATE FUNCTION public.rpc_floor_booking_slots(
  p_restaurant_id uuid, p_table_id uuid, p_date date, p_minutes integer, p_edit_id uuid
) RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = public AS $$
DECLARE
  r public.restaurants%ROWTYPE;
BEGIN
  SELECT * INTO r FROM public.restaurants WHERE id = p_restaurant_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'RESTRO_ERR:404:Restaurant not found.'; END IF;
  IF p_date IS NULL OR p_minutes IS NULL OR p_minutes NOT BETWEEN 15 AND 720 THEN
    RAISE EXCEPTION 'RESTRO_ERR:400:Invalid date or duration.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.restaurant_tables
    WHERE id = p_table_id AND restaurant_id = p_restaurant_id AND is_active) THEN
    RAISE EXCEPTION 'RESTRO_ERR:404:Active table not found.';
  END IF;
  RETURN (
    SELECT coalesce(jsonb_agg(to_char(wall, 'HH24:MI') ORDER BY wall), '[]'::jsonb)
    FROM generate_series(p_date::timestamp, p_date + time '23:45', interval '15 minutes') AS wall
    CROSS JOIN LATERAL (SELECT wall AT TIME ZONE r.timezone AS starts) AS slot
    WHERE starts >= now() AND (starts AT TIME ZONE r.timezone) = wall
      AND public.floor_within_hours(starts, p_minutes, r.timezone, r.opening_hours)
      AND NOT EXISTS (
        SELECT 1 FROM public.floor_bookings f
        WHERE f.restaurant_id = p_restaurant_id AND f.table_id = p_table_id
          AND f.id IS DISTINCT FROM p_edit_id AND f.kind = 'RESERVATION'
          AND f.status IN ('PENDING', 'CONFIRMED', 'SEATED')
          AND f.starts_at < starts + make_interval(mins => p_minutes)
          AND f.starts_at + make_interval(mins => f.duration_minutes) > starts
      )
  );
END;
$$;
REVOKE ALL ON FUNCTION public.rpc_floor_booking_slots(uuid, uuid, date, integer, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_floor_booking_slots(uuid, uuid, date, integer, uuid) TO service_role;
