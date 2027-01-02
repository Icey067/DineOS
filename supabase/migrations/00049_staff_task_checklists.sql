-- Migration 00049: Daily operational task checklists for restaurant staff (#196 / PR #208).

CREATE TABLE IF NOT EXISTS public.staff_checklist_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES public.restaurants(id) ON DELETE CASCADE,
  title text NOT NULL CHECK (title ~ '[^[:space:]]' AND char_length(title) <= 120),
  description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 500),
  category text NOT NULL DEFAULT 'GENERAL'
    CHECK (category IN ('OPENING', 'CLEANING', 'CLOSING', 'PREP', 'GENERAL')),
  is_active boolean NOT NULL DEFAULT true,
  created_by uuid NOT NULL REFERENCES public.restaurant_members(id),
  updated_by uuid REFERENCES public.restaurant_members(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_checklist_templates_restaurant
  ON public.staff_checklist_templates (restaurant_id, is_active, updated_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS public.staff_checklist_template_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  template_id uuid NOT NULL REFERENCES public.staff_checklist_templates(id) ON DELETE CASCADE,
  restaurant_id uuid NOT NULL REFERENCES public.restaurants(id) ON DELETE CASCADE,
  title text NOT NULL CHECK (title ~ '[^[:space:]]' AND char_length(title) <= 200),
  notes text NOT NULL DEFAULT '' CHECK (char_length(notes) <= 500),
  sort_order integer NOT NULL DEFAULT 0 CHECK (sort_order >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_checklist_template_tasks_template
  ON public.staff_checklist_template_tasks (template_id, sort_order ASC, id ASC);

CREATE TABLE IF NOT EXISTS public.staff_checklist_assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES public.restaurants(id) ON DELETE CASCADE,
  template_id uuid NOT NULL REFERENCES public.staff_checklist_templates(id) ON DELETE RESTRICT,
  title text NOT NULL CHECK (title ~ '[^[:space:]]' AND char_length(title) <= 120),
  category text NOT NULL DEFAULT 'GENERAL'
    CHECK (category IN ('OPENING', 'CLEANING', 'CLOSING', 'PREP', 'GENERAL')),
  assigned_to uuid NOT NULL REFERENCES public.restaurant_members(id),
  assigned_by uuid NOT NULL REFERENCES public.restaurant_members(id),
  due_date date NOT NULL DEFAULT CURRENT_DATE,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'COMPLETED')),
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'COMPLETED') = (completed_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_checklist_assignments_assignee
  ON public.staff_checklist_assignments (restaurant_id, assigned_to, status, due_date DESC, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_checklist_assignments_restaurant
  ON public.staff_checklist_assignments (restaurant_id, due_date DESC, created_at DESC);

CREATE TABLE IF NOT EXISTS public.staff_checklist_assignment_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  assignment_id uuid NOT NULL REFERENCES public.staff_checklist_assignments(id) ON DELETE CASCADE,
  restaurant_id uuid NOT NULL REFERENCES public.restaurants(id) ON DELETE CASCADE,
  template_task_id uuid REFERENCES public.staff_checklist_template_tasks(id) ON DELETE SET NULL,
  title text NOT NULL CHECK (title ~ '[^[:space:]]' AND char_length(title) <= 200),
  notes text NOT NULL DEFAULT '' CHECK (char_length(notes) <= 500),
  sort_order integer NOT NULL DEFAULT 0 CHECK (sort_order >= 0),
  is_completed boolean NOT NULL DEFAULT false,
  completed_at timestamptz,
  completed_by uuid REFERENCES public.restaurant_members(id),
  CHECK (is_completed = (completed_at IS NOT NULL)),
  CHECK (is_completed = (completed_by IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_checklist_assignment_tasks_assignment
  ON public.staff_checklist_assignment_tasks (assignment_id, sort_order ASC, id ASC);

ALTER TABLE public.staff_checklist_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.staff_checklist_template_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.staff_checklist_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.staff_checklist_assignment_tasks ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.staff_checklist_templates FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON public.staff_checklist_template_tasks FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON public.staff_checklist_assignments FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON public.staff_checklist_assignment_tasks FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.rpc_save_checklist_template(
  p_restaurant_id uuid,
  p_member_id uuid,
  p_template_id uuid DEFAULT NULL,
  p_title text DEFAULT NULL,
  p_description text DEFAULT '',
  p_category text DEFAULT 'GENERAL',
  p_is_active boolean DEFAULT true,
  p_tasks jsonb DEFAULT '[]'::jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  actor_role public.member_role;
  v_template public.staff_checklist_templates%ROWTYPE;
  v_task jsonb;
  v_idx integer := 0;
  v_task_title text;
  v_task_notes text;
BEGIN
  SELECT m.role INTO actor_role
    FROM public.restaurant_members m
    JOIN public.restaurants r ON r.id = m.restaurant_id
   WHERE m.restaurant_id = p_restaurant_id
     AND m.id = p_member_id
     AND m.status = 'ACTIVE'
     AND m.role IN ('OWNER', 'MANAGER')
     AND r.is_active
     FOR SHARE OF m, r;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'RESTRO_ERR:403:Manager access required.';
  END IF;

  IF p_template_id IS NULL THEN
    IF p_title IS NULL OR btrim(p_title) = '' THEN
      RAISE EXCEPTION 'RESTRO_ERR:400:Checklist title is required.';
    END IF;
    IF jsonb_typeof(p_tasks) <> 'array' OR jsonb_array_length(p_tasks) = 0 THEN
      RAISE EXCEPTION 'RESTRO_ERR:400:Add at least one task to the checklist.';
    END IF;

    INSERT INTO public.staff_checklist_templates (
      restaurant_id, title, description, category, is_active, created_by, updated_by
    ) VALUES (
      p_restaurant_id,
      btrim(p_title),
      coalesce(btrim(p_description), ''),
      coalesce(p_category, 'GENERAL'),
      coalesce(p_is_active, true),
      p_member_id,
      p_member_id
    )
    RETURNING * INTO v_template;
  ELSE
    SELECT * INTO v_template
      FROM public.staff_checklist_templates
     WHERE id = p_template_id
       AND restaurant_id = p_restaurant_id
       FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'RESTRO_ERR:404:Checklist template not found.';
    END IF;

    UPDATE public.staff_checklist_templates
       SET title = CASE WHEN p_title IS NOT NULL THEN btrim(p_title) ELSE title END,
           description = CASE WHEN p_description IS NOT NULL THEN btrim(p_description) ELSE description END,
           category = CASE WHEN p_category IS NOT NULL THEN p_category ELSE category END,
           is_active = CASE WHEN p_is_active IS NOT NULL THEN p_is_active ELSE is_active END,
           updated_by = p_member_id,
           updated_at = clock_timestamp()
     WHERE id = v_template.id
       AND restaurant_id = p_restaurant_id
     RETURNING * INTO v_template;

    IF p_tasks IS NOT NULL AND jsonb_typeof(p_tasks) = 'array' THEN
      IF jsonb_array_length(p_tasks) = 0 THEN
        RAISE EXCEPTION 'RESTRO_ERR:400:Add at least one task to the checklist.';
      END IF;
      DELETE FROM public.staff_checklist_template_tasks
       WHERE template_id = v_template.id
         AND restaurant_id = p_restaurant_id;
    END IF;
  END IF;

  IF p_tasks IS NOT NULL AND jsonb_typeof(p_tasks) = 'array' THEN
    FOR v_task IN SELECT * FROM jsonb_array_elements(p_tasks)
    LOOP
      v_task_title := btrim(coalesce(v_task->>'title', ''));
      v_task_notes := btrim(coalesce(v_task->>'notes', ''));
      IF v_task_title = '' THEN
        RAISE EXCEPTION 'RESTRO_ERR:400:Each checklist task must have a title.';
      END IF;
      INSERT INTO public.staff_checklist_template_tasks (
        template_id, restaurant_id, title, notes, sort_order
      ) VALUES (
        v_template.id, p_restaurant_id, v_task_title, v_task_notes, v_idx
      );
      v_idx := v_idx + 1;
    END LOOP;
  END IF;

  RETURN jsonb_build_object(
    'id', v_template.id,
    'title', v_template.title,
    'isActive', v_template.is_active
  );
END $$;

CREATE OR REPLACE FUNCTION public.rpc_list_checklist_templates(
  p_restaurant_id uuid,
  p_member_id uuid,
  p_include_inactive boolean DEFAULT true
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  actor_role public.member_role;
  v_templates jsonb;
  v_staff jsonb;
BEGIN
  SELECT m.role INTO actor_role
    FROM public.restaurant_members m
    JOIN public.restaurants r ON r.id = m.restaurant_id
   WHERE m.restaurant_id = p_restaurant_id
     AND m.id = p_member_id
     AND m.status = 'ACTIVE'
     AND m.role IN ('OWNER', 'MANAGER')
     AND r.is_active;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'RESTRO_ERR:403:Manager access required.';
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id', t.id,
    'title', t.title,
    'description', t.description,
    'category', t.category,
    'isActive', t.is_active,
    'createdAt', t.created_at,
    'updatedAt', t.updated_at,
    'tasks', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', tk.id,
        'title', tk.title,
        'notes', tk.notes,
        'sortOrder', tk.sort_order
      ) ORDER BY tk.sort_order ASC, tk.id ASC)
      FROM public.staff_checklist_template_tasks tk
      WHERE tk.template_id = t.id AND tk.restaurant_id = t.restaurant_id
    ), '[]'::jsonb)
  ) ORDER BY t.is_active DESC, t.updated_at DESC, t.id DESC), '[]'::jsonb)
  INTO v_templates
  FROM public.staff_checklist_templates t
  WHERE t.restaurant_id = p_restaurant_id
    AND (coalesce(p_include_inactive, true) OR t.is_active = true);

  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'memberId', m.id,
    'name', coalesce(nullif(p.full_name, ''), 'Staff member'),
    'role', m.role
  ) ORDER BY coalesce(nullif(p.full_name, ''), 'Staff member') ASC, m.id ASC), '[]'::jsonb)
  INTO v_staff
  FROM public.restaurant_members m
  JOIN public.profiles p ON p.id = m.user_id
  WHERE m.restaurant_id = p_restaurant_id
    AND m.status = 'ACTIVE'
    AND m.role IN ('OWNER', 'MANAGER', 'WAITER', 'KITCHEN');

  RETURN jsonb_build_object('templates', v_templates, 'staff', v_staff);
