import 'server-only';
import type { z } from 'zod';
import { requireRestaurantAccess, type ActiveMembershipContext } from '@/lib/auth/session';
import { requireSupabaseDb, unwrapData } from '@/lib/db';
import { DomainError } from '@/lib/errors';
import { hasPermission, PERMISSIONS } from '@/lib/permissions/rbac';
import type {
  assignChecklistSchema,
  checklistAssignmentQuerySchema,
  createChecklistTemplateSchema,
  toggleChecklistTaskSchema,
  updateChecklistTemplateSchema,
} from '@/lib/validations/schemas';
import type { ChecklistAssignmentsResult, ChecklistTemplatesResult } from './logic';

export async function requireChecklistManagerAccess(request: Request): Promise<ActiveMembershipContext> {
  const actor = await requireRestaurantAccess(['OWNER', 'MANAGER']);
  if (!hasPermission(actor.role, actor.permissions, PERMISSIONS.STAFF_MANAGE_FLOOR)) {
    throw new DomainError('Manager access required.', 403);
  }
  const expectedMember = request.headers.get('X-Checklist-Member');
  if (expectedMember !== null && expectedMember !== actor.memberId) {
    throw new DomainError('Your active restaurant changed. Reload this page.', 409);
  }
  return actor;
}

export async function requireChecklistStaffAccess(request: Request): Promise<ActiveMembershipContext> {
  const actor = await requireRestaurantAccess(['OWNER', 'MANAGER', 'WAITER', 'KITCHEN']);
  const expectedMember = request.headers.get('X-Checklist-Member');
  if (expectedMember !== null && expectedMember !== actor.memberId) {
    throw new DomainError('Your active restaurant changed. Reload this page.', 409);
  }
  return actor;
}

function scope(actor: ActiveMembershipContext) {
  return { p_restaurant_id: actor.restaurantId, p_member_id: actor.memberId };
}

export async function listChecklistTemplates(
  actor: ActiveMembershipContext,
  includeInactive = true
): Promise<ChecklistTemplatesResult> {
  return unwrapData<ChecklistTemplatesResult>(
    await requireSupabaseDb().rpc('rpc_list_checklist_templates', {
      ...scope(actor),
      p_include_inactive: includeInactive,
    }),
    'listChecklistTemplates'
  );
}

export async function createChecklistTemplate(
  actor: ActiveMembershipContext,
  input: z.infer<typeof createChecklistTemplateSchema>
) {
  return unwrapData<{ id: string; title: string; isActive: boolean }>(
    await requireSupabaseDb().rpc('rpc_save_checklist_template', {
      ...scope(actor),
      p_template_id: null,
      p_title: input.title,
      p_description: input.description ?? '',
      p_category: input.category,
      p_is_active: true,
      p_tasks: input.tasks,
    }),
    'createChecklistTemplate'
  );
}

export async function updateChecklistTemplate(
  actor: ActiveMembershipContext,
  templateId: string,
  input: z.infer<typeof updateChecklistTemplateSchema>
) {
  return unwrapData<{ id: string; title: string; isActive: boolean }>(
    await requireSupabaseDb().rpc('rpc_save_checklist_template', {
      ...scope(actor),
      p_template_id: templateId,
      p_title: input.title ?? null,
      p_description: input.description ?? null,
      p_category: input.category ?? null,
      p_is_active: input.isActive ?? null,
      p_tasks: input.tasks ?? null,
    }),
    'updateChecklistTemplate'
  );
}

export async function assignChecklist(
  actor: ActiveMembershipContext,
  input: z.infer<typeof assignChecklistSchema>
) {
  return unwrapData<{ id: string; status: string; assignedTo: string; dueDate: string }>(
    await requireSupabaseDb().rpc('rpc_assign_checklist', {
      ...scope(actor),
      p_template_id: input.templateId,
      p_assigned_to: input.assignedTo,
      p_due_date: input.dueDate ?? null,
    }),
    'assignChecklist'
  );
}

export async function listChecklistAssignments(
  actor: ActiveMembershipContext,
  query: z.infer<typeof checklistAssignmentQuerySchema>
): Promise<ChecklistAssignmentsResult> {
  return unwrapData<ChecklistAssignmentsResult>(
    await requireSupabaseDb().rpc('rpc_list_checklist_assignments', {
      ...scope(actor),
      p_scope: query.scope ?? 'MINE',
      p_status: query.status ?? null,
      p_assigned_to: query.assignedTo ?? null,
    }),
    'listChecklistAssignments'
  );
}

export async function toggleChecklistTask(
  actor: ActiveMembershipContext,
  assignmentId: string,
  taskId: string,
  input: z.infer<typeof toggleChecklistTaskSchema>
) {
  return unwrapData<{
    assignmentId: string;
    assignmentStatus: 'PENDING' | 'COMPLETED';
    assignmentCompletedAt: string | null;
    taskId: string;
    isCompleted: boolean;
    completedAt: string | null;
    completedBy: string | null;
  }>(
    await requireSupabaseDb().rpc('rpc_toggle_checklist_task', {
      ...scope(actor),
      p_assignment_id: assignmentId,
      p_task_id: taskId,
      p_completed: input.completed,
    }),
    'toggleChecklistTask'
  );
}