END $$;

CREATE OR REPLACE FUNCTION public.rpc_assign_checklist(
  p_restaurant_id uuid,
  p_member_id uuid,
  p_template_id uuid,
  p_assigned_to uuid,
  p_due_date date DEFAULT CURRENT_DATE
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  actor_role public.member_role;
  v_template public.staff_checklist_templates%ROWTYPE;
  v_assignment public.staff_checklist_assignments%ROWTYPE;
  v_task_count integer;
BEGIN
  SELECT m.role INTO actor_role
    FROM public.restaurant_members m
    JOIN public.restaurants r ON r.id = m.restaurant_id
   WHERE m.restaurant_id = p_restaurant_id
     AND m.id = p_member_id
     AND m.status = 'ACTIVE'
     AND m.role IN ('OWNER', 'MANAGER')
     AND r.is_active
     FOR SHARE OF m, r;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'RESTRO_ERR:403:Manager access required.';
  END IF;

  SELECT * INTO v_template
    FROM public.staff_checklist_templates
   WHERE id = p_template_id
     AND restaurant_id = p_restaurant_id
     FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'RESTRO_ERR:404:Checklist template not found.';
  END IF;
  IF NOT v_template.is_active THEN
    RAISE EXCEPTION 'RESTRO_ERR:409:Deactivated checklist templates cannot be assigned.';
  END IF;

  SELECT count(*) INTO v_task_count
    FROM public.staff_checklist_template_tasks
   WHERE template_id = v_template.id
     AND restaurant_id = p_restaurant_id;
  IF v_task_count = 0 THEN
    RAISE EXCEPTION 'RESTRO_ERR:400:Checklist template has no tasks.';
  END IF;

  PERFORM 1
    FROM public.restaurant_members m
   WHERE m.restaurant_id = p_restaurant_id
     AND m.id = p_assigned_to
     AND m.status = 'ACTIVE'
     AND m.role IN ('OWNER', 'MANAGER', 'WAITER', 'KITCHEN')
     FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'RESTRO_ERR:404:Active staff member not found for this restaurant.';
  END IF;

  INSERT INTO public.staff_checklist_assignments (
    restaurant_id, template_id, title, category, assigned_to, assigned_by, due_date
  ) VALUES (
    p_restaurant_id,
    v_template.id,
    v_template.title,
    v_template.category,
    p_assigned_to,
    p_member_id,
    coalesce(p_due_date, CURRENT_DATE)
  )
  RETURNING * INTO v_assignment;

  INSERT INTO public.staff_checklist_assignment_tasks (
    assignment_id, restaurant_id, template_task_id, title, notes, sort_order
  )
  SELECT v_assignment.id, p_restaurant_id, tk.id, tk.title, tk.notes, tk.sort_order
    FROM public.staff_checklist_template_tasks tk
   WHERE tk.template_id = v_template.id
     AND tk.restaurant_id = p_restaurant_id
   ORDER BY tk.sort_order ASC, tk.id ASC;

  RETURN jsonb_build_object(
    'id', v_assignment.id,
    'status', v_assignment.status,
    'assignedTo', v_assignment.assigned_to,
    'dueDate', v_assignment.due_date
  );
END $$;

CREATE OR REPLACE FUNCTION public.rpc_list_checklist_assignments(
  p_restaurant_id uuid,
  p_member_id uuid,
  p_scope text DEFAULT 'MINE',
  p_status text DEFAULT NULL,
  p_assigned_to uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  actor_role public.member_role;
  zone_name text;
  v_assignments jsonb;
BEGIN
  SELECT m.role, r.timezone INTO actor_role, zone_name
    FROM public.restaurant_members m
    JOIN public.restaurants r ON r.id = m.restaurant_id
   WHERE m.restaurant_id = p_restaurant_id
     AND m.id = p_member_id
     AND m.status = 'ACTIVE'
     AND m.role IN ('OWNER', 'MANAGER', 'WAITER', 'KITCHEN')
     AND r.is_active;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'RESTRO_ERR:403:Active staff membership required.';
  END IF;

  IF (coalesce(p_scope, 'MINE') <> 'MINE' OR p_assigned_to IS NOT NULL)
     AND actor_role NOT IN ('OWNER', 'MANAGER') THEN
    RAISE EXCEPTION 'RESTRO_ERR:403:Manager access required to view other staff checklists.';
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id', a.id,
    'templateId', a.template_id,
    'title', a.title,
    'category', a.category,
    'assignedTo', a.assigned_to,
    'assigneeName', coalesce(nullif(assignee_p.full_name, ''), 'Staff member'),
    'assignedBy', a.assigned_by,
    'assignerName', coalesce(nullif(assigner_p.full_name, ''), 'Manager'),
    'dueDate', a.due_date,
    'status', a.status,
    'completedAt', a.completed_at,
    'createdAt', a.created_at,
    'tasks', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', t.id,
        'title', t.title,
        'notes', t.notes,
        'sortOrder', t.sort_order,
        'isCompleted', t.is_completed,
        'completedAt', t.completed_at,
        'completedBy', t.completed_by,
        'completedByName', comp_p.full_name
      ) ORDER BY t.sort_order ASC, t.id ASC)
      FROM public.staff_checklist_assignment_tasks t
      LEFT JOIN public.restaurant_members comp_m
        ON comp_m.id = t.completed_by AND comp_m.restaurant_id = t.restaurant_id
      LEFT JOIN public.profiles comp_p ON comp_p.id = comp_m.user_id
      WHERE t.assignment_id = a.id AND t.restaurant_id = a.restaurant_id
    ), '[]'::jsonb)
  ) ORDER BY
    CASE WHEN a.status = 'PENDING' THEN 0 ELSE 1 END ASC,
    a.due_date DESC,
    a.created_at DESC,
    a.id DESC), '[]'::jsonb)
  INTO v_assignments
  FROM public.staff_checklist_assignments a
  JOIN public.restaurant_members assignee_m
    ON assignee_m.id = a.assigned_to AND assignee_m.restaurant_id = a.restaurant_id
  JOIN public.profiles assignee_p ON assignee_p.id = assignee_m.user_id
  JOIN public.restaurant_members assigner_m
    ON assigner_m.id = a.assigned_by AND assigner_m.restaurant_id = a.restaurant_id
  JOIN public.profiles assigner_p ON assigner_p.id = assigner_m.user_id
  WHERE a.restaurant_id = p_restaurant_id
    AND (
      CASE WHEN coalesce(p_scope, 'MINE') = 'ALL'
        THEN (p_assigned_to IS NULL OR a.assigned_to = p_assigned_to)
        ELSE a.assigned_to = p_member_id
      END
    )
    AND (p_status IS NULL OR a.status = p_status);

  RETURN jsonb_build_object('timezone', zone_name, 'assignments', v_assignments);
END $$;

CREATE OR REPLACE FUNCTION public.rpc_toggle_checklist_task(
  p_restaurant_id uuid,
  p_member_id uuid,
  p_assignment_id uuid,
  p_task_id uuid,
  p_completed boolean DEFAULT true
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  actor_role public.member_role;
  v_assignment public.staff_checklist_assignments%ROWTYPE;
  v_task public.staff_checklist_assignment_tasks%ROWTYPE;
  v_remaining integer;
  v_new_status text;
  v_completed_at timestamptz;
BEGIN
  SELECT m.role INTO actor_role
    FROM public.restaurant_members m
    JOIN public.restaurants r ON r.id = m.restaurant_id
   WHERE m.restaurant_id = p_restaurant_id
     AND m.id = p_member_id
     AND m.status = 'ACTIVE'
     AND m.role IN ('OWNER', 'MANAGER', 'WAITER', 'KITCHEN')
     AND r.is_active
     FOR SHARE OF m, r;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'RESTRO_ERR:403:Active staff membership required.';
  END IF;

  SELECT * INTO v_assignment
    FROM public.staff_checklist_assignments
   WHERE id = p_assignment_id
     AND restaurant_id = p_restaurant_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'RESTRO_ERR:404:Checklist assignment not found.';
  END IF;

  IF v_assignment.assigned_to <> p_member_id THEN
    RAISE EXCEPTION 'RESTRO_ERR:403:You can only update tasks on checklists assigned to you.';
  END IF;

  SELECT * INTO v_task
    FROM public.staff_checklist_assignment_tasks
   WHERE id = p_task_id
     AND assignment_id = v_assignment.id
     AND restaurant_id = p_restaurant_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'RESTRO_ERR:404:Checklist task not found.';
  END IF;

  IF coalesce(p_completed, true) THEN
    UPDATE public.staff_checklist_assignment_tasks
       SET is_completed = true,
           completed_at = coalesce(completed_at, clock_timestamp()),
           completed_by = coalesce(completed_by, p_member_id)
     WHERE id = v_task.id
       AND restaurant_id = p_restaurant_id
     RETURNING * INTO v_task;
  ELSE
    UPDATE public.staff_checklist_assignment_tasks
       SET is_completed = false,
           completed_at = NULL,
           completed_by = NULL
     WHERE id = v_task.id
       AND restaurant_id = p_restaurant_id
     RETURNING * INTO v_task;
  END IF;

  SELECT count(*) INTO v_remaining
    FROM public.staff_checklist_assignment_tasks
   WHERE assignment_id = v_assignment.id
     AND restaurant_id = p_restaurant_id
     AND is_completed = false;

  IF v_remaining = 0 THEN
    v_new_status := 'COMPLETED';
    v_completed_at := clock_timestamp();
  ELSE
    v_new_status := 'PENDING';
    v_completed_at := NULL;
  END IF;

  UPDATE public.staff_checklist_assignments
     SET status = v_new_status,
         completed_at = v_completed_at,
         updated_at = clock_timestamp()
   WHERE id = v_assignment.id
     AND restaurant_id = p_restaurant_id;

  RETURN jsonb_build_object(
    'assignmentId', v_assignment.id,
    'assignmentStatus', v_new_status,
    'assignmentCompletedAt', v_completed_at,
    'taskId', v_task.id,
    'isCompleted', v_task.is_completed,
    'completedAt', v_task.completed_at,
    'completedBy', v_task.completed_by
  );
END $$;

REVOKE ALL ON FUNCTION
  public.rpc_save_checklist_template(uuid, uuid, uuid, text, text, text, boolean, jsonb),
  public.rpc_list_checklist_templates(uuid, uuid, boolean),
  public.rpc_assign_checklist(uuid, uuid, uuid, uuid, date),
  public.rpc_list_checklist_assignments(uuid, uuid, text, text, uuid),
  public.rpc_toggle_checklist_task(uuid, uuid, uuid, uuid, boolean)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.rpc_save_checklist_template(uuid, uuid, uuid, text, text, text, boolean, jsonb),
  public.rpc_list_checklist_templates(uuid, uuid, boolean),
  public.rpc_assign_checklist(uuid, uuid, uuid, uuid, date),
  public.rpc_list_checklist_assignments(uuid, uuid, text, text, uuid),
  public.rpc_toggle_checklist_task(uuid, uuid, uuid, uuid, boolean)
  TO service_role;
